// 控制权、成员版本与执行资格都由 Server 持有，业务 Worker 没有接收执行结果的写接口。
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { forbidden, type JobOutcome, jobTools, PluginError, type Reason, type SystemJob } from "@p2/app/v1";

import { binding, type TextStatsApproval, TextStatsApprovals } from "./approval.ts";
import { pause, transition } from "./context.ts";
import {
	type Confirmation,
	type ControlView,
	capabilityActions,
	type Preview,
	type Proposal,
	type Receipt,
	ReceiptSchema,
	type ResultEvent,
	type ResultPermission,
	type Role,
	roles,
	type Summary,
	type Task,
	TaskSchema,
	type Team,
	TeamSchema,
} from "./contract.ts";
import { type Drain, ResultQueue } from "./delivery.ts";
import { LocalBudget, type LocalPolicy } from "./local-control.ts";
import { assigned, changeTask, changeTeam, eligible, initialTeam, interrupt, revoked } from "./roster.ts";
import { ACTIVATION_COUNT } from "./text-count.ts";

export type Policy = {
	local?: LocalPolicy;
	model: (name: string) => boolean;
	now?: () => number;
	changed?: () => void;
	hasContexts?: (projectId: string, id: string) => boolean | undefined;
	clear?: (projectId: string, id: string) => void;
	canGrant?: (task: Task) => boolean;
	canUse?: (session: string, conversation: number) => boolean;
};
export type Caller = { actor: string; connection: AbortSignal };
type Plan = {
	preview: Preview;
	teamRevision: number;
	team?: Team;
	task?: Task;
	affected: Task[];
	selectedModel?: string | null;
};
type Lease = { id: string; epoch: number; member: string; signal: AbortSignal };

export function decode<T>(schema: Schema<T>) {
	const check = compile(schema);
	return (raw: unknown): T => {
		if (typeof raw !== "string") throw new Error("Missing control record");
		const value: unknown = JSON.parse(raw);
		if (!check.check(value)) throw new Error("Invalid control record");
		return value;
	};
}
const readTask = decode(TaskSchema),
	readTeam = decode(TeamSchema),
	readReceipt = decode(ReceiptSchema);
const conflict = () => new PluginError("conflict", "状态已变化，请刷新后重新预览");

function diff(before: Team | Task, after: Team | Task): Preview["diff"] {
	const fields = (state: Team | Task) => {
		const map = new Map<string, string>();
		for (const m of "members" in state ? state.members : state.slots) {
			const prefix = "members" in state ? m.id : m.role;
			for (const key of [
				"name",
				"id",
				"role",
				"enabled",
				"model",
				"reportsTo",
				"prompt",
				"skills",
				"tools",
			] as const) {
				const value = key === "skills" || key === "tools" ? m[key].join(", ") : String(m[key] ?? "");
				map.set(`${prefix}.${key}`, value);
			}
		}
		if ("members" in state) {
			for (const role of roles) map.set(`default.${role}`, state.assignments[role]);
		} else {
			for (const key of ["phase", "control", "pending", "note"] as const) map.set(key, state[key] ?? "");
		}
		return map;
	};
	const a = fields(before),
		b = fields(after);
	return [...new Set([...a.keys(), ...b.keys()])]
		.filter((key) => a.get(key) !== b.get(key))
		.map((field) => ({ field, before: a.get(field) ?? "", after: b.get(field) ?? "" }));
}

