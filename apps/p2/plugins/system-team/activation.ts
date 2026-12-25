import { type Ctx, withAbortSignal } from "@p2/app/v1";
import { VerifyTextStats } from "./contract.ts";
import type { Control } from "./control.ts";
import type { BackgroundOpen } from "./delivery.ts";

// 许可和确认回执已在同一事务中落库；重启后只补做无副作用的样例核验。
export async function activate(
	control: Control,
	generation: (session: string) => number | undefined,
	background: BackgroundOpen,
	ctx: Ctx,
) {
	for (const job of control.verifications()) {
		if (ctx.abortSignal?.aborted) return;
		let count: number | undefined;
		if (control.canVerify(job)) {
			const deadline = withAbortSignal(AbortSignal.timeout(30000), ctx);
			try {
				const result = await background(
					job.session,
					async (call) => {
						const worker = await call.get(VerifyTextStats, { session: job.session });
						return worker.verify({ conversation: job.conversation }, call);
					},
					deadline,
				);
				if (generation(job.session) === result.generation) count = result.count;
			} catch {
				// 无回执不推断成功，保留已确认的意图供所有者核对。
			}
		}
		if (ctx.abortSignal?.aborted) return;
		control.verified(job, count);
	}
}
