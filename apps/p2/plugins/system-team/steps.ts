import type { Context, JobMeter, RunKey, SystemJob } from "@p2/app/v1";
import { type LocalAdmission, type LocalProfile, localRunner } from "@p2/app/v1/server";
import type { Resources } from "../models/contract.ts";
import type { Control } from "./control.ts";
import type { StartPermit } from "./local-control.ts";

export function localSteps(
	control: Control,
	admission: LocalAdmission,
	profile: LocalProfile,
	resources: () => Resources,
) {
	const budget = control.budget!;
	function mayStart(permit: StartPermit, key: RunKey) {
		const { task } = control.inspect(key.requestId);
		if (
			!task?.work ||
			task.pending ||
			task.control !== "auto" ||
			task.active?.epoch !== key.generation ||
			task.epoch !== key.generation ||
			task.active.role !== key.step ||
			task.active.id !== key.memberId ||
			task.work.attempt !== key.attempt ||
			task.work.projectId !== permit.session ||
			permit.epoch !== key.epoch
		)
			return false;
		const latest = budget.permit(task);
		return latest !== undefined && JSON.stringify(permit) === JSON.stringify(latest);
	}
	return async (job: SystemJob, meter: JobMeter, ctx: Context) => {
		const { task } = control.inspect(job.taskId);
		const permit = task && budget.permit(task);
		if (!permit) throw new Error("未批准本次开发预算");
		const key: RunKey = {
			epoch: profile.epoch,
			requestId: job.taskId,
			step: job.role,
			generation: job.epoch,
			attempt: job.attempt,
			memberId: job.memberId,
		};
		const models = resources().models;
		const runLocalStats = localRunner({
			admission,
			profile,
			models,
			mayStart: (key) => resources().models === models && mayStart(permit, key),
		});
		return runLocalStats(key, job, meter, ctx);
	};
}
