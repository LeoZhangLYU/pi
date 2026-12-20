import {
	AssistantEntry,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type SubmissionRecord,
	ToolResultEntry,
	type Tx,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { agentMessage, defineFacet, forbidden, isOwner, peerMessage, signalOf } from "@p2/app/v1";
import { harnessOf, workerOf } from "@p2/app/v1/worker";
import { WECHAT_SESSION_ID } from "../wechat/contract.ts";
import { MessageTrace, PriorSchema, type Trace } from "./contract.ts";

const isPrior = compile(PriorSchema).check;

export default defineFacet((host) => {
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
): Promise<Trace | null> {
	const selected = await tx.entry(entry);
	if (!selected) return null;
	const { conversationId } = selected;
	const { records, limited } = await recentInputs(tx, selected, signal);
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
