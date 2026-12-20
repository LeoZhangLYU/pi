import {
	AssistantEntry,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	ROOT_CONVERSATION_ID,
	type SubmissionRecord,
	type TaskId,
	ToolResultEntry,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { agentMessage, defineFacet, forbidden, isOwner, peerMessage, signalOf } from "@p2/app/v1";
import { harnessOf, workerOf } from "@p2/app/v1/worker";
import { type SubagentState, Subagents } from "../subagents/contract.worker.ts";
import { WECHAT_SESSION_ID } from "../wechat/contract.ts";
import { serveBoard } from "./board.ts";
import { type Chain, type Hop, MessageTrace, PriorSchema, TeamTrace, type Trace } from "./contract.ts";
import { TeamPulse } from "./operations.ts";
import { teamSnapshot } from "./pulse.ts";

const isPrior = compile(PriorSchema).check;

export default defineFacet((host) => {
	serveBoard(host);
	host.serve(TeamTrace, ({ session, conversation }, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		return {
			variant: "owner",
			members: {
				lookup: ({ entry }, ctx) =>
					worker().liveness.call(async () => {
						const durable = harness().durable;
						const registry = await durable.snapshot(Subagents, ROOT_CONVERSATION_ID, ctx);
						// 正整数 ID 来自 wire，仍在事务中验证分支与每条执行记录的归属。
						return durable.commit(
							(tx) => chain(tx, session, conversation, entry as EntryId, registry, signalOf(ctx)),
							ctx,
						);
					}),
			},
		};
	});
	host.serve(TeamPulse, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		return {
			variant: "owner",
			members: {
				snapshot: (ctx) => worker().liveness.call(() => teamSnapshot(harness().durable, ctx)),
				recent: ({ conversation }, ctx) =>
					worker().liveness.call(() =>
						harness().durable.commit(async (tx) => {
							// 正整数由契约校验，分支只展示自己提交的输入。
							const page = await tx.scanSubmissions(
								{ conversationId: conversation as ConversationId, order: "descending" },
								32,
							);
							const rows = [];
							for (const sub of page.items) {
								signalOf(ctx).throwIfAborted();
								if (sub.type !== "input" || sub.entry === undefined || sub.conversationId !== conversation)
									continue;
								const item = await tx.entry(sub.entry);
								if (item?.conversationId !== conversation) continue;
								const at = item.model?.[0]?.timestamp;
								rows.push({
									entry: sub.entry,
									failed: sub.status === "unanswered",
									...(sub.answer === undefined ? {} : { answer: sub.answer }),
									...(at === undefined ? {} : { at }),
								});
							}
							return rows;
						}, ctx),
					),
			},
		};
	});
	host.serve(MessageTrace, ({ session, conversation }, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		return {
			variant: "owner",
			members: {
				lookup: ({ entry }, ctx) =>
					worker().liveness.call(() =>
						// 契约校验正整数，实际归属仍需在同一事务内核对。
						harness().durable.commit(
							(tx) => readTrace(tx, session, conversation, entry as EntryId, signalOf(ctx)),
							ctx,
						),
					),
			},
		};
	});
});

type Input = Extract<SubmissionRecord, { type: "input" }> & { entry: EntryId };

// 查询占用会话的提交队列；限制扫描和响应大小，不能因查看一条旧消息阻塞整段长会话。
const MAX_SUBMISSIONS = 2048;
const MAX_ENTRIES = 256;

