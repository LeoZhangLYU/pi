// The Weixin bot's server facet: the QR login state machine, the stored account it resumes from, and the loop that
// forwards Weixin messages to the main conversation as the team member "WeixinBot".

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
	Weixin,
	WeixinService,
	type WeixinState,
	WeixinStateSchema,
} from "./contract.ts";
import { group, makeCurator, nextPollDelay, type PricedModel, resolveCurateModel } from "./curate.ts";
import { fetchQrTicket, getUpdates, parseQrStatus, qrStatusUrl, sendText } from "./protocol.ts";
import { type Account, WechatStore } from "./store.ts";
import { WatchGate } from "./watch-gate.ts";

/** QR tickets expire; the backend's own long poll is 35 s. */
const POLL_TIMEOUT_MS = 35_000;
/** How many expired/blocked tickets before the owner is asked to try again later. */
const MAX_TICKET_REFRESH = 3;
/** How often the bot checks its session for a new completed answer to forward. */
const ANSWER_WATCH_MS = 1_500;
/** After a message is admitted, how long the watch keeps reading for its answer (a longer task keeps the worker busy). */
const ANSWER_WAIT_MS = 120_000;
/** Send attempts for one answer before the bot gives up on it and moves on. */
const SEND_ATTEMPTS = 5;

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
				() => {},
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
						await catalog.update({ id: existing.id, cwd: homedir() }, ctx);
					}
					return existing;
				}
				return catalog.create(
					{
						id: WECHAT_SESSION_ID,
						cwd: homedir(),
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
								await storeRef.value.save(account);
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
				if (batch.messageIds.every((id) => handled.has(id))) return;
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
				const session = await wechatSession(ctx);
				processLogs.append("wechat", "event", `session ${session.id}`);
				await withPeer(ctx, async (peer, peerCtx) => {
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
				awaitingAnswer = true;
				sentAt = Date.now();
			};

			/**
			 * Forwards the bot session's main conversation's completed answers to Weixin: a scheduled task's answer
			 * arrives with no WeChat message of its own, and each answer must go out exactly once. The first completed
			 * poll is the baseline, so a restart does not repeat answers sent before it (a session created while the
			 * watch runs has nothing before it, so its first answer goes out); after that the broker's cursor drains
			 * every answer in order, including ones completed while the conversation kept running.
			 *
			 * A round reads only while the worker runs and something woke it (see `WatchGate`), and only a round that
			 * read consumes its wake: a round that threw keeps it and the next round retries, so one transient error
			 * cannot close the gate until the next WeChat message.
			 */
			const watchAnswers = async (controller: AbortController, ctx: Ctx): Promise<void> => {
				let baseline = false;
				let lastSent: number | undefined;
				/** The newest run failure already sent (or seen at the baseline), so each task's failure goes out once. */
				let lastFailureTask: number | undefined;
				/** When this watch began: a session created before it may hold answers forwarded in an earlier run. */
				const watchingSince = Date.now();
				/** Whether such a session existed, decided the first time its row is decidable (see `firstLook`). */
				let existed = false;
				/** Decided once: before that, the catalog may still be loading and the row invisible for reasons unrelated to age. */
				let firstLook = true;
				/** Failed sends per answer: after a few, the answer is skipped so it cannot hold the later ones back. */
				const failures = new Map<number, number>();
				/** Failed sends per run failure: after a few, the failure is skipped so later answers are not held back. */
				const failureFailures = new Map<number, number>();
				const stopped = () => controller.signal.aborted || signalOf(ctx).aborted;
				/** Sends a run failure once, recording its task once sent or skipped; false while a retry is due next round. */
				const sendFailure = async (
					account: Account,
					failure: { readonly reason: string; readonly text: string; readonly taskId: number },
				): Promise<boolean> => {
					const sent = await sendText(fetch, account, account.userId, failureMessage(failure), latestContext);
					if (sent.ok) {
						lastFailureTask = failure.taskId;
						awaitingAnswer = false;
						failureFailures.delete(failure.taskId);
						await set({ lastMessageAt: Date.now() }, ctx);
						processLogs.append("wechat", "event", `sent run failure ${failure.taskId}`);
						return true;
					}
					const attempts = (failureFailures.get(failure.taskId) ?? 0) + 1;
					await set({ error: sent.message }, ctx);
					if (attempts < SEND_ATTEMPTS) {
						failureFailures.set(failure.taskId, attempts);
						return false;
					}
					processLogs.append("wechat", "error", `skipping run failure ${failure.taskId}: ${sent.message}`);
					failureFailures.delete(failure.taskId);
					lastFailureTask = failure.taskId;
					awaitingAnswer = false;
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
					const row = catalog.sessions.value.find((candidate) => candidate.id === WECHAT_SESSION_ID);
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
					const binds =
						row !== undefined && row.archivedAt === null && (resolves(row.model) || resolves(chosen?.model));
					if (firstLook && row !== undefined && binds) {
						firstLook = false;
						// Its row's age decides, not when it became visible: the catalog is read from SQLite
						// asynchronously and may arrive rounds late, which must not make an old session look like one
						// created while watching (its earlier answers would go out again).
						existed = row.createdAt < watchingSince;
					}
					// A hold restarts the worker's idle clock, so a round that holds an idle worker keeps it (and all
					// the conversation state a team's session holds) resident for good. The first round holds it once,
					// for the baseline; afterwards it is held only while it has foreground work (an answer is on its
					// way), in the round that sees that work settle, or while a message just admitted awaits its answer.
					// A round without any of those lets the worker idle out.
					const busy = (statuses.statuses.value[WECHAT_SESSION_ID]?.busy.length ?? 0) > 0;
					const awaiting = awaitingAnswer && Date.now() - sentAt < ANSWER_WAIT_MS;
					const running = hosts.workers.value[WECHAT_SESSION_ID]?.running === true;
					const reading = gate.reading(baseline, running, busy, awaiting);
					if (!reading) {
						// Nothing can be read this round (no wake, or the worker is stopped): nothing is consumed, so a
						// move or a send retry waits for the worker to run.
						gate.idle();
						return;
					}
					// A round that cannot read for want of an account or a bindable row consumes nothing: the wake
					// stays for the round that can.
					if (!account || !binds) return;
					// Moves the row to a model and place this machine can run before anything is asked of it.
					await wechatSession(ctx);
					if (!baseline) {
						if (existed) {
							// The baseline is only taken once the call returns: a failed round must not look like one.
							const answer = await withPeer(ctx, (peer, peerCtx) => peer.answer({}, peerCtx));
							baseline = true;
							lastSent = answer.entryId;
							lastFailureTask = answer.failure?.taskId;
						} else {
							// Created while watching: the conversation is new, so its first answer is forwarded too.
							baseline = true;
						}
						gate.read(busy);
						return;
					}
					let retrySend = false;
					for (;;) {
						if (stopped()) break;
						const answer = await withPeer(ctx, (peer, peerCtx) => peer.answer({ after: lastSent ?? 0 }, peerCtx));
						if (answer.text !== undefined && answer.entryId !== undefined) {
							if (stopped()) break;
							const sent = await sendText(fetch, account, account.userId, answer.text, latestContext);
							if (sent.ok) {
								lastSent = answer.entryId;
								awaitingAnswer = false;
								failures.delete(answer.entryId);
								await set({ lastMessageAt: Date.now() }, ctx);
								processLogs.append("wechat", "event", `sent answer ${answer.entryId}`);
								continue;
							}
							const attempts = (failures.get(answer.entryId) ?? 0) + 1;
							await set({ error: sent.message }, ctx);
							if (attempts < SEND_ATTEMPTS) {
								failures.set(answer.entryId, attempts);
								retrySend = true;
								break;
							}
							processLogs.append("wechat", "error", `skipping answer ${answer.entryId}: ${sent.message}`);
							failures.delete(answer.entryId);
							lastSent = answer.entryId;
							awaitingAnswer = false;
							continue;
						}
						// No answer in this window: send the run failure once, then advance past an answerless
						// stretch or stop.
						const failure = answer.failure;
						if (failure !== undefined && failure.taskId !== lastFailureTask) {
							if (!(await sendFailure(account, failure))) {
								retrySend = true;
								break;
							}
						}
						// A scan that hit its cap with no answer still names the last entry it read: move the
						// cursor past that answerless stretch instead of rescanning it forever.
						if (answer.entryId !== undefined && answer.limited) {
							lastSent = answer.entryId;
							continue;
						}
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
				void watchAnswers(controller, ctx).catch((error: unknown) => {
					processLogs.append("wechat", "error", `answer watch ended: ${errorMessage(error)}`);
				});
				try {
					let buf = await storeRef.value.readBuf();
					latestContext = (await storeRef.value.readContext()) ?? latestContext;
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
						const decision = nextPollDelay(result, backoff);
						if (decision.stop) {
							await set({ status: "error", error: "token-expired", account: undefined }, ctx);
							return;
						}
						backoff = decision.next;
						if (decision.delayMs) await new Promise((resolve) => setTimeout(resolve, decision.delayMs));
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
