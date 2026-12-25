// 原会话保存目标消息的引用和范围。只有该分支能解析它，不能把待处理文本送给系统团队。
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	defineDocFamily,
	type EntryRecord,
	type Harness,
	InboxDoc,
	LiveDoc,
	type SubmissionId,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { awaitWithContext, type Context, INPUT_ENTRY, messageData, withCancel } from "@p2/app/v1";
import { MainDoc, SessionLockDoc, topLevelConversations } from "@p2/app/v1/worker";
import { RESULT_ENTRY, type ResultEvent, type ResultPermission, type ResultReceipt } from "./contract.ts";
import { textStats } from "./text-count.ts";

type Wait = {
	session: string;
	requestId: string;
	conversationId: ConversationId;
	branchId: number;
	continuationId: number;
	goalRevision: SubmissionId;
	state: "waiting" | "notify" | "resumed" | "closed";
	range?: { start: number; length: number };
};
const Waits = defineDocFamily<{ wait?: Wait; last?: ResultEvent["phase"] }, null>({
	kind: "p2.capability-wait",
	version: 1,
	family: true,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => true,
});
const Stops = defineDoc<{ through?: SubmissionId }>({
	kind: "p2.capability-stop",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

function ownerText(entry: EntryRecord | undefined) {
	if (entry?.kind !== INPUT_ENTRY) return;
	const message = messageData(entry.data);
	if (message?.author.kind === "owner" && message.author.id === "owner") return message.text;
}

export async function remember(
	api: ToolExecutionApi,
	session: string,
	requestId: string,
	text: string | undefined,
	ctx: Context,
) {
	const { conversationId, taskId } = api;
	return api.commit(async (tx) => {
		const doc = await tx.doc(Waits, requestId, null);
		if (doc.wait || doc.last) return doc.wait?.state === "waiting";
		const inputs = (await tx.doc(LiveDoc, conversationId)).run?.inputs;
		const goalRevision = inputs?.at(-1);
		if (!goalRevision) return false;
		const { conversation: branchId, switchedThrough } = await tx.doc(MainDoc);
		const input = await tx.submission(goalRevision);
		const original =
			input?.type === "input" && input.status === "placed" && input.conversationId === conversationId
				? ownerText(await tx.entry(input.entry))
				: undefined;
		const start = text && original ? original.indexOf(text) : -1;
		const through = (await tx.doc(Stops, conversationId)).through;
		const range =
			inputs?.length === 1 &&
			text &&
			start >= 0 &&
			branchId === conversationId &&
			(!switchedThrough || switchedThrough < goalRevision) &&
			(!through || through < goalRevision) &&
			!(await tx.doc(SessionLockDoc)).lock
				? { start, length: text.length }
				: undefined;
		doc.wait = {
			session,
			requestId,
			conversationId,
			branchId,
			continuationId: taskId,
			goalRevision,
			state: range ? "waiting" : "notify",
			...(range ? { range } : {}),
		};
		return !!range;
	}, ctx);
}

// 即使停止与申请回复交错，旧输入也不能重新登记成可恢复的目标。
export async function stopWaiting(durable: Harness, conversation: number, ctx: Context) {
	const id = (await topLevelConversations(durable, ctx)).find((branch) => branch === conversation);
	if (id === undefined) return;
	await durable.commit(async (tx) => {
		const [last] = (await tx.scanSubmissions({ conversationId: id, order: "descending" }, 1)).items;
		if (last) (await tx.doc(Stops, id)).through = last.id;
	}, ctx);
}

async function resume(tx: Tx, wait: Wait) {
	const { goalRevision, conversationId, range } = wait;
	if (!range || wait.state !== "waiting" || wait.branchId !== conversationId) return;
	const { switchedThrough } = await tx.doc(MainDoc);
	if (switchedThrough && goalRevision <= switchedThrough) return;
	const through = (await tx.doc(Stops, conversationId)).through;
	if (through && goalRevision <= through) return;
	const [latest] = (await tx.scanSubmissions({ conversationId, order: "descending" }, 1)).items;
	if (latest?.type !== "input" || latest.id !== goalRevision) return;
	if (latest.status === "placed") return "deferred";
	if (latest.status !== "done" || latest.answer !== (await tx.latestEntryId(conversationId))) return;
	const text = ownerText(await tx.entry(latest.entry));
	if (!text || range.start < 0 || range.length <= 0 || range.start + range.length > text.length) return;
	return textStats(text.slice(range.start, range.start + range.length));
}

// 登记先于向 Server 领取许可，注销晚于事务落账。仅取消 RPC 等待不能证明在途写入已停止。
export class ResultCommits {
	readonly #active = new Map<string, { requestId: string; cancel: () => void; done: Promise<void> }>();

	async deliver(
		target: Conversation,
		session: string,
		event: ResultEvent,
		check: (ctx: Context) => Promise<ResultPermission>,
		ctx: Context,
	): Promise<ResultReceipt["state"]> {
		const { eventId, requestId } = event;
		if (this.#active.has(eventId)) throw new Error("上一轮投递尚未结束");
		const { context, cancel } = withCancel(ctx);
		const done = Promise.withResolvers<void>();
		this.#active.set(eventId, { requestId, cancel, done: done.promise });
		try {
			const permission = await check(context);
			return await target.commit(async (tx) => {
				// 排队期间可能已经失信，不能仅依靠异步送达的取消通知。
				if (permission === "resume" && (await check(context)) !== "resume") return "retry";
				return receive(tx, target, session, event, permission, context);
			}, context);
		} finally {
			this.#active.delete(eventId);
			done.resolve();
		}
	}

	async drain({ requestId, eventId }: Pick<ResultEvent, "requestId" | "eventId">, ctx: Context) {
		const active = this.#active.get(eventId);
		if (!active) return;
		if (active.requestId !== requestId) throw new Error("投递身份不匹配");
		active.cancel();
		await awaitWithContext(active.done, ctx);
	}
}

export async function receive(
	tx: Tx,
	target: Conversation,
	session: string,
	event: ResultEvent,
	permission: ResultPermission,
	ctx: Context,
): Promise<ResultReceipt["state"]> {
	if (permission === "inactive" || permission === "retry") return permission;
	const { requestId, eventId, phase, conversation, continuationId } = event;
	ctx.abortSignal?.throwIfAborted();
	if (target.id !== conversation || (await tx.doc(MainDoc)).conversation !== conversation) return "inactive";
	if ((await tx.doc(SessionLockDoc)).lock) return "retry";
	const doc = await tx.doc(Waits, requestId, null);
	const wait = doc.wait;
	if (
		wait &&
		(wait.session !== session ||
			wait.requestId !== requestId ||
			wait.conversationId !== conversation ||
			wait.continuationId !== continuationId)
	)
		return "retry";
	// 权限收窄后可能再次复核、启用。旧回执不能覆盖最新阶段，也不能再次打开等待点。
	const key = `capability:${requestId}:${eventId}`;
	if (
		doc.last === "revoked" ||
		doc.last === "rejected" ||
		doc.last === "cancelled" ||
		(phase === "ready" && doc.last === "ready") ||
		(await tx.submissionByRequest(target.id, key))
	)
		return "received";
	const inbox = await tx.doc(InboxDoc, target.id);
	if (inbox.items.some((item) => item.mode === "write" && item.entry.head === "self")) return "deferred";
	if (permission === "resume" && !wait && (await tx.doc(LiveDoc, target.id)).run) return "deferred";
	const count = phase === "ready" && permission === "resume" && wait ? await resume(tx, wait) : undefined;
	if (count === "deferred") return "deferred";
	ctx.abortSignal?.throwIfAborted();
	// 即便是纯展示，Conversation.submit 也会启动全会话调度。不得越过排队的重置。
	const entry = await tx.appendEntry(target.id, {
		kind: RESULT_ENTRY,
		data: {
			requestId,
			phase,
			...(count === undefined ? {} : { count }),
			...(event.reason ? { reason: event.reason } : {}),
		},
	});
	await tx.createSubmission({
		type: "write",
		conversationId: target.id,
		requestId: key,
		status: "done",
		entry: entry.id,
	});
	doc.last = phase;
	if (wait) {
		wait.state = count === undefined ? "closed" : "resumed";
		delete wait.range;
	}
	return "received";
}
