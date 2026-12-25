// The Weixin bot's server facet: the QR login state machine, the stored account it resumes from, and the loop that
// forwards Weixin messages to the main conversation as the team member "WeixinBot".

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
	awaitWithContext,
	type Ctx,
	defineFacet,
	defineTypedState,
	deriveTyped,
	forbidden,
	isOwner,
	signalOf,
	untilAborted,
} from "@p2/app/v1";
import { processLogs } from "@p2/app/v1/node";
import { Hosts, Server, serverOf } from "@p2/app/v1/server";
import {
	Catalog,
	ModelResources,
	PeerConversation,
	StatusStore,
	WECHAT_SESSION_ID,
	WechatDelivery,
	WechatHealth,
	Weixin,
	WeixinService,
	type WeixinState,
	WeixinStateSchema,
} from "./contract.ts";
import { group, makeCurator, nextPollDelay, type PricedModel, resolveCurateModel } from "./curate.ts";
import { fetchQrTicket, getUpdates, parseQrStatus, qrStatusUrl, sendText } from "./protocol.ts";
import { type Account, type Outbox, WechatStore } from "./store.ts";
import { WatchGate } from "./watch-gate.ts";

/** QR tickets expire; the backend's own long poll is 35 s. */
const POLL_TIMEOUT_MS = 35_000;
/** How many expired/blocked tickets before the owner is asked to try again later. */
const MAX_TICKET_REFRESH = 3;
/** How often the bot checks its session for a new completed answer to forward. */
const ANSWER_WATCH_MS = 1_500;
/** After a message is admitted, how long the watch keeps reading for its answer (a longer task keeps the worker busy). */
const ANSWER_WAIT_MS = 120_000;
const FAILURE_ATTEMPTS = 5;
// 队列满时暂停读取，未读回答仍留在 Durable，不能丢弃最早的待发项。
const MAX_PENDING = 128;
const MAX_RETRY_MS = 300_000;
const RETRIES_PER_ROUND = 4;
const QUICK_RETRIES = 4;

/** The bot's live state in memory (never on disk: the token lives in `WechatStore`). */
const State = defineTypedState("p2.wechat-state", {
	schema: WeixinStateSchema,
	version: 1,
	initial: (): WeixinState => ({ status: "signed-out" }),
});

/**
 * The model an existing bot session row moves to, or undefined to leave it. Only a default the catalog resolves may
 * replace a row that is the old hard-coded fallback (`anthropic`) or one this machine cannot run; a default the catalog
 * cannot resolve would trade one "Unknown model" for another.
 */
export function healModel(
	existing: { provider: string; modelId: string },
	chosen: { provider: string; modelId: string } | undefined,
	resolves: (provider: string, modelId: string) => boolean,
): { provider: string; modelId: string } | undefined {
	if (chosen === undefined) return undefined;
	if (chosen.provider === existing.provider && chosen.modelId === existing.modelId) return undefined;
	if (
		(existing.provider === "anthropic" || !resolves(existing.provider, existing.modelId)) &&
		resolves(chosen.provider, chosen.modelId)
	)
		return chosen;
	return undefined;
}