/** 只沿提交的输入、回答或失败任务关联；分支继承的输入不能带出原分支后来的答案。 */
export async function readTrace(
	tx: Tx,
	session: string,
	conversation: number,
	entry: EntryId,
	signal: AbortSignal,
	cache?: Map<number, Awaited<ReturnType<typeof recentInputs>>>,
): Promise<Trace | null> {
	const selected = await tx.entry(entry);
	if (!selected) return null;
	const { conversationId } = selected;
	const page = cache?.get(conversationId) ?? (await recentInputs(tx, selected, signal));
	cache?.set(conversationId, page);
	const { records, limited } = page;
	const matched = records.find((record) => record.entry === entry || record.answer === entry);
	if (!matched) return null;
	const { status, answer, endTaskId } = matched;
	if (conversationId !== conversation) {
		// 回答和输入属于同一原分支，分叉点必须覆盖回答，才能读取这一整轮。
		const branch = await tx.conversation(conversation as ConversationId);
		if (!branch?.parent || answer === undefined) return null;
		const visible = await tx.scanEntries({ conversationId: branch.id, minEntryId: answer, maxEntryId: answer }, 1);
		if (!visible.items.length) return null;
	}
	const group = records
		.filter((record) => {
			if (answer !== undefined) return record.answer === answer;
			if (endTaskId !== undefined) return record.endTaskId === endTaskId;
			return record === matched || (status === "placed" && record.status === "placed");
		})
		.sort((a, b) => a.entry - b.entry);
	const final = answer === undefined ? undefined : await tx.entry(answer);
	if (answer !== undefined && final?.conversationId !== conversationId) return null;
	const endTask = final?.byTaskId ?? endTaskId;
	const task = endTask === undefined ? undefined : await tx.task(endTask);
	if (task && task.conversationId !== conversationId) return null;
	const response = final?.model?.[0];
	const trace: Trace = {
		status,
		emptyAnswer:
			response?.role === "assistant" && !response.content.some((part) => part.type === "text" && part.text.trim()),
		inputs: [],
		events: [],
		partial: limited,
		...(answer === undefined ? {} : { answer }),
		...(endTask === undefined ? {} : { endTask }),
		...(task?.endedAt === undefined ? {} : { endedAt: task.endedAt }),
	};
	if (status === "unanswered") {
		trace.reason = reasons.has(matched.reason) ? matched.reason : "unknown";
		if (matched.reason === "model_error") trace.problem = classify(matched.detail);
	}
	for (const input of group) {
		signal.throwIfAborted();
		const item = await tx.entry(input.entry);
		if (item?.conversationId !== conversationId) return null;
		const peer = peerMessage(item.kind, item.data);
		const agent = agentMessage(item.kind, item.data);
		const source = peer
			? peer.from.id === WECHAT_SESSION_ID && session === WECHAT_SESSION_ID && input.requestId?.includes(":wx-")
				? "wechat"
				: "peer"
			: agent
				? "agent"
				: "user";
		const at = item.model?.[0]?.timestamp;
		const row: Trace["inputs"][number] = {
			submission: input.id,
			entry: input.entry,
			source,
			...(at === undefined ? {} : { at }),
		};
		if (
			agent?.intent === "answered" &&
			agent.answer !== undefined &&
			Number.isSafeInteger(agent.answer) &&
			agent.answer > 0
		) {
			// 只认报告指向的原始回答；成员可能已经执行了另一轮，或已被删除。
			const reported = await tx.entry(AssistantEntry, agent.answer as EntryId);
			const message = reported?.model?.[0];
			if (reported?.conversationId === agent.from.conversationId && message?.role === "assistant") {
				const followUp = message.diagnostics?.find((item) => item.type === "text_only_finalize");
				row.reportedFinalize = followUp !== undefined;
				if (isPrior(followUp?.details)) row.prior = followUp.details;
			}
		}
		trace.inputs.push(row);
	}
	if (status === "unanswered" && endTask === undefined) {
		// 旧失败没有固定终点，后续 continue 甚至可以没有新的用户消息。
		trace.partial = true;
		return trace;
	}
	const query = { conversationId, minEntryId: group[0]!.entry, maxEntryId: answer, order: "ascending" } as const;
	let next: Cursor | undefined;
	const attempts = new Map<number, number>();
	for (let count = 0; count < MAX_ENTRIES; count += 16) {
		signal.throwIfAborted();
		const page = await tx.scanEntries(query, 16, next);
		for (const item of page.items) {
			if (item.conversationId !== conversationId) continue;
			// 同一会话一次只有一轮生成。任务 ID 按创建顺序递增，最后一轮的子工具可晚于生成任务创建。
			if (endTaskId !== undefined && AssistantEntry.is(item)) {
				// 调度器代写的中断没有任务 ID，可能属于后一次运行。
				if (item.byTaskId === undefined) {
					trace.partial = true;
					return trace;
				}
				if (item.byTaskId > endTaskId) return trace;
			}
			const event = traceEvent(item, attempts);
			if (event) trace.events.push(event);
		}
		if (!page.next) return trace;
		next = page.next;
	}
	trace.partial = true;
	return trace;
}

