import { hash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { forbidden, PluginError } from "@p2/app/v1";
import type { Confirmation, ControlView, Task } from "./contract.ts";
import { type Caller, type Control, decode } from "./control.ts";
import type { limitsFrom } from "./dispatch.ts";
import {
	type LocalBudgetIssue,
	type LocalPreview,
	type LocalReceipt,
	LocalReceiptSchema,
	type LocalView,
} from "./local-contract.ts";
import { eligible } from "./roster.ts";

export type ModelDestination =
	| { kind: "available"; name: string; endpoint: string; api: string }
	| { kind: "unavailable"; reason: LocalBudgetIssue["kind"] };

export type LocalPolicy = {
	epoch: string;
	limits: ReturnType<typeof limitsFrom>;
	active: () => boolean;
	permitted: (session: string, conversation: number) => boolean;
	destination: (model: string | null) => ModelDestination;
};
export type StartPermit = {
	requestId: string;
	session: string;
	epoch: string;
	scopeDigest: string;
	disclosureDigest: string;
	calls: number;
	tokens: number;
	usd: number;
	timeoutMs: number;
};
type Pending = { actor: string; teamRevision: number; preview: LocalPreview; permit: StartPermit };
const readReceipt = decode(LocalReceiptSchema);
const digest = (value: unknown) => hash("sha256", JSON.stringify(value));
const stale = () => new PluginError("conflict", "预算、分工或申请已变化，请重新核对");
const stoppedActions = new Set(["pause", "takeover", "cancel", "revoke_text_stats", "reject_text_stats"]);

export class LocalBudget {
	readonly #db: DatabaseSync;
	readonly #policy: LocalPolicy;
	readonly #pending = new WeakMap<AbortSignal, Map<string, Pending>>();
	readonly #control: Control;
	readonly #now: () => number;
	readonly #notify?: () => void;
	constructor(db: DatabaseSync, policy: LocalPolicy, control: Control, now: () => number, notify?: () => void) {
		this.#db = db;
		this.#policy = policy;
		this.#control = control;
		this.#now = now;
		this.#notify = notify;
		db.exec(`CREATE TABLE IF NOT EXISTS local_starts(
 operation TEXT PRIMARY KEY, preview TEXT UNIQUE NOT NULL, request TEXT NOT NULL REFERENCES system_tasks(id), permit TEXT NOT NULL, receipt TEXT NOT NULL
 ) STRICT; CREATE INDEX IF NOT EXISTS local_starts_request ON local_starts(request)`);
	}
	allow(action: string) {
		if (!this.#policy.active() && !stoppedActions.has(action)) throw forbidden("本机系统团队已停发");
	}
	#quote(
		task: Task,
	): { permit: StartPermit; budget: NonNullable<LocalView["budget"]> } | { issue: LocalBudgetIssue } | undefined {
		const work = task.work;
		if (!work) return;
		const destinations: string[] = [];
		const routes: string[] = [];
		for (const member of task.slots) {
			const destination = this.#policy.destination(member.model);
			if (destination.kind === "unavailable") return { issue: { kind: destination.reason, role: member.role } };
			const origin = new URL(destination.endpoint).origin;
			// 私有网关路径可能含敏感信息；端点变更由完整摘要绑定，不把路径发给客户端。
			destinations.push(
				`${member.role}: ${destination.name} (${origin} · ${destination.api} · ${digest(destination.endpoint).slice(0, 12)})`,
			);
			routes.push(
				digest([
					member.role,
					destination.name,
					destination.api,
					destination.endpoint,
					member.prompt,
					member.skills,
				]),
			);
		}
		const { calls, tokens, usd, timeoutMs } = this.#policy.limits;
		const permit: StartPermit = {
			requestId: task.id,
			session: work.projectId,
			epoch: this.#policy.epoch,
			scopeDigest: digest([work.tool, work.conversation, work.objective, work.constraints, task.note]),
			disclosureDigest: digest(routes),
			calls,
			tokens,
			usd,
			timeoutMs,
		};
		return { permit, budget: { calls, tokens, usd, timeoutMs, destinations } };
	}
	#approved(permit: StartPermit) {
		return (
			this.#db
				.prepare("SELECT permit FROM local_starts WHERE request=? ORDER BY rowid DESC LIMIT 1")
				.get(permit.requestId)?.permit === JSON.stringify(permit)
		);
	}
	permit(task: Task) {
		if (!this.#policy.active()) return;
		const team = this.#control.inspect("defaults").team;
		if (!eligible(task, team, (ref) => this.#policy.destination(ref).kind === "available")) return;
		const quote = this.#quote(task);
		if (quote && "permit" in quote && this.#approved(quote.permit)) return quote.permit;
	}
	inspect(view: ControlView): LocalView {
		const { task, team } = view;
		const active = this.#policy.active();
		const quote = task && this.#quote(task);
		const availableQuote = quote && "permit" in quote ? quote : undefined;
		const budgetIssue = quote && "issue" in quote ? quote.issue : undefined;
		const pending =
			task?.work && task.phase === "waiting" && (!availableQuote || !this.#approved(availableQuote.permit));
		const canStart = !!(
			active &&
			pending &&
			availableQuote &&
			task?.work &&
			task.control === "auto" &&
			!task.pending &&
			!task.active &&
			this.#policy.permitted(task.work.projectId, task.work.conversation) &&
			eligible(task, team, (ref) => this.#policy.destination(ref).kind === "available")
		);
		const starts = this.#db
			.prepare("SELECT receipt FROM local_starts WHERE request=? ORDER BY rowid DESC LIMIT 20")
			.all(view.target)
			.map((row) => readReceipt(row.receipt));
		const history = [...starts, ...view.history].sort((a, b) => b.at - a.at).slice(0, 20);
		return {
			...view,
			history,
			active,
			canStart,
			phase: pending ? "awaiting_budget" : task?.phase,
			...(availableQuote ? { budget: availableQuote.budget } : {}),
			...(pending && budgetIssue ? { budgetIssue } : {}),
		};
	}
	preview(caller: Caller, target: string, revision: number) {
		caller.connection.throwIfAborted();
		const view = this.inspect(this.#control.inspect(target));
		const task = view.task;
		const quote = task && this.#quote(task);
		if (!view.canStart || view.revision !== revision || !task?.work || !quote || "issue" in quote) throw stale();
		const work = task.work;
		const preview: LocalPreview = {
			previewId: randomUUID(),
			target,
			revision,
			expiresAt: this.#now() + 600000,
			action: "start",
			affected: [],
			impact: "仅允许发送以下开发需求、角色指令和复核样例；不授权使用工具。",
			budget: quote.budget,
			diff: [
				{ field: "objective", before: "", after: work.objective },
				{ field: "constraints", before: "", after: [...work.constraints, task.note].filter(Boolean).join("\n") },
				{ field: "session", before: "", after: work.projectId },
			],
		};
		const bucket = this.#pending.get(caller.connection) ?? new Map<string, Pending>();
		if (bucket.size >= 32) bucket.delete(bucket.keys().next().value!);
		bucket.set(preview.previewId, {
			actor: caller.actor,
			preview,
			teamRevision: view.team.revision,
			permit: quote.permit,
		});
		this.#pending.set(caller.connection, bucket);
		return preview;
	}
	discard(caller: Caller, id: string) {
		this.#pending.get(caller.connection)?.delete(id);
	}
	receipt(caller: Caller, operation: string, preview?: string): LocalReceipt | null {
		caller.connection.throwIfAborted();
		const row = this.#db.prepare("SELECT preview,receipt FROM local_starts WHERE operation=?").get(operation);
		if (!row) return null;
		const result = readReceipt(row.receipt);
		if (preview && (preview !== row.preview || result.actor !== caller.actor)) throw stale();
		return result.actor === caller.actor ? result : null;
	}
	confirm(caller: Caller, { previewId, operationId }: Confirmation): LocalReceipt | undefined {
		const prior = this.receipt(caller, operationId, previewId);
		if (prior) return prior;
		const entry = this.#pending.get(caller.connection)?.get(previewId);
		if (!entry) return;
		const { actor, preview, permit, teamRevision } = entry;
		const { target, revision } = preview;
		this.#db.exec("BEGIN IMMEDIATE");
		let receipt: LocalReceipt;
		try {
			const view = this.inspect(this.#control.inspect(target));
			const task = view.task;
			const quote = task && this.#quote(task);
			const currentPermit = quote && "permit" in quote ? quote.permit : null;
			if (
				!task ||
				!view.canStart ||
				actor !== caller.actor ||
				preview.expiresAt <= this.#now() ||
				view.revision !== revision ||
				teamRevision !== view.team.revision ||
				digest(permit) !== digest(currentPermit) ||
				this.#db.prepare("SELECT 1 FROM system_operations WHERE operation=?").get(operationId)
			)
				throw stale();
			receipt = {
				target,
				revision: revision + 1,
				actor,
				operationId,
				at: this.#now(),
				action: "start",
				fields: ["budget"],
				members: task.slots.map((m) => m.id),
			};
			this.#db
				.prepare("INSERT INTO local_starts VALUES(?,?,?,?,?)")
				.run(operationId, previewId, target, JSON.stringify(permit), JSON.stringify(receipt));
			this.#db
				.prepare("UPDATE system_tasks SET payload=? WHERE id=?")
				.run(JSON.stringify({ ...task, revision: receipt.revision }), target);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
		this.discard(caller, previewId);
		this.#notify?.();
		return receipt;
	}
}
