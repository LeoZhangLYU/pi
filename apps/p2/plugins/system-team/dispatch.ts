import { type Context, type JobMeter, type JobOutcome, type Reason, type SystemJob, withAbortSignal } from "@p2/app/v1";
import { buildContext } from "./context.ts";
import type { Control } from "./control.ts";
import type { Task, Work } from "./control-contract.ts";

export function limitsFrom(env: NodeJS.ProcessEnv = process.env) {
	function limit(key: string, fallback: number, max: number) {
		const raw = env[`P2_SYSTEM_${key}`];
		if (raw === undefined) return fallback;
		const value = Number(raw);
		if (
			!/^\d+(?:\.\d+)?$/.test(raw) ||
			value <= 0 ||
			value > max ||
			(key !== "MAX_USD" && !Number.isSafeInteger(value))
		)
			throw new Error(`Invalid P2_SYSTEM_${key}`);
		return value;
	}
	return {
		jobs: limit("MAX_JOBS", 2, 2),
		calls: limit("MAX_CALLS", 16, 32),
		tokens: limit("MAX_TOKENS", 32000, 128000),
		usd: limit("MAX_USD", 1, 100),
		timeoutMs: limit("TIMEOUT_MS", 60000, 120000),
	};
}

type Options = {
	limits: ReturnType<typeof limitsFrom>;
	model: (memberModel: string | null) => string | undefined;
	permitted: (project: string, conversation: number) => boolean;
	run: (job: SystemJob, meter: JobMeter, ctx: Context) => Promise<{ outcome: JobOutcome; machine: string }>;
};
class BudgetExceeded extends Error {}

export class Dispatcher {
	readonly #control: Control;
	readonly #options: Options;
	readonly #active = new Map<string, SystemJob>();
	constructor(control: Control, options: Options) {
		this.#control = control;
		this.#options = options;
	}
	#blocked(work: Work, model?: string): Reason | undefined {
		if (!this.#options.permitted(work.projectId, work.conversation)) return "source";
		if (!model) return "unavailable";
		const { calls, tokens, usd } = this.#options.limits;
		if (work.calls >= calls || work.tokens >= tokens || work.usd >= usd || work.history.length >= 128)
			return "budget";
	}
	revalidate() {
		for (const [id, job] of this.#active) {
			if (!this.#options.permitted(job.projectId, job.conversation)) this.#control.revoke(id, "source");
			else {
				const task = this.#control.inspect(id).task!;
				if (this.#model(task) !== job.model || (this.#control.budget && !this.#control.budget.permit(task)))
					this.#control.revoke(id, "unavailable");
			}
		}
	}
	#model(task: Task) {
		return this.#options.model(task.slots.find((m) => m.role === task.work!.next)!.model);
	}
	async pump(ctx: Context) {
		const drain = async () => {
			while (!ctx.abortSignal?.aborted && this.#active.size < this.#options.limits.jobs) {
				const task = this.#control.queued()[0];
				if (!task) return;
				await this.dispatch(task.id, task.revision, ctx);
			}
		};
		await Promise.all(Array.from({ length: this.#options.limits.jobs }, drain));
	}
	async dispatch(id: string, revision: number, ctx: Context) {
		const { limits, run, permitted } = this.#options;
		if (ctx.abortSignal?.aborted || this.#active.has(id) || this.#active.size >= limits.jobs) return;
		const task = this.#control.inspect(id).task;
		if (
			!task?.work ||
			task.revision !== revision ||
			task.phase !== "waiting" ||
			task.control !== "auto" ||
			task.active ||
			task.pending
		)
			return;
		const w = task.work;
		const model = this.#model(task);
		const reason = this.#blocked(w, model);
		if (reason || !model) return this.#control.pauseQueued(task, reason ?? "unavailable");
		let job: SystemJob;
		try {
			job = buildContext({ ...task, epoch: task.epoch + 1 }, model);
		} catch (error) {
			return this.#control.pauseQueued(task, error instanceof RangeError ? "context" : "permissions");
		}
		let lease: ReturnType<Control["begin"]>;
		try {
			lease = this.#control.begin(id, revision, w.next, "work", model);
		} catch {
			return this.#control.pauseQueued(task, "permissions");
		}
		this.#active.set(id, job);
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), limits.timeoutMs);
		const context = withAbortSignal(AbortSignal.any([lease.signal, timeout.signal]), ctx);
		const check = () => {
			context.abortSignal?.throwIfAborted();
			if (!permitted(w.projectId, w.conversation) || this.#model(task) !== model) throw new Error("执行条件已变化");
		};
		let reserved = false,
			recorded = false;
		function exceeds(tokens: number, usd: number) {
			if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(usd) || usd < 0)
				throw new BudgetExceeded();
			return w.tokens + tokens > limits.tokens || w.usd + usd > limits.usd;
		}
		const meter: JobMeter = {
			reserve: (tokens, usd) => {
				check();
				if (reserved || exceeds(tokens, usd)) throw new BudgetExceeded();
				this.#control.recordUsage(lease, tokens, usd, true);
				reserved = true;
			},
			record: (tokens, usd) => {
				if (!reserved || recorded) throw new BudgetExceeded();
				const over = exceeds(tokens, usd);
				this.#control.recordUsage(lease, tokens, usd, false);
				recorded = true;
				if (over) throw new BudgetExceeded();
			},
		};
		let result: { outcome: JobOutcome; machine: string } | undefined;
		let failure: Reason | undefined;
		try {
			const answer = await run(job, meter, context);
			check();
			if (!recorded) throw new Error("未结算");
			result = answer;
		} catch (error) {
			failure = timeout.signal.aborted
				? "timeout"
				: context.abortSignal?.aborted
					? "interrupted"
					: error instanceof BudgetExceeded
						? "budget"
						: error instanceof RangeError
							? "context"
							: !permitted(w.projectId, w.conversation)
								? "source"
								: "unavailable";
		} finally {
			clearTimeout(timer);
			this.#active.delete(id);
		}
		this.#control.finish(lease, "", { job, ...result, reason: failure });
	}
}