export class Control {
	readonly #db: DatabaseSync;
	readonly #policy: Policy;
	readonly #now: () => number;
	readonly #model: Policy["model"];
	readonly #previews = new WeakMap<AbortSignal, Map<string, Plan & { actor: string }>>();
	readonly #running = new Map<string, AbortController>();
	readonly #approvals: TextStatsApprovals;
	readonly results: ResultQueue;
	readonly budget?: LocalBudget;
	constructor(db: DatabaseSync, policy: Policy) {
		this.results = new ResultQueue(db, policy.changed);
		this.#db = db;
		this.#policy = policy;
		this.#now = policy.now ?? Date.now;
		this.#model = policy.model;
		this.#approvals = new TextStatsApprovals(db, policy.local?.epoch);
		db.exec(`CREATE TABLE IF NOT EXISTS system_teams(revision INTEGER PRIMARY KEY,payload TEXT NOT NULL) STRICT;
		CREATE TABLE IF NOT EXISTS system_tasks(id TEXT PRIMARY KEY REFERENCES requests(id),payload TEXT NOT NULL) STRICT;
		CREATE TABLE IF NOT EXISTS system_operations(operation TEXT PRIMARY KEY,preview TEXT UNIQUE NOT NULL,target TEXT NOT NULL,receipt TEXT NOT NULL) STRICT;
		CREATE INDEX IF NOT EXISTS system_history ON system_operations(target);
		CREATE TABLE IF NOT EXISTS system_clears(
			operation TEXT PRIMARY KEY REFERENCES system_operations(operation),
			through INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','incomplete'))
		) STRICT;
		CREATE VIEW IF NOT EXISTS system_receipts AS SELECT o.rowid AS seq, o.* FROM system_operations AS o
			WHERE NOT EXISTS (SELECT 1 FROM system_clears AS c WHERE c.operation=o.operation);
		CREATE TABLE IF NOT EXISTS system_impacts(
			task TEXT NOT NULL REFERENCES system_tasks(id),
			operation TEXT NOT NULL REFERENCES system_operations(operation),
			PRIMARY KEY(task,operation)
		) STRICT;`);
		db.prepare("INSERT OR IGNORE INTO system_teams VALUES(1,?)").run(JSON.stringify(initialTeam()));
		for (const row of db
			.prepare("SELECT payload FROM system_tasks WHERE json_type(payload,'$.active')='object'")
			.all()) {
			const task = readTask(row.payload);
			const { active, pending: _, ...rest } = interrupt(task);
			if (rest.work) {
				const last = rest.work.history.at(-1);
				if (last?.state === "running") {
					last.state = "interrupted";
					last.reason = "interrupted";
				}
				if (!task.pending) rest.work.reason = "interrupted";
			}
			// 重启不能证明外部操作失败，只有执行侧核对完成后才可交还。
			this.#saveProgress({
				...rest,
				phase: task.phase === "cancelled" ? "cancelled" : "paused",
				...(active?.kind === "external" ? { active, pending: "reconcile" } : {}),
			});
		}
		this.#reconcileClears();
		if (policy.local) this.budget = new LocalBudget(db, policy.local, this, this.#now, policy.changed);
	}
	// 清理意图占用原操作号，但只有目录确认消失才公布回执。恢复路径绝不删除文件。
	#reconcileClears(target?: string) {
		const pending = this.#db
			.prepare(`SELECT through,receipt FROM system_clears JOIN system_operations USING(operation)
			WHERE state='pending' AND (? IS NULL OR target=?)`)
			.all(target ?? null, target ?? null);
		let resolved = true;
		for (const row of pending) {
			const receipt = readReceipt(row.receipt);
			const task = this.#task(receipt.target);
			const work = task.work!;
			const present = this.#policy.hasContexts?.(work.projectId, task.id);
			if (present === undefined) {
				resolved = false;
				continue;
			}
			if (present || work.attempt !== row.through || task.active) {
				this.#db.prepare("UPDATE system_clears SET state='incomplete' WHERE operation=?").run(receipt.operationId);
				continue;
			}
			this.#db.exec("BEGIN IMMEDIATE");
			try {
				const revision = task.revision + 1;
				this.#save({ ...task, revision, work: { ...work, clearedThrough: work.attempt } });
				if (receipt.revision !== revision)
					this.#db
						.prepare("UPDATE system_operations SET receipt=? WHERE operation=?")
						.run(JSON.stringify({ ...receipt, revision }), receipt.operationId);
				this.#db.prepare("DELETE FROM system_clears WHERE operation=?").run(receipt.operationId);
				this.#db.exec("COMMIT");
			} catch (error) {
				this.#db.exec("ROLLBACK");
				throw error;
			}
			if (target) this.#policy.changed?.();
		}
		return resolved;
	}
	close() {
		for (const controller of this.#running.values()) controller.abort();
		this.#running.clear();
	}
	#team() {
		return readTeam(
			this.#db.prepare("SELECT payload FROM system_teams ORDER BY revision DESC LIMIT 1").get()?.payload,
		);
	}
	#task(id: string) {
		const row = this.#db.prepare("SELECT payload FROM system_tasks WHERE id=?").get(id);
		if (!row) throw new PluginError("not_found", "未找到该任务");
		return readTask(row.payload);
	}
	#save(task: Task) {
		this.#db
			.prepare("INSERT INTO system_tasks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload")
			.run(task.id, JSON.stringify(task));
	}
	#saveProgress(task: Task) {
		if (task.phase !== "paused" || task.control !== "auto" || task.active || task.pending || !task.work?.reason)
			return this.#save(task);
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#save(task);
			this.results.enqueue(task);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}
	register(id: string, work?: Task["work"]) {
		const team = this.#team(),
			slots = assigned(team);
		const task: Task = {
			id,
			revision: 1,
			epoch: 1,
			teamRevision: team.revision,
			slots,
			work,
			phase: eligible({ slots, work }, team, this.#model) ? "waiting" : "paused",
			control: "auto",
			checkpoint: "",
			note: "",
		};
		if (work && task.phase === "paused") {
			work.reason = slots.some((m) => m.model && !this.#model(m.model)) ? "unavailable" : "permissions";
			this.results.enqueue(task);
		}
		this.#save(task);
	}
	status(base: Summary): Summary {
		const row = this.#db.prepare("SELECT payload FROM system_tasks WHERE id=?").get(base.id);
		if (!row) return base;
		const task = readTask(row.payload);
		const work = task.work;
		const available = task.phase === "ready" && work && this.allowed(work.projectId, work.conversation);
		const state =
			task.phase === "cancelled"
				? "已取消"
				: task.pending === "reconcile"
					? "等待核对外部结果"
					: task.pending
						? "等待停止确认"
						: task.control === "manual"
							? "所有者已接管"
							: (
									{
										waiting: this.budget && work && !this.budget.permit(task) ? "待确认开发预算" : "等待派工",
										working: "系统成员执行中",
										reviewing: "独立复核中",
										awaiting_owner: "等待所有者确认",
										applying: "正在启用",
										verifying: "验证能力中",
										awaiting_activation: "等待固定样例验证",
										ready: available ? "已启用" : "许可暂停使用",
										revoked: "已撤销",
										rejected: "已拒绝",
										paused: "已暂停",
										cancelled: "已取消",
									} satisfies Record<Task["phase"], string>
								)[task.phase];
		const completed: Record<Role, boolean> = {
			manager: !!work?.plan,
			operator: work?.next === "developer" || work?.next === "reviewer",
			developer: !!work?.current,
			reviewer: !!work?.review,
		};
		const steps = task.slots.map((m) => {
			return {
				member: m.name,
				role: m.role,
				phase: !m.enabled
					? "已停用"
					: task.active?.id === m.id && !task.pending
						? "执行中"
						: completed[m.role]
							? "已完成"
							: state,
				approach: task.active?.id === m.id ? "隔离执行器" : task.work ? "独立角色上下文" : "预定分工",
				evidence: task.work
					? `阶段 ${task.work.next}；${task.work.calls} 次模型调用；${task.work.tokens} tokens`
					: `任务版本 ${task.revision}`,
			};
		});
		return {
			...base,
			...(available ? { phase: "available" as const, route: "direct" as const } : {}),
			revision: task.revision,
			summary: `${state}。${steps.map((s) => `${s.role}: ${s.member}（${s.phase}）`).join("；")}`,
			nextAction: this.results.outstanding(task.id)
				? "结果待原分支接收，未确认业务恢复。"
				: task.phase === "awaiting_owner"
					? "查看独立复核证据并决定是否授权文本统计。"
					: task.phase === "verifying"
						? "正在原会话自动验证固定样例；尚未开放一般调用。"
						: task.phase === "ready"
							? "请在原会话查看许可或由所有者撤销。"
							: "在申请详情查看或调整分工。",
			steps,
		};
	}
	allowed(session: string, conversation: number) {
		if (!this.#policy.canUse?.(session, conversation)) return false;
		const record = this.#approvals.active(session);
		return (
			!!record &&
			record.status === "ready" &&
			!this.results.draining(record.task) &&
			this.#approvals.matches(record, this.#task(record.task), this.#now())
		);
	}
	delivery(session: string, event: ResultEvent, generation?: number): ResultPermission {
		const grant = event.phase === "ready" ? this.#approvals.active(session) : undefined;
		const access = this.results.access(session, event, grant?.operation);
		if (access === "retry") return access;
		const task = this.#task(event.requestId);
		if (
			!task.work ||
			task.work.projectId !== session ||
			task.work.conversation !== event.conversation ||
			task.phase !== event.phase ||
			task.active ||
			task.pending
		)
			return "retry";
		if (
			event.phase === "ready" &&
			(grant?.task !== task.id ||
				!this.#policy.canUse?.(session, event.conversation) ||
				!this.#approvals.matches(grant, task, this.#now()))
		)
			return "retry";
		if (access === "resume" && generation !== undefined) return this.results.issue({ session, event, generation });
		return access;
	}
	verifications() {
		return this.#approvals.list("verifying");
	}
	#verification(job: TextStatsApproval) {
		const record = this.#approvals.active(job.session);
		if (record?.status !== "verifying" || record.operation !== job.operation || record.task !== job.task) return;
		const task = this.#task(record.task);
		const now = this.#now();
		let reason: Reason | undefined;
		if (now >= record.expiresAt) reason = "timeout";
		else if (!this.#approvals.matches(record, task, now)) reason = "invalid";
		else if (!this.#policy.canGrant?.(task)) reason = "source";
		return { task, record, reason };
	}
	canVerify(job: TextStatsApproval) {
		const current = this.#verification(job);
		return !!current && !current.reason;
	}
	verified(job: TextStatsApproval, count: number | undefined) {
		const current = this.#verification(job);
		if (!current) return false;
		const { task, record, reason } = current;
		if (reason || count !== ACTIVATION_COUNT) {
			this.#settle(record, pause(task, reason ?? (count === undefined ? "unavailable" : "invalid")), "failed");
			return false;
		}
		this.#settle(record, { ...task, phase: "ready" }, "ready");
		return true;
	}
	#settle(record: TextStatsApproval, task: Task, status: "ready" | "revoked" | "failed") {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#approvals.finish(record, status);
			this.#save({ ...task, revision: task.revision + 1 });
			this.results.enqueue(task, status === "ready" ? record.operation : undefined);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
		this.#policy.changed?.();
	}
	removeMissingSessions(sessions: ReadonlySet<string>) {
		for (const record of this.#approvals.list()) {
			const task = this.#task(record.task);
			if (sessions.has(record.session)) {
				if (this.#approvals.matches(record, task, this.#now())) continue;
				if (record.status === "verifying") {
					this.verified(record, undefined);
					continue;
				}
			}
			this.#settle(record, { ...task, phase: "revoked" }, "revoked");
		}
		this.results.removeMissing(sessions);
		const missing = this.#db
			.prepare(`SELECT r.session,t.payload FROM requests r JOIN system_tasks t ON t.id=r.id
			WHERE json_type(t.payload,'$.work')='object' AND json_extract(t.payload,'$.phase') NOT IN ('revoked','rejected','cancelled')`)
			.all();
		for (const row of missing) {
			if (typeof row.session !== "string" || sessions.has(row.session)) continue;
			const task = readTask(row.payload);
			const stopped = interrupt(task);
			this.#save({
				...stopped,
				phase: "cancelled",
				work: { ...task.work!, reason: "source", current: undefined, review: undefined },
			});
			this.#running.get(task.id)?.abort();
			this.#policy.changed?.();
		}
	}
	#revoke(task: Task) {
		this.results.retire(task.id);
		const record = task.work && this.#approvals.active(task.work.projectId);
		if (record?.task === task.id) this.#approvals.finish(record, "revoked");
	}
	inspect(target: string): ControlView {
		const team = this.#team(),
			task = target === "defaults" ? undefined : this.#task(target);
		const history = this.#db
			.prepare(`SELECT receipt FROM system_receipts
				WHERE target=? OR operation IN (SELECT operation FROM system_impacts WHERE task=?)
				ORDER BY seq DESC LIMIT 20`)
			.all(target, target)
			.map((row) => readReceipt(row.receipt));
		return { target, revision: task?.revision ?? team.revision, team, ...(task ? { task } : {}), history };
	}
	#affected(team: Team) {
		return this.#db
			.prepare("SELECT payload FROM system_tasks WHERE json_extract(payload,'$.phase')!='cancelled' ORDER BY id")
			.all()
			.flatMap((row) => {
				const changed = revoked(readTask(row.payload), team);
				return changed ? [changed] : [];
			});
	}
	#checkPending(target: string, action: Receipt["action"]) {
		if ((action === "return" || action === "clear") && !this.#reconcileClears(target))
			throw new PluginError("conflict", "上次清理结果未知，暂时不能交还或再次清理");
	}
	preview(caller: Caller, { target, expectedRevision, change }: Proposal): Preview {
		caller.connection.throwIfAborted();
		this.budget?.allow(change.action);
		this.#checkPending(target, change.action);
		const current = this.inspect(target);
		if (current.revision !== expectedRevision) throw conflict();
		if (change.action === "grant_text_stats" && (!current.task || !this.#policy.canGrant?.(current.task)))
			throw forbidden("当前会话或隔离环境不允许授权");
		const task = current.task ? changeTask(current.task, current.team, change, this.#model) : undefined;
		const team = current.task ? undefined : changeTeam(current.team, change, this.#model);
		const affected = team ? this.#affected(team) : [];
		const preview: Preview = {
			previewId: randomUUID(),
			target,
			revision: expectedRevision,
			action: change.action,
			diff: diff(current.task ?? current.team, task ?? team!),
			affected: affected.map((t) => t.id),
			impact:
				change.action === "clear"
					? "删除已停止执行的私有上下文，保留产物和审计。"
					: team
						? affected.length
							? "更新今后默认；列出的任务将暂停并撤销旧资格。"
							: "只影响新任务，已有任务保持不变。"
						: task?.pending === "reconcile"
							? "等待核对外部结果；不会重试或回滚。"
							: task?.pending
								? "撤销执行资格，等待原执行停止。"
								: change.action === "return"
									? "仅此任务恢复自动控制，不批准安装。"
									: "仅影响此任务；保留检查点，不安装或回滚。",
			expiresAt: this.#now() + 600_000,
		};
		if (
			change.action === "grant_text_stats" ||
			change.action === "revoke_text_stats" ||
			change.action === "reject_text_stats"
		) {
			const w = current.task!.work!;
			const existing = this.#approvals.active(w.projectId);
			if (change.action === "grant_text_stats" && existing) throw conflict();
			if (change.action === "revoke_text_stats" && existing?.task !== target) throw conflict();
			preview.impact =
				change.action === "grant_text_stats"
					? "只向原会话主对话和顶层分支授权，自动验证后生效；原分支中等待的文本统计可自动执行一次。正式调用的输入和结果可能进入会话历史并发送给业务模型。无外部依赖，不安装插件。"
					: change.action === "revoke_text_stats"
						? "停止本会话的文本统计调用，不影响其他会话。"
						: "拒绝本次申请，不改变已有许可。";
			const details = binding(current.task!, this.#policy.local?.epoch);
			if (details)
				for (const [field, value] of Object.entries({
					session: details.session,
					conversation: details.conversation,
					version: details.version,
					capability: details.dependencies.join(", "),
					access: details.permissions.join(", "),
					artifact: details.artifactDigest,
					reviewer: details.reviewer,
					reviewAttempt: details.reviewAttempt,
					binding: details.digest,
				}))
					preview.diff.push({ field, before: "", after: String(value) });
		}
		const bucket = this.#previews.get(caller.connection) ?? new Map<string, Plan & { actor: string }>();
		for (const [key, p] of bucket) if (p.preview.expiresAt <= this.#now()) bucket.delete(key);
		// 返回前页面可能已关闭，丢失的预览不能阻塞同一连接上的后续操作。
		if (bucket.size >= 32) bucket.delete(bucket.keys().next().value!);
		const replacement = team && assigned(team).find((m) => m.enabled && current.team.assignments[m.role] !== m.id);
		// 无合格替补时保留职责占位，不能为了校验占位模型而阻止撤权。
		const selectedModel =
			change.action === "assign" || change.action === "reassign"
				? current.team.members.find((m) => m.id === change.id)?.model
				: replacement?.model && this.#model(replacement.model)
					? replacement.model
					: undefined;
		bucket.set(preview.previewId, {
			preview,
			task,
			team,
			affected,
			actor: caller.actor,
			teamRevision: current.team.revision,
			selectedModel,
		});
		this.#previews.set(caller.connection, bucket);
		return preview;
	}
	discard(caller: Caller, id: string) {
		this.#previews.get(caller.connection)?.delete(id);
	}
	receipt(caller: Caller, operationId: string): Receipt | null {
		caller.connection.throwIfAborted();
		const record = this.#db.prepare("SELECT receipt FROM system_operations WHERE operation=?").get(operationId);
		if (!record) return null;
		const receipt = readReceipt(record.receipt);
		if (receipt.actor !== caller.actor) return null;
		if (receipt.action !== "clear") return receipt;
		this.#reconcileClears(receipt.target);
		const confirmed = this.#db.prepare("SELECT receipt FROM system_receipts WHERE operation=?").get(operationId);
		return confirmed ? readReceipt(confirmed.receipt) : null;
	}
	confirm(caller: Caller, input: Confirmation): Receipt;
	confirm(caller: Caller, input: Confirmation, stop: Drain): Receipt | Promise<Receipt>;
	confirm(caller: Caller, input: Confirmation, stop?: Drain): Receipt | Promise<Receipt> {
		const { previewId, operationId, receiptVersion = 3 } = input;
		caller.connection.throwIfAborted();
		// 一个连接可以同时持有多个版本的引用；结果适配发生在写入之后。
		function requireSupport(action: Receipt["action"]) {
			const minimum = capabilityActions.some((name) => name === action) ? 3 : action === "clear" ? 2 : 1;
			if (receiptVersion < minimum) throw forbidden("Unsupported action");
		}
		const prior = this.#db
			.prepare("SELECT preview,receipt FROM system_operations WHERE operation=?")
			.get(operationId);
		if (prior) {
			const receipt = readReceipt(prior.receipt);
			if (prior.preview !== previewId || receipt.actor !== caller.actor) throw conflict();
			requireSupport(receipt.action);
			if (receipt.action !== "clear") return receipt;
			const confirmed = this.receipt(caller, operationId);
			if (!confirmed) throw conflict();
			return confirmed;
		}
		if (this.budget?.receipt(caller, operationId, previewId)) throw conflict();
		const plan = this.#previews.get(caller.connection)?.get(previewId);
		if (!plan || plan.actor !== caller.actor || plan.preview.expiresAt <= this.#now())
			throw forbidden("预览已失效，请重新预览");
		const { team, task, preview, affected } = plan;
		const { target, action } = preview;
		requireSupport(action);
		this.budget?.allow(action);
		this.#checkPending(target, action);
		const validate = () => {
			const current = this.inspect(target);
			if (
				current.revision !== preview.revision ||
				current.team.revision !== plan.teamRevision ||
				(plan.selectedModel && !this.#model(plan.selectedModel)) ||
				(team && JSON.stringify(this.#affected(team)) !== JSON.stringify(affected))
			)
				throw conflict();
			return current;
		};
		const ids = action === "revoke_text_stats" ? [target] : preview.affected;
		if (ids.some((id) => this.results.inFlight(id))) {
			if (!stop) throw conflict();
			validate();
			// 先阻止新领取并等旧事务结束，再按原连接、版本和操作号重新确认；不跨 RPC 持有数据库事务。
			return this.results.drain(ids, stop, () => this.confirm(caller, input));
		}
		const members = new Set<string>();
		for (const d of preview.diff) {
			if (d.field.endsWith(".id") || d.field.startsWith("default.")) {
				if (d.before) members.add(d.before);
				if (d.after) members.add(d.after);
			} else if (team) members.add(d.field.split(".")[0]);
		}
		const receipt: Receipt = {
			operationId,
			fields: preview.diff.map((d) => d.field),
			members: [...members],
			target,
			action,
			actor: caller.actor,
			revision: preview.revision + 1,
			at: this.#now(),
		};
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const current = validate();
			if (action === "grant_text_stats") {
				if (
					!task ||
					!current.task ||
					!this.#policy.canGrant?.(current.task) ||
					this.#approvals.active(current.task.work!.projectId) ||
					JSON.stringify(changeTask(current.task, current.team, { action }, this.#model)) !== JSON.stringify(task)
				)
					throw conflict();
				this.#approvals.grant(current.task, caller.actor, operationId, receipt.at, preview.expiresAt);
			}
			if (team) {
				for (const m of team.members)
					if (
						m.model &&
						current.team.members.find((old) => old.id === m.id)?.model !== m.model &&
						!this.#model(m.model)
					)
						throw conflict();
				this.#db.prepare("INSERT INTO system_teams VALUES(?,?)").run(team.revision, JSON.stringify(team));
				for (const changed of affected) {
					this.#revoke(changed);
					const blocked = changed.work ? pause(changed, "permissions") : changed;
					this.#save(blocked);
					this.results.enqueue(blocked);
				}
			}
			if (task && action !== "clear") {
				if (
					action !== "grant_text_stats" &&
					current.task &&
					(current.task.phase === "ready" || current.task.phase === "verifying")
				)
					this.#revoke(current.task);
				if (action === "return" && !eligible(task, current.team, this.#model)) throw conflict();
				this.#save(task);
				// 主动暂停和改派不是新的自动阻塞，不能重发检查点里的旧原因。
				if (task.phase === "paused") this.results.retire(task.id);
				else this.results.enqueue(task);
			}
			this.#db
				.prepare("INSERT INTO system_operations VALUES(?,?,?,?)")
				.run(operationId, previewId, target, JSON.stringify(receipt));
			if (action === "clear") {
				if (!task?.work || !this.#policy.hasContexts) throw conflict();
				this.#db.prepare("INSERT INTO system_clears VALUES(?,?,'pending')").run(operationId, task.work.attempt);
			}
			if (affected.length) {
				const record = this.#db.prepare("INSERT INTO system_impacts VALUES(?,?)");
				for (const changed of affected) record.run(changed.id, operationId);
			}
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
		this.discard(caller, previewId);
		if (action === "clear" && task?.work) {
			if (this.#policy.hasContexts?.(task.work.projectId, target)) this.#policy.clear?.(task.work.projectId, target);
			const confirmed = this.receipt(caller, operationId);
			if (!confirmed) throw new PluginError("conflict", "清理未确认完成，请核对操作回执");
			return confirmed;
		}
		this.#policy.changed?.();
		for (const changed of task ? [task] : affected) this.#running.get(changed.id)?.abort();
		return receipt;
	}
	// 仅供平台的执行器持有，AbortSignal 的身份不会跨 JSON 边界。
	begin(id: string, expectedRevision: number, role: Role, kind: "work" | "external" = "work", model?: string): Lease {
		const task = this.#task(id);
		if (
			task.revision !== expectedRevision ||
			(this.budget && !this.budget.permit(task)) ||
			task.phase !== "waiting" ||
			task.control !== "auto" ||
			task.active ||
			task.pending ||
			(task.work && task.work.next !== role) ||
			!eligible(task, this.#team(), this.#model)
		)
			throw conflict();
		const controller = new AbortController();
		const member = task.slots.find((m) => m.role === role && m.enabled);
		if (!member) throw conflict();
		const epoch = task.epoch + 1;
		if (task.work) {
			const w = task.work;
			w.attempt = epoch;
			w.history.push({
				role,
				memberId: member.id,
				name: member.name,
				model: model ?? member.model ?? "default",
				attempt: epoch,
				epoch,
				version: w.version,
				policyRevision: task.teamRevision,
				checkpointRef: w.checkpointRef,
				at: this.#now(),
				tools: [...jobTools[role]],
				state: "running",
				calls: 0,
				tokens: 0,
				usd: 0,
			});
		}
		this.#save({
			...task,
			epoch,
			revision: task.revision + 1,
			phase: task.work ? (role === "reviewer" ? "reviewing" : "working") : task.phase,
			active: { epoch, role, id: member.id, kind },
		});
		this.#running.set(id, controller);
		this.#policy.changed?.();
		return { id, epoch, member: member.id, signal: controller.signal };
	}
	queued(): Task[] {
		return this.#db
			.prepare(
				"SELECT payload FROM system_tasks WHERE json_extract(payload,'$.phase')='waiting' AND json_type(payload,'$.work')='object' ORDER BY rowid",
			)
			.all()
			.map((row) => readTask(row.payload))
			.filter((task) => !this.budget || this.budget.permit(task));
	}
	recordUsage(lease: Lease, tokens: number, usd: number, reserve: boolean) {
		if (this.#running.get(lease.id)?.signal !== lease.signal) throw conflict();
		const task = this.#task(lease.id);
		const w = task.work;
		const h = w?.history.at(-1);
		if (
			!w ||
			!h ||
			h.epoch !== lease.epoch ||
			task.active?.epoch !== lease.epoch ||
			h.memberId !== lease.member ||
			h.state !== "running" ||
			(reserve && (lease.signal.aborted || h.calls || (this.budget && !this.budget.permit(task))))
		)
			throw conflict();
		w.tokens += tokens - h.tokens;
		w.usd = Math.max(0, w.usd + usd - h.usd);
		if (reserve) w.calls++;
		h.calls = 1;
		h.tokens = tokens;
		h.usd = usd;
		this.#save({ ...task, revision: task.revision + 1 });
		this.#policy.changed?.();
	}
	pauseQueued(task: Task, reason: Reason) {
		const current = this.#task(task.id);
		if (current.revision !== task.revision || current.active || !current.work || current.phase !== "waiting") return;
		this.#saveProgress({ ...pause(current, reason), revision: current.revision + 1 });
		this.#policy.changed?.();
	}
	revoke(id: string, reason: Reason) {
		const task = this.#task(id);
		if (!task.work || !task.active || task.pending) return;
		this.#save(pause(interrupt(task), reason));
		this.#running.get(id)?.abort();
		this.#policy.changed?.();
	}
	finish(
		lease: Lease,
		checkpoint: string,
		result?: { job: SystemJob; outcome?: JobOutcome; machine?: string; reason?: Reason },
	): boolean {
		if (this.#running.get(lease.id)?.signal !== lease.signal) return false;
		const task = this.#task(lease.id);
		if (task.active?.epoch !== lease.epoch || task.active.id !== lease.member) return false;
		const accepted =
			!lease.signal.aborted &&
			(!this.budget || !!this.budget.permit(task)) &&
			task.epoch === lease.epoch &&
			task.control === "auto" &&
			checkpoint.length <= 2000 &&
			eligible(task, this.#team(), this.#model);
		const { active, pending, ...rest } = task;
		if (!accepted && active.kind === "external") {
			if (pending !== "reconcile") this.#save(interrupt(task));
		} else if (rest.work) {
			const w = rest.work;
			const h = w.history.at(-1)!;
			const job = result?.job;
			const valid =
				accepted &&
				job &&
				job.memberId === active.id &&
				job.role === active.role &&
				job.role === w.next &&
				job.attempt === h.attempt &&
				job.policyRevision === task.teamRevision &&
				job.epoch === task.epoch &&
				job.checkpointRef === w.checkpointRef &&
				job.taskId === task.id &&
				job.projectId === w.projectId &&
				job.version === w.version &&
				job.model === h.model &&
				task.phase === (job.role === "reviewer" ? "reviewing" : "working");
			const outcome = valid ? result?.outcome : undefined;
			const next = outcome
				? transition(rest, outcome, h.attempt)
				: task.phase === "cancelled" || pending
					? rest
					: pause(rest, w.reason ?? result?.reason ?? "interrupted");
			const rejected = outcome?.kind === "review" && !outcome.passed;
			h.state = !valid ? "interrupted" : next.phase === "paused" || rejected ? "rejected" : "completed";
			h.reason = next.work?.reason ?? (pending ? "interrupted" : undefined);
			h.machine = result?.machine;
			if (outcome?.kind === "review") {
				h.digest = outcome.digest;
				h.tests = outcome.tests;
			}
			if (outcome?.kind === "sample") h.digest = next.work?.current;
			if (outcome)
				next.checkpoint = `text_stats v${w.version} · ${h.name} · ${outcome.kind}${h.digest ? ` · ${h.digest.slice(0, 12)}` : ""}`;
			this.#saveProgress({ ...next, revision: task.revision + 1 });
		} else
			this.#save({
				...rest,
				revision: task.revision + 1,
				...(accepted ? { checkpoint } : { phase: task.phase === "cancelled" ? "cancelled" : "paused" }),
			});
		this.#running.delete(lease.id);
		this.#policy.changed?.();
		return accepted;
	}
	reconcile(id: string, epoch: number) {
		const { active, pending, ...task } = this.#task(id);
		if (pending !== "reconcile" || active?.epoch !== epoch || this.#running.has(id)) throw conflict();
		this.#save({ ...task, revision: task.revision + 1 });
	}
}
