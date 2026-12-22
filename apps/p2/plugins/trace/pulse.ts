import { InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Session, UsageDoc } from "@earendil-works/pi-durable";
import { type Context, signalOf } from "@p2/app/v1";
import { mainConversation } from "@p2/app/v1/worker";
import { Subagents } from "../subagents/contract.worker.ts";
import type { Pulse, Snapshot } from "./operations.ts";

/** 分批读快照，不在提交队列内等待下一次文档读取。 */
export async function teamSnapshot(durable: Session, ctx: Context): Promise<Snapshot> {
	const main = await mainConversation(durable, ctx);
	const registry = await durable.snapshot(Subagents, ROOT_CONVERSATION_ID, ctx);
	const ids = [
		main,
		...Object.values(registry?.agents ?? {})
			.filter((a) => !a.archived)
			.map((a) => a.conversationId),
	];
	const rows: Pulse[] = [];
	for (const id of ids.slice(0, 64)) {
		signalOf(ctx).throwIfAborted();
		const live = await durable.snapshot(LiveDoc, id, ctx);
		const usage = await durable.snapshot(UsageDoc, id, ctx);
		const inbox = await durable.snapshot(InboxDoc, id, ctx);
		const run = live?.run;
		const { last, first } = await durable.commit(async (tx) => {
			const last = await tx.latestEntryId(id);
			return {
				last: last === undefined ? undefined : await tx.entry(last),
				first: run?.first === undefined ? undefined : await tx.entry(run.first),
			};
		}, ctx);
		const message = last?.conversationId === id ? last.model?.[0] : undefined;
		const answer = message?.role === "assistant" ? message : undefined;
		const sums = [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})];
		const tokens = sums.reduce((sum, u) => sum + u.totalTokens, 0);
		const cost = sums.reduce((sum, u) => sum + u.cost.total, 0);
		const unpriced = sums.some((u) => u.totalTokens > 0 && u.cost.total === 0);
		const at = message?.timestamp;
		const since = first?.model?.[0]?.timestamp;
		const entry =
			run?.first ??
			(answer?.stopReason === "stop" || answer?.stopReason === "length" ? last?.id : live?.runFailure?.first);
		const diagnostics = answer?.diagnostics ?? [];
		rows.push({
			conversation: id,
			tokens,
			cost,
			unpriced,
			running: !!run,
			queued: inbox?.items.length ?? 0,
			tools: [...(live?.tools ?? []), ...(live?.nestedTools ?? [])]
				.filter((x) => x.status === "running")
				.map((x) => x.name)
				.slice(0, 16),
			compacting: !!live?.compactions?.length,
			fallback: diagnostics.some((d) => d.type === "thinking_replay_fallback"),
			finalize: diagnostics.some((d) => d.type === "text_only_finalize"),
			...(entry === undefined ? {} : { entry }),
			...(since === undefined ? {} : { since }),
			...(at === undefined ? {} : { at }),
			...(live?.generation?.retry ? { retry: live.generation.attempt } : {}),
			...(live?.runFailure
				? { failure: live.runFailure.reason }
				: live?.compactionFailure
					? { failure: "compaction" }
					: {}),
		});
	}
	return { rows, partial: ids.length > rows.length, at: Date.now() };
}