async function recentInputs(tx: Tx, { conversationId }: EntryRecord, signal: AbortSignal) {
	const records: Input[] = [];
	let cursor: Cursor | undefined;
	let scanned = 0;
	do {
		signal.throwIfAborted();
		const page = await tx.scanSubmissions({ conversationId, order: "descending" }, 128, cursor);
		records.push(
			...page.items.filter((record): record is Input => record.type === "input" && record.entry !== undefined),
		);
		scanned += page.items.length;
		cursor = page.next;
	} while (cursor && scanned < MAX_SUBMISSIONS);
	return { records, limited: cursor !== undefined };
}

const reporterInput = compile(
	obj(
		{
			name: str(),
			conversationId: int({ minimum: 1 }),
			parent: int({ minimum: 1 }),
			delegation: int({ minimum: 1 }),
		},
		{ open: true },
	),
).check;

/** 仅沿工具创建的 Reporter、精确的接收提交和报告中的回答引用展开。 */
async function chain(
	tx: Tx,
	session: string,
	conversation: number,
	entry: EntryId,
	registry: Readonly<SubagentState> | undefined,
	signal: AbortSignal,
): Promise<Chain | null> {
	const cache = new Map<number, Awaited<ReturnType<typeof recentInputs>>>();
	const root = await readTrace(tx, session, conversation, entry, signal, cache);
	const selected = await tx.entry(entry);
	if (!root || !selected) return null;
	const result: Chain = { partial: root.partial, hops: [], tokens: 0, cost: 0, unpriced: 0 };
	const seen = new Set<number>();
	const counted = new Set<number>();
	const reported = new Set<number>();
	let budget = 512;
	let nestedBudget = 512;
	let reporterTasks: number[] | undefined;
	async function reporters(id: ConversationId, event: Extract<Trace["events"][number], { kind: "tool" }>) {
		const ids: TaskId[] = [];
		if (!registry || event.task === undefined) return ids;
		const direct = registry.reporters[event.task];
		if (direct) ids.push(direct);
		if (event.name !== "codemode") return ids;
		// 嵌套结果随调用者退休。工具任务保留 owner；同一会话的任务、条目共用递增编号。
		reporterTasks ??= Object.keys(registry.reporters)
			.map(Number)
			.sort((a, b) => a - b);
		for (const task of reporterTasks) {
			if (task <= event.task) continue;
			if (task >= event.entry) break;
			signal.throwIfAborted();
			if (--nestedBudget < 0) {
				result.partial = true;
				break;
			}
			// registry.reporters 的键来自 api.taskId。
			const record = await tx.task(task as TaskId);
			if (record?.conversationId === id && record.kind === ToolTask.definition.name && record.owner === event.task)
				ids.push(registry.reporters[task]!);
		}
		return ids;
	}
	async function visit(id: ConversationId, trace: Trace, via?: Hop) {
		const parent = trace.inputs[0]!.entry;
		const key = trace.answer ?? trace.endTask ?? parent;
		if (seen.has(key)) {
			if (via) via.shared = true;
			return;
		}
		seen.add(key);
		result.partial ||= trace.partial;
		// 补交失败只留下提交的失败原因；会话累计账本无法拆回此轮的用量。
		if (trace.problem === "finalize_failed" || trace.problem === "finalize_interrupted") {
			result.partial = true;
			const calls = trace.problem === "finalize_failed" ? 2 : 1;
			result.unpriced += calls;
			if (via) {
				via.errors++;
				via.models += calls;
				via.finalize = true;
				via.finalizeProblem = trace.problem;
			}
		}
		if (via) {
			via.status ??= trace.status;
			if (trace.answer !== undefined) via.answer = trace.answer;
			if (trace.endedAt !== undefined) via.endedAt = trace.endedAt;
			if (trace.inputs[0]?.at !== undefined) via.at = trace.inputs[0].at;
		}
		for (const event of trace.events) {
			signal.throwIfAborted();
			if (--budget < 0) {
				result.partial = true;
				return;
			}
			if (counted.has(event.entry)) continue;
			counted.add(event.entry);
			if (event.kind === "model") {
				// 用量来自该次请求记录。空回答原请求的价格未持久化，不能推算为零。
				const msg = (await tx.entry(AssistantEntry, event.entry as EntryId))?.model?.[0];
				const cost = msg?.role === "assistant" ? msg.usage.cost.total : 0;
				const p = event.prior;
				const tokens =
					event.input +
					event.output +
					event.cacheRead +
					event.cacheWrite +
					(p ? p.input + p.output + p.cacheRead + p.cacheWrite : 0);
				result.tokens += tokens;
				result.cost += cost;
				if (!cost && tokens) result.unpriced++;
				if (event.finalize) result.unpriced++;
				if (via) {
					via.tokens += tokens;
					via.cost += cost;
					via.models += event.finalize ? 2 : 1;
					if (event.retry) via.retries++;
					if (event.problem) via.errors++;
					via.fallback ||= event.fallback || !!p?.fallback;
					via.finalize ||= event.finalize;
				}
				continue;
			}
			if (via) {
				via.tools++;
				if (event.failed) via.errors++;
			}
			for (const rid of await reporters(id, event)) {
				const reporter = await tx.task(rid);
				if (
					reporter?.kind !== "p2.subagent-reporter" ||
					!reporterInput(reporter.input) ||
					reporter.input.parent !== id
				) {
					result.partial = true;
					continue;
				}
				const { name, delegation, conversationId } = reporter.input;
				const job = registry?.delegations?.[delegation];
				if (job && (job.to !== name || job.parent !== id)) {
					result.partial = true;
					continue;
				}
				if (result.hops.length >= 16) {
					result.partial = true;
					return;
				}
				// Reporter 的持久化输入已通过结构校验，成员删除再同名创建时不得按姓名查找。
				const child = conversationId as ConversationId;
				const sub = await tx.submissionByRequest(child, `subagent:${rid}`);
				const hop = add("dispatch", parent, child, name);
				hop.delegation = delegation;
				if (job) {
					hop.status = job.status;
					hop.at = job.createdAt;
					if (job.endedAt !== undefined) hop.endedAt = job.endedAt;
				}
				if (sub?.type !== "input" || sub.entry === undefined) {
					if (sub?.status !== "queued") result.partial = true;
					continue;
				}
				await link(hop, sub.entry);
				// 继承来的轮次之后，原分支收到的报告不一定对当前分支可见。
				if (id === selected?.conversationId && id !== conversation) {
					result.partial = true;
					continue;
				}
				const direct = await tx.submissionByRequest(id, `subagent-report:${rid}`);
				if (direct && (direct.type !== "input" || direct.entry === undefined)) continue;
				const candidates =
					direct?.type === "input" && direct.entry !== undefined
						? [direct.entry]
						: (cache
								.get(id)
								?.records.filter(
									(r) =>
										(r.requestId?.startsWith("team-settle:") ||
											r.requestId?.startsWith("subagent-report:")) &&
										r.entry > sub.entry!,
								)
								.map((r) => r.entry) ?? []);
				for (const candidate of candidates.slice(0, 64)) {
					signal.throwIfAborted();
					if (reported.has(candidate)) continue;
					const item = await tx.entry(candidate);
					if (item?.conversationId !== id) continue;
					const report = agentMessage(item.kind, item.data);
					if (report?.from.conversationId !== child) continue;
					if (!direct) {
						if (report.intent === "failed") {
							if (!report.failedDelegations?.includes(delegation)) continue;
						} else if (report.intent !== "answered" || sub.answer === undefined || report.answer !== sub.answer)
							continue;
					}
					if (result.hops.length >= 16) {
						result.partial = true;
						return;
					}
					reported.add(candidate);
					await link(add("report", sub.entry, id, name), candidate);
					break;
				}
				if (
					candidates.length > 64 ||
					(!direct &&
						job?.status === "failed" &&
						!result.hops.some((h) => h.via === "report" && h.parent === sub.entry))
				)
					result.partial = true;
			}
		}
		if (via) return;
		for (const input of trace.inputs) {
			if (input.source !== "agent") continue;
			const item = await tx.entry(input.entry as EntryId);
			if (!item) continue;
			const source = agentMessage(item.kind, item.data);
			if (source?.intent !== "answered" || source.answer === undefined) continue;
			if (result.hops.length >= 16) {
				result.partial = true;
				return;
			}
			// 来源字段按 AgentMessageSchema 验证，link 再核对实际记录。
			await link(add("source", input.entry, source.from.conversationId, source.from.name), source.answer as EntryId);
		}
	}
	function add(via: Hop["via"], parent: number, conversation: number, name: string) {
		const hop: Hop = {
			via,
			parent,
			conversation,
			name,
			models: 0,
			tools: 0,
			errors: 0,
			retries: 0,
			tokens: 0,
			cost: 0,
			shared: false,
			finalize: false,
			fallback: false,
		};
		result.hops.push(hop);
		return hop;
	}
	async function link(hop: Hop, target: EntryId) {
		const item = await tx.entry(target);
		if (!item || item.conversationId !== hop.conversation || (hop.via === "source" && !AssistantEntry.is(item))) {
			result.partial = true;
			return;
		}
		hop.entry = target;
		const trace = await readTrace(tx, session, item.conversationId, target, signal, cache);
		if (trace) await visit(item.conversationId, trace, hop);
		else result.partial = true;
	}
	await visit(selected.conversationId, root);
	return result;
}