export default defineFacet((host) => {
	// 仅观察现有收发循环；健康查询不能持有 Weixin 或启动轮询。
	let activity:
		| { savedAt: number; botId: string; userId: string; lastPoll?: number; lastInbound?: number; expired: boolean }
		| undefined;
	host.serve(WechatHealth, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const catalog = self.get(Catalog, {});
		const server = self.get(Server, {});
		return {
			variant: "owner",
			members: {
				snapshot: async () => {
					const store = await WechatStore.open(server.info.value.dataDir);
					const account = await store.read();
					if (!account) return { configured: false, expired: false };
					const row = catalog.sessions.value.find((s) => s.id === WECHAT_SESSION_ID);
					const box = row && (await store.readOutbox(account, row.createdAt));
					const last = box && (await store.readReceipts(box)).at(-1);
					const current =
						activity?.savedAt === account.savedAt &&
						activity.botId === account.botId &&
						activity.userId === account.userId
							? activity
							: undefined;
					return {
						configured: true,
						expired: current?.expired ?? false,
						...(current?.lastPoll ? { lastPoll: current.lastPoll } : {}),
						...(current?.lastInbound ? { lastInbound: current.lastInbound } : {}),
						...(box
							? {
									pending: box.pending.length,
									attempts: box.pending.reduce((n, p) => n + p.attempts, 0),
									overdue: box.pending.filter((p) => p.nextAt > 0 && p.nextAt < Date.now() - 60000).length,
								}
							: {}),
						...(last ? { lastAccepted: last.acceptedAt } : {}),
					};
				},
			},
		};
	});
	// The bot runs as its own local object: one is created the first time anyone gets it and stays up with the
	// process, which is what a receive loop needs. The owner's view below only forwards to it.
	// `linger`: once the settings page (or anything else) has got the bot, its object stays live long after the last
	// reference is released, so the receive loop keeps running while the process does.
	host.serve(
		Weixin,
		(_params, self) => {
			const server = self.get(Server, {});
			/** Which session workers run, and (from the status store) which have foreground work. */
			const hosts = self.get(Hosts, {});
			const statuses = self.get(StatusStore, {});
			const natives = serverOf(self);
			const state = self.state(State);
			/** The catalogue of signed-in models: a registry handle, valid only here in the factory; `.value` reads live. */
			const modelResources = self.registry(ModelResources);
			/** The session catalog (the server's local object): a handle valid only here; `.value` reads it live. */
			const catalog = self.get(Catalog, {});

			// The store and the current login attempt live for this facet; a reload starts clean.
			const storeRef = self.open(
				async () => WechatStore.open(server.info.value.dataDir),
				(store) => store.drain(),
			);
			let attempt: AbortController | undefined;
			let pendingPin: string | undefined;
			let loop: AbortController | undefined;
			/** The object's live scope: the receive loop runs there, and a new login restarts it there. */
			let live: Ctx | undefined;
			/** Message IDs already forwarded: a long-poll retry or a cursor rewind repeats them. */
			const handled = new Set<number>();
			/** The context token of the latest inbound batch: the conversation an answer is sent into. */
			let latestContext: string | undefined;
			/** A message the watch is waiting for an answer to: it keeps reading the worker while this holds. */
			let awaitingAnswer = false;
			/** When that message was admitted; past `ANSWER_WAIT_MS` the watch stops reading even without an answer. */
			let sentAt = 0;

			/** The session the bot talks in, created on first use (the server knows every session's row). */
			/** The owner's default model from the live resources; undefined before the configuration has been read. */
			const ownerModel = (): { model: { provider: string; modelId: string }; thinkingLevel: string } | undefined => {
				const settings = modelResources.value?.resources.settings as
					| { defaultModel?: { provider: string; modelId: string; thinkingLevel?: string } }
					| undefined;
				const chosen = settings?.defaultModel;
				return chosen
					? {
							model: { provider: chosen.provider, modelId: chosen.modelId },
							thinkingLevel: chosen.thinkingLevel ?? "medium",
						}
					: undefined;
			};

			const wechatSession = async (ctx: Ctx): Promise<{ id: string }> => {
				const existing = catalog.sessions.value.find((session) => session.id === WECHAT_SESSION_ID);
				if (existing) {
					// A session made before the owner's model was known (or by a build that hard-coded one) keeps a model
					// this machine cannot run: move it to the owner's default rather than failing every message.
					const chosen = ownerModel();
					const resources = modelResources.value?.resources;
					if (chosen !== undefined) {
						const moveTo = healModel(
							existing.model,
							chosen.model,
							(provider, modelId) => resources?.models.getModel?.(provider, modelId) !== undefined,
						);
						if (moveTo !== undefined)
							await catalog.update(
								{
									id: existing.id,
									model: moveTo,
									thinkingLevel: chosen.thinkingLevel,
								},
								ctx,
							);
					}
					// A session opened in p2's private data directory keeps the files panel refused ("Workspace is
					// private"): move it to the owner's home, where every other session starts.
					if (
						existing.cwd === server.info.value.dataDir ||
						existing.cwd.startsWith(`${server.info.value.dataDir}/`)
					) {
						await catalog.update({ id: existing.id, cwd: natives().local?.business?.roots[0] ?? homedir() }, ctx);
					}
					return existing;
				}
				return catalog.create(
					{
						id: WECHAT_SESSION_ID,
						cwd: natives().local?.business?.roots[0] ?? homedir(),
						title: "微信",
						// The owner's default model: the bot's conversation belongs to the owner, not to a place with its
						// own model choice.
						model: ownerModel()?.model ?? { provider: "anthropic", modelId: "claude-sonnet-5-5" },
						thinkingLevel: ownerModel()?.thinkingLevel ?? "medium",
					},
					ctx,
				);
			};

			/**
			 * Runs `action` on the Weixin session's worker, holding it (starting it if needed) as the broker does. Each
			 * attempt gets a root scope of its own, settled with the call, so holds from earlier rounds do not accumulate.
			 * The hold restarts the worker's idle clock, which is why the answer watch holds only while the worker runs.
			 */
			const withPeer = async <T>(
				ctx: Ctx,
				action: (peer: Awaited<ReturnType<typeof holdPeer>>, peerCtx: Ctx) => Promise<T>,
			): Promise<T> => {
				const session = await wechatSession(ctx);
				const attempt = () =>
					natives().root(async (peerCtx) => {
						const peer = await awaitWithContext(peerCtx.get(PeerConversation, { session: session.id }), peerCtx);
						return action(peer, peerCtx);
					}, ctx);
				for (let tries = 0; ; tries++) {
					try {
						return await attempt();
					} catch (error) {
						// The worker went away under the reference: one retry with a fresh one (sends dedupe by request ID).
						if (tries >= 1 || signalOf(ctx).aborted) throw error;
					}
				}
			};

			/** The model the tidying uses: the cheapest now (the HR manager's own choice comes later). */
			const curateModel = (): PricedModel | undefined => {
				const resources = modelResources.value;
				return resolveCurateModel(
					(resources?.resources.models.getModels() ?? []).map((model) => ({
						provider: model.provider,
						modelId: model.id,
						inputPrice: model.cost?.input,
						outputPrice: model.cost?.output,
					})),
					"cheapest",
				);
			};

			const set = (patch: Partial<WeixinState>, ctx: Parameters<typeof state.change>[1]) =>
				state.change((draft) => {
					Object.assign(draft, patch);
				}, ctx);

			/** Resumes a stored login: no scan, straight to polling for messages. */
			const resume = async (ctx: Parameters<typeof state.change>[1]) => {
				const account = await storeRef.value.read();
				if (!account) return false;
				await set(
					{ status: "connected", account: { botId: account.botId, userId: account.userId }, qr: undefined },
					ctx,
				);
				return true;
			};

			// The object's own live scope: what outlives any single method call. A stored account resumes here (no scan
			// again), and the receive loop runs here, because a method call's ctx settles when the method returns.
			self.onLive(async (ctx) => {
				live = ctx;
				// The scope's end (a host close, say) must end an in-flight getupdates too: the long poll may sit on the
				// backend for a minute, and a fetch left running holds the whole close until Chord's drain gives up.
				const endLoop = (): void => loop?.abort();
				signalOf(ctx).addEventListener("abort", endLoop, { once: true });
				try {
					await resume(ctx).catch(() => {});
					await runLoop(ctx);
					// The loop ends at logout or token expiry; the scope stays for a later login to restart it in.
					await untilAborted(ctx);
				} finally {
					signalOf(ctx).removeEventListener("abort", endLoop);
					live = undefined;
				}
			});

			const runLogin = async (ctx: Parameters<typeof state.change>[1]): Promise<void> => {
				attempt?.abort();
				const controller = new AbortController();
				attempt = controller;
				await set({ status: "waiting-scan", error: undefined, account: undefined }, ctx);
				let hostBase = "";
				for (let refresh = 0; !controller.signal.aborted; refresh++) {
					const ticket = await fetchQrTicket(fetch);
					if (!ticket.ok) {
						await set({ status: "error", error: ticket.message, qr: undefined }, ctx);
						return;
					}
					await set({ status: "waiting-scan", qr: ticket.value }, ctx);
					pendingPin = undefined;
					// Poll this ticket until it resolves or expires.
					while (!controller.signal.aborted) {
						const url = qrStatusUrl(ticket.value.qrcode, pendingPin);
						const response = await fetch(
							hostBase ? `${hostBase}${new URL(url).pathname + new URL(url).search}` : url,
							{
								headers: { "iLink-App-Id": "bot" },
								signal: AbortSignal.any([controller.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
							},
						).catch(() => undefined);
						if (controller.signal.aborted) return;
						if (!response?.ok) continue;
						const status = parseQrStatus(await response.json().catch(() => undefined));
						switch (status.status) {
							case "need-verify-code":
								await set({ status: "need-pin" }, ctx);
								pendingPin = undefined;
								continue;
							case "scaned":
								await set({ status: "scaned" }, ctx);
								pendingPin = undefined;
								continue;
							case "scaned-redirect":
								if (status.redirectHost) hostBase = `https://${status.redirectHost}`;
								continue;
							case "confirmed": {
								if (!status.credentials) continue;
								const account: Account = { ...status.credentials, savedAt: Date.now() };
								if (controller.signal.aborted) return;
								loop?.abort();
								await storeRef.value.save(account);
								if (controller.signal.aborted) return;
								handled.clear();
								awaitingAnswer = false;
								sentAt = 0;
								await set(
									{
										status: "connected",
										account: { botId: account.botId, userId: account.userId },
										qr: undefined,
										error: undefined,
									},
									ctx,
								);
								// A confirmed login always starts a fresh receive loop; runLoop aborts any previous controller.
								if (live !== undefined) void runLoop(live).catch(() => {});
								return;
							}
							case "expired":
							case "verify-code-blocked":
								// This ticket is dead: mint a new one, up to MAX_TICKET_REFRESH times.
								if (refresh >= MAX_TICKET_REFRESH) {
									await set(
										{ status: "error", error: "The QR code expired too many times.", qr: undefined },
										ctx,
									);
									return;
								}
								refresh = -1; // the outer loop's ++ makes this 0: a new ticket starts a new count
								break;
							default:
								continue;
						}
						break;
					}
				}
			};

			/** One batch as the bot forwards it: tidied and sent to its own conversation; the watch loop answers. */
			const forward = async (
				ctx: Ctx,
				controller: AbortController,
				batch: { text: string; messageIds: number[]; contextToken?: string },
			): Promise<void> => {
				if (controller.signal.aborted || batch.messageIds.every((id) => handled.has(id))) return;
				for (const id of batch.messageIds) handled.add(id);
				// A long conversation would grow this forever; a thousand recent IDs is more than a rewind reaches.
				if (handled.size > 1000) {
					const keep = [...handled].slice(-500);
					handled.clear();
					for (const id of keep) handled.add(id);
				}
				processLogs.append(
					"wechat",
					"event",
					`forwarding batch ${batch.messageIds.join(",")}: ${batch.text.slice(0, 40)}`,
				);
				const model = curateModel();
				const text = model
					? await makeCurator({
							async complete(prompt, _signal) {
								const resources = modelResources.value;
								if (!resources) throw new Error("no models");
								const target = resources.resources.models.getModel?.(model.provider, model.modelId);
								if (!target) throw new Error("model not found");
								const stream = resources.resources.models.streamSimple(target, {
									system: "",
									messages: [{ role: "user", content: prompt }],
								} as never);
								let reply = "";
								for await (const event of stream) {
									if (event.type === "text_delta") reply += event.delta;
								}
								return reply;
							},
						}).tidy(batch.text, new AbortController().signal)
					: batch.text;
				// Logout or a settled scope during the curator await: this batch must not touch the store, the memory state
				// or the session afterwards.
				if (controller.signal.aborted) return;
				processLogs.append("wechat", "event", `tidied: ${text.slice(0, 60)}`);
				latestContext = batch.contextToken ?? latestContext;
				if (batch.contextToken !== undefined) await storeRef.value.saveContext(batch.contextToken).catch(() => {});
				if (controller.signal.aborted) return;
				const session = await wechatSession(ctx);
				if (controller.signal.aborted) return;
				processLogs.append("wechat", "event", `session ${session.id}`);
				await withPeer(ctx, async (peer, peerCtx) => {
					if (controller.signal.aborted) return;
					await peer.send(
						{
							source: WECHAT_SESSION_ID,
							title: "微信Bot",
							requestId: `wx-${batch.messageIds[0]}`,
							message: text,
							followUp: true,
							// Only the signed-in owner's messages reach here (the loop filters by `fromUserId`): the turn
							// they start may act for the owner, as if the owner had typed into that conversation.
							origin: "owner",
						},
						peerCtx,
					);
				});
				// Its answer is not in the conversation yet: the watch keeps reading the worker until it is.
				if (controller.signal.aborted) return;
				awaitingAnswer = true;
				sentAt = Date.now();
				if (activity) activity.lastInbound = sentAt;
			};

			// 只有第一次绑定既有会话才跳过历史回答。之后从上次已入队的位置继续，而非从最新回答开始。
			const watchAnswers = async (controller: AbortController, watchingSince: number, ctx: Ctx): Promise<void> => {
				let baseline = false;
				let lastFailureTask: number | undefined;
				let outbox: Outbox | undefined;
				let dirty = false;
				let catchUp = false;
				const stopped = () => controller.signal.aborted || signalOf(ctx).aborted;
				const persist = async (box: Outbox) => {
					dirty = true;
					await storeRef.value.saveOutbox(box);
					dirty = false;
				};
				const deliver = async (account: Account, box: Outbox, item: Outbox["pending"][number]) => {
					if (stopped()) return;
					const sent = await sendText(fetch, account, account.userId, item.text, item.context, {
						clientId: item.clientId,
						signal: controller.signal,
					});
					if (stopped()) return;
					if (sent.ok) {
						const acceptedAt = Date.now();
						box.pending.splice(box.pending.indexOf(item), 1);
						await persist(box);
						if (stopped()) return;
						// 出队在先。诊断写入失败只会缺少回执，不能让微信重复收到已确认的回答。
						try {
							await storeRef.value.recordReceipt(box, {
								entryId: item.entryId,
								attempts: item.attempts + 1,
								acceptedAt,
							});
						} catch {
							processLogs.append("wechat", "error", `could not save receipt for answer ${item.entryId}`);
						}
						if (stopped()) return;
						processLogs.append("wechat", "event", `sent answer ${item.entryId}`);
						await set({ lastMessageAt: Date.now() }, ctx);
					} else {
						item.attempts++;
						const delay = Math.min(
							MAX_RETRY_MS,
							ANSWER_WATCH_MS * 2 ** Math.max(0, item.attempts - QUICK_RETRIES),
						);
						item.nextAt = Date.now() + delay;
						await persist(box);
						if (stopped()) return;
						processLogs.append(
							"wechat",
							"error",
							`answer ${item.entryId} attempt ${item.attempts} failed (${sent.code}); retry in ${delay} ms`,
						);
						await set({ error: sent.message }, ctx);
					}
				};
				// 下一次运行会清除失败快照；重试不能依赖再次读取它，或使用新消息的回复地址。
				const failureQueue = new Map<
					number,
					{ text: string; context: string | undefined; admitted: number; attempts: number }
				>();
				const sendFailures = async (account: Account): Promise<boolean> => {
					for (const [taskId, failure] of failureQueue) {
						if (stopped()) return false;
						const sent = await sendText(fetch, account, account.userId, failure.text, failure.context, {
							signal: controller.signal,
						});
						if (stopped()) return false;
						if (!sent.ok && ++failure.attempts < FAILURE_ATTEMPTS) {
							await set({ error: sent.message }, ctx);
							return false;
						}
						failureQueue.delete(taskId);
						if (sentAt === failure.admitted) awaitingAnswer = false;
						if (sent.ok) {
							processLogs.append("wechat", "event", `sent run failure ${taskId}`);
							await set({ lastMessageAt: Date.now() }, ctx);
						} else {
							processLogs.append("wechat", "error", `skipping run failure ${taskId}: ${sent.message}`);
							await set({ error: sent.message }, ctx);
						}
					}
					return true;
				};
				const gate = new WatchGate();
				/** The bot session's own status, as last seen: a change in another session's status never wakes a read. */
				let seenStatus = JSON.stringify(statuses.statuses.value[WECHAT_SESSION_ID]);
				const statusWatch = await statuses.statuses.watch(ctx);
				statusWatch.start(async (call) => {
					if (call.kind !== "value") return;
					const next = JSON.stringify(call.value[WECHAT_SESSION_ID]);
					if (next === seenStatus) return;
					seenStatus = next;
					gate.moved();
				});
				/** One watch round: reads the bot session when woken; a throw hands the wake to the next round. */
				const round = async (): Promise<void> => {
					const account = await storeRef.value.read();
					if (!account || stopped()) return;
					const row = catalog.sessions.value.find((candidate) => candidate.id === WECHAT_SESSION_ID);
					if (!row || row.archivedAt !== null) return;
					if (
						outbox &&
						(outbox.botId !== account.botId ||
							outbox.userId !== account.userId ||
							outbox.createdAt !== row.createdAt)
					) {
						outbox = undefined;
						baseline = false;
						dirty = false;
						catchUp = false;
						failureQueue.clear();
						lastFailureTask = undefined;
					}
					outbox ??= await storeRef.value.readOutbox(account, row.createdAt);
					if (stopped()) return;
					if (outbox) {
						// 先补写上轮未落盘的状态，尤其不能因确认写入失败就在本进程内再次发送。
						if (dirty) await persist(outbox);
						const now = Date.now();
						for (const item of outbox.pending.filter((item) => item.nextAt <= now).slice(0, RETRIES_PER_ROUND)) {
							await deliver(account, outbox, item);
							if (stopped()) return;
						}
						if (outbox.pending.length >= MAX_PENDING) {
							catchUp = true;
							return;
						}
					}
					// 旧通知未发出时仍要读取新的失败；同一轮只重试一次。
					const retryFailure = failureQueue.size > 0 && !(await sendFailures(account));
					if (stopped()) return;
					// The watcher binds an existing, unarchived session only, and only once its model can be decided:
					// before the host's activation settles, neither the owner's default (which replaces one this
					// machine cannot run) nor the model catalog is readable, and a start with an unknown model fails
					// its address for good. A row is decidable when its own model resolves, or when the owner's default
					// does (the heal then leaves a runnable row). The forward path creates the session on the first
					// message instead.
					const resources = modelResources.value?.resources;
					const chosen = ownerModel();
					const resolves = (model: { provider: string; modelId: string } | undefined) =>
						model !== undefined && resources?.models.getModel?.(model.provider, model.modelId) !== undefined;
					if (!resolves(row.model) && !resolves(chosen?.model)) return;
					// A hold restarts the worker's idle clock, so a round that holds an idle worker keeps it (and all
					// the conversation state a team's session holds) resident for good. The first round holds it once,
					// for the baseline; afterwards it is held only while it has foreground work (an answer is on its
					// way), in the round that sees that work settle, or while a message just admitted awaits its answer.
					// A round without any of those lets the worker idle out.
					const busy = (statuses.statuses.value[WECHAT_SESSION_ID]?.busy.length ?? 0) > 0;
					const awaiting = awaitingAnswer && Date.now() - sentAt < ANSWER_WAIT_MS;
					const running = hosts.workers.value[WECHAT_SESSION_ID]?.running === true;
					const reading = gate.reading(baseline && !catchUp, running, busy, awaiting);
					if (!reading) {
						// Nothing can be read this round (no wake, or the worker is stopped): nothing is consumed, so a
						// move or a send retry waits for the worker to run.
						gate.idle();
						return;
					}
					if (!baseline || !outbox) {
						const latest =
							row.createdAt < watchingSince
								? await withPeer(ctx, (peer, peerCtx) => peer.answer({}, peerCtx))
								: undefined;
						if (stopped()) return;
						lastFailureTask = latest?.failure?.taskId;
						if (!outbox) {
							outbox = {
								botId: account.botId,
								userId: account.userId,
								createdAt: row.createdAt,
								after: latest?.entryId ?? 0,
								pending: [],
							};
							await persist(outbox);
						}
						baseline = true;
					}
					const box = outbox;
					let retrySend = false;
					for (;;) {
						if (stopped()) return;
						if (box.pending.length >= MAX_PENDING) {
							catchUp = true;
							break;
						}
						const answer = await withPeer(ctx, (peer, peerCtx) => peer.answer({ after: box.after }, peerCtx));
						if (stopped()) return;
						const failure = answer.failure;
						if (failure && failure.taskId !== lastFailureTask) {
							lastFailureTask = failure.taskId;
							failureQueue.set(failure.taskId, {
								text: failureMessage(failure),
								context: latestContext,
								admitted: sentAt,
								attempts: 0,
							});
						}
						if (answer.text !== undefined && answer.entryId !== undefined) {
							const item = {
								entryId: answer.entryId,
								text: answer.text,
								clientId: randomUUID(),
								attempts: 0,
								nextAt: 0,
								...(latestContext === undefined ? {} : { context: latestContext }),
							};
							box.pending.push(item);
							box.after = item.entryId;
							awaitingAnswer = false;
							await persist(box);
							await deliver(account, box, item);
							continue;
						}
						if (retryFailure || (failureQueue.size && !(await sendFailures(account)))) {
							retrySend = true;
							break;
						}
						// A scan that hit its cap with no answer still names the last entry it read: move the
						// cursor past that answerless stretch instead of rescanning it forever.
						if (answer.entryId !== undefined && answer.limited) {
							box.after = answer.entryId;
							await persist(box);
							continue;
						}
						catchUp = false;
						break;
					}
					gate.read(busy, retrySend);
				};
				try {
					while (!stopped()) {
						try {
							await round();
						} catch (error) {
							// A wake belongs to the round that reads: a failed round hands it to the next one, so a
							// transient error (a worker restart under the read, a store hiccup) cannot close the gate
							// until the next WeChat message.
							processLogs.append("wechat", "error", `answer watch round failed: ${errorMessage(error)}`);
							if (gate.failed()) {
								processLogs.notice(
									"wechat",
									`The answer watch failed ${WatchGate.RETRY_LIMIT} rounds in a row and waits for the session's status to change again: ${errorMessage(error)}`,
								);
							}
						}
						await sleep(ANSWER_WATCH_MS);
					}
				} finally {
					await statusWatch.stop();
				}
			};

			/** The receive loop: wait for a signed-in account, then long-poll, group, forward, until the scope ends. */
			const runLoop = async (ctx: Ctx): Promise<void> => {
				loop?.abort();
				const controller = new AbortController();
				loop = controller;
				const watchingSince = Date.now();
				try {
					let buf = await storeRef.value.readBuf();
					const context = await storeRef.value.readContext();
					if (controller.signal.aborted) return;
					latestContext = context;
					void watchAnswers(controller, watchingSince, ctx).catch((error: unknown) => {
						processLogs.append("wechat", "error", `answer watch ended: ${errorMessage(error)}`);
					});
					let backoff = 1000;
					while (!controller.signal.aborted && !signalOf(ctx).aborted) {
						const account = await storeRef.value.read();
						if (!account) {
							// Not signed in yet (or signed out): look again shortly, without burning the API.
							await new Promise((resolve) => setTimeout(resolve, 2000));
							continue;
						}
						const result = await getUpdates(fetch, account, buf, controller.signal);
						if (controller.signal.aborted) return;
						if (
							activity?.savedAt !== account.savedAt ||
							activity.botId !== account.botId ||
							activity.userId !== account.userId
						)
							activity = {
								savedAt: account.savedAt,
								botId: account.botId,
								userId: account.userId,
								expired: false,
							};
						const decision = nextPollDelay(result, backoff);
						activity.expired = decision.stop;
						if (result.ok) activity.lastPoll = Date.now();
						if (decision.stop) {
							await set({ status: "error", error: "token-expired", account: undefined }, ctx);
							return;
						}
						backoff = decision.next;
						if (decision.delayMs) await new Promise((resolve) => setTimeout(resolve, decision.delayMs));
						if (controller.signal.aborted) return;
						if (!result.ok) continue;
						buf = result.value.buf;
						await storeRef.value.saveBuf(buf).catch(() => {});
						// The bot serves its signed-in owner only: a stranger's message must not drive the agent, nor
						// replace `latestContext` with a reply address the owner's answers would then be sent into. An
						// update with no sender matches nobody: empty is not an identity, and its turns act as the owner's.
						for (const batch of group(
							result.value.updates.filter(
								(update) => update.fromUserId !== "" && update.fromUserId === account.userId,
							),
							Date.now(),
						))
							await forward(ctx, controller, batch).catch((error: unknown) => {
								processLogs.append("wechat", "error", `forward failed: ${errorMessage(error)}`);
							});
					}
				} finally {
					// The watch shares this controller: it must not outlive the receive loop on a settled scope.
					controller.abort();
					if (loop === controller) loop = undefined;
				}
			};

			return {
				bot: deriveTyped(self, [state], ([value]) => value),
				startLogin: async (ctx) => {
					void runLogin(ctx).catch(() => {});
					return null;
				},
				submitPin: async ({ pin }, ctx) => {
					pendingPin = pin;
					await set({ status: "scaned" }, ctx);
					return null;
				},
				logout: async (ctx) => {
					attempt?.abort();
					attempt = undefined;
					loop?.abort();
					loop = undefined;
					await storeRef.value.clear();
					// Nothing of the previous account may survive into the next login: the reply context, the
					// deduplicated message ids and the pending answer wait belong to it.
					latestContext = undefined;
					handled.clear();
					awaitingAnswer = false;
					sentAt = 0;
					await set({ status: "signed-out", qr: undefined, account: undefined, error: undefined }, ctx);
					return null;
				},
			};
		},
		{ linger: 365 * 24 * 60 * 60 * 1000 },
	);

	// 只读已原子落盘的快照，不持有 Weixin，避免查看历史时启动收发循环。
	host.serve(WechatDelivery, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owner only");
		const catalog = self.get(Catalog, {});
		const server = self.get(Server, {});
		return {
			variant: "owner",
			members: {
				lookup: async ({ entry }) => {
					const row = catalog.sessions.value.find((item) => item.id === WECHAT_SESSION_ID);
					if (!row) return { status: "unknown" };
					const store = await WechatStore.open(server.info.value.dataDir);
					const account = await store.read();
					const box = account && (await store.readOutbox(account, row.createdAt));
					const pending = box?.pending.find((item) => item.entryId === entry);
					if (pending) return { status: "pending", attempts: pending.attempts, nextAt: pending.nextAt };
					const receipt = box && (await store.readReceipts(box)).findLast((item) => item.entryId === entry);
					if (!receipt) return { status: "unknown" };
					return { status: "accepted", attempts: receipt.attempts, acceptedAt: receipt.acceptedAt };
				},
			},
		};
	});

	// The owner's view: the same state and actions, forwarded. Getting it also wakes the bot, so opening the settings
	// page resumes a stored login even when no page had held it yet.
	host.serve(WeixinService, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owner only");
		const bot = self.get(Weixin, {});
		return {
			variant: "owner",
			members: {
				bot: bot.bot,
				startLogin: (ctx) => bot.startLogin(ctx),
				submitPin: (args, ctx) => bot.submitPin(args, ctx),
				logout: (ctx) => bot.logout(ctx),
			},
		};
	});
});

/** The session's worker as the bot holds it: the server's own peer reference (the broker's, from this side). */
const holdPeer = (session: string, ctx: Ctx) => awaitWithContext(ctx.get(PeerConversation, { session }), ctx);

/** The Weixin text for a run failure: its reason, and its detail when that says more than the reason. */
function failureMessage(failure: { readonly reason: string; readonly text: string }): string {
	const text = failure.text.trim();
	return text === "" || text === failure.reason
		? `运行失败（${failure.reason}）`
		: `运行失败（${failure.reason}）：${text}`;
}

/** An error as one log line: its message, or its text when it is not an `Error`. */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
