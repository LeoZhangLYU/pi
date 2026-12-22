import { awaitWithContext, type Ctx, withAbortSignal } from "@p2/app/v1";
import { VerifyTextStats } from "./contract.ts";
import type { Control } from "./control.ts";

// 许可和确认回执已在同一事务中落库；重启后只补做无副作用的样例核验。
export async function activate(control: Control, ctx: Ctx, generation: (session: string) => number | undefined) {
	for (const job of control.verifications()) {
		if (ctx.abortSignal?.aborted) return;
		let count: number | undefined;
		if (control.canVerify(job)) {
			const deadline = withAbortSignal(AbortSignal.timeout(30000), ctx);
			try {
				const worker = await awaitWithContext(ctx.get(VerifyTextStats, { session: job.session }), deadline);
				const result = await worker.verify({ conversation: job.conversation }, deadline);
				if (generation(job.session) === result.generation) count = result.count;
			} catch {
				// 无回执不推断成功，保留已确认的意图供所有者核对。
			}
		}
		if (ctx.abortSignal?.aborted) return;
		control.verified(job, count);
	}
}