const reasons = new Set([
	"model_error",
	"no_model",
	"aborted",
	"reset",
	"faulted",
	"orphaned",
	"interrupted",
	"restart_limit",
	"nothing_to_answer",
	"turn_limit",
]);

function classify(detail: unknown): NonNullable<Trace["problem"]> {
	if (typeof detail !== "string") return "model_error";
	if (/^400\b.*content\[\]\.thinking`? in the thinking mode must be passed back to the API/i.test(detail))
		return "thinking_400";
	if (detail.startsWith("Text-only follow-up failed:")) return "finalize_failed";
	if (detail.startsWith("Text-only follow-up interrupted;")) return "finalize_interrupted";
	return "model_error";
}

function traceEvent(item: EntryRecord, attempts: Map<number, number>): Trace["events"][number] | undefined {
	const message = item.model?.[0];
	if (!message) return;
	const step = {
		entry: item.id,
		at: message.timestamp,
		...(item.byTaskId === undefined ? {} : { task: item.byTaskId }),
		...("durationMs" in message && message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
	};
	if (message.role === "toolResult" && ToolResultEntry.is(item)) {
		return { ...step, kind: "tool", name: message.toolName, failed: message.isError };
	}
	if (message.role !== "assistant" || !AssistantEntry.is(item)) return;
	const { provider, model, api, thinkingLevel, usage, stopReason, errorMessage, diagnostics } = message;
	const followUp = diagnostics?.find((item) => item.type === "text_only_finalize");
	const prior = followUp?.details;
	const retry = item.byTaskId === undefined ? 0 : (attempts.get(item.byTaskId) ?? 0);
	if (item.byTaskId !== undefined) attempts.set(item.byTaskId, retry + 1);
	const http = stopReason === "error" && errorMessage?.match(/^([45]\d\d)\b/)?.[1];
	return {
		...step,
		kind: "model",
		provider,
		model,
		api,
		stop: stopReason,
		retry,
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		fallback: diagnostics?.some((d) => d.type === "thinking_replay_fallback") ?? false,
		finalize: followUp !== undefined,
		...(isPrior(prior) ? { prior } : {}),
		...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }),
		...(stopReason === "error" ? { problem: classify(errorMessage) } : {}),
		...(http ? { http: Number(http) } : {}),
	};
}
