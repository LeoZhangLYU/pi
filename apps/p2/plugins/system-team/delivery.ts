// Server 的结果队列只保存投递身份和终态。正文、统计值和业务等待点不跨宿主。
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { compile } from "@earendil-works/pi-schema";
import { type Context, type Ctx, PluginError, withAbortSignal } from "@p2/app/v1";
import type { ServerParts, WorkerState } from "@p2/app/v1/server";
import {
	CapabilityResult,
	type ResultEvent,
	ResultEventSchema,
	type ResultPermission,
	type ResultReceipt,
	type Task,
} from "./contract.ts";

const validate = compile(ResultEventSchema);
type Delivery = { session: string; event: ResultEvent };
type Issued = Delivery & { generation: number };
export type BackgroundOpen = <T>(session: string, open: (call: Ctx) => Promise<T>, ctx: Context) => Promise<T>;
export type Drain = (issued: Issued) => Promise<void>;
const select = `SELECT r.session,r.task AS continuationId,r.conversation,q.requestId,q.eventId,q.phase,q.notice,q.approval,q.reason
	FROM system_results q JOIN requests r ON r.id=q.requestId WHERE q.state='pending'`;

export class ResultQueue {
	readonly #db: DatabaseSync;
	readonly #changed?: () => void;
	readonly #issued = new Map<string, Issued>();
	readonly #draining = new Set<string>();
	constructor(db: DatabaseSync, changed?: () => void) {
		this.#changed = changed;
		this.#db = db;
		db.exec(`CREATE TABLE IF NOT EXISTS system_results(
			eventId TEXT PRIMARY KEY, requestId TEXT NOT NULL REFERENCES requests(id), phase TEXT NOT NULL,
			approval TEXT, reason TEXT, notice INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','received','obsolete','deleted'))
		) STRICT;
		CREATE INDEX IF NOT EXISTS pending_results ON system_results(requestId) WHERE state='pending'`);
	}

	// 每次转换最多有一个待投事件。撤销、接管和交还取代未签收的旧状态。
	enqueue(task: Task, approval?: string) {
		const { id, phase, work } = task;
		if (!work) return;
		if (!this.#db.isTransaction) throw new Error("Result requires a task transaction");
		this.retire(id);
		const reason =
			phase === "paused" && task.control === "auto" && !task.active && !task.pending ? work.reason : undefined;
		if (!reason && phase !== "ready" && phase !== "cancelled" && phase !== "rejected" && phase !== "revoked") return;
		this.#db
			.prepare(`INSERT INTO system_results VALUES(?,?,?,?,?,?,'pending')`)
			.run(randomUUID(), id, phase, approval ?? null, reason ?? null, task.note ? 1 : 0);
	}

	retire(id: string) {
		this.#db.prepare("UPDATE system_results SET state='obsolete' WHERE requestId=? AND state='pending'").run(id);
	}

	pending(): Delivery[] {
		return this.#db
			.prepare(`${select} ORDER BY q.rowid`)
			.all()
			.map(({ session, notice: _, approval: __, reason, ...fields }) => {
				const event = reason === null ? fields : { ...fields, reason };
				if (typeof session !== "string" || !validate.check(event)) throw new Error("Invalid delivery record");
				return { session, event };
			});
	}

	access(session: string, event: ResultEvent, approval: string | undefined): ResultPermission {
		const row = this.#db
			.prepare(
				`${select} AND q.eventId=? AND r.session=? AND r.id=? AND r.task=? AND r.conversation=? AND q.phase=?`,
			)
			.get(event.eventId, session, event.requestId, event.continuationId, event.conversation, event.phase);
		if (!row || row.reason !== (event.reason ?? null)) return "retry";
		if (event.phase !== "ready") return "notify";
		if (!approval || row.approval !== approval) return "retry";
		return row.notice ? "notify" : "resume";
	}

	// 只有 Worker 反查才领取许可。调用超时不等于事务结束，丢失回执时仍需核对。
	issue(item: Issued): ResultPermission {
		const id = item.event.requestId;
		if (this.#draining.has(id)) return "retry";
		this.#issued.set(id, item);
		return "resume";
	}

	draining(id: string) {
		return this.#draining.has(id);
	}

	inFlight(id: string) {
		return this.#issued.has(id) || this.draining(id);
	}

	async drainSession(session: string, stop: Drain) {
		const ids = [...this.#issued].flatMap(([id, item]) => (item.session === session ? [id] : []));
		if (ids.length) await this.drain(ids, stop, () => undefined);
	}

	async drainAll(stop: Drain) {
		const ids = [...this.#issued.keys()];
		if (ids.length) await this.drain(ids, stop, () => undefined);
	}

	async drain<T>(ids: string[], stop: Drain, change: () => T): Promise<T> {
		if (ids.some((id) => this.#draining.has(id))) throw new PluginError("conflict", "等待核对在途统计");
		for (const id of ids) this.#draining.add(id);
		try {
			this.#changed?.();
			const issued = ids.flatMap((id) => this.#issued.get(id) ?? []);
			await Promise.all(issued.map(stop));
			for (const id of ids) this.#issued.delete(id);
		} finally {
			for (const id of ids) this.#draining.delete(id);
			// 若连接或预览失效，原待投事件仍须重新核实。
			this.#changed?.();
		}
		// 最后一次资格复核与落库之间不能让出执行权。
		return change();
	}

	inactive(event: ResultEvent) {
		this.#db
			.prepare("UPDATE system_results SET notice=1 WHERE requestId=? AND eventId=? AND state='pending' AND notice=0")
			.run(event.requestId, event.eventId);
	}

	ack({ event }: Delivery, receipt: ResultReceipt, generation: number | undefined) {
		if (
			receipt.generation !== generation ||
			receipt.requestId !== event.requestId ||
			receipt.eventId !== event.eventId
		)
			return false;
		if (receipt.state === "inactive") this.inactive(event);
		if (receipt.state !== "received") return false;
		const confirmed =
			this.#db
				.prepare("UPDATE system_results SET state='received' WHERE requestId=? AND eventId=? AND state='pending'")
				.run(event.requestId, event.eventId).changes === 1;
		if (confirmed) {
			this.#issued.delete(event.requestId);
			this.#changed?.();
		}
		return confirmed;
	}

	removeMissing(sessions: ReadonlySet<string>) {
		const remove = this.#db.prepare(
			"UPDATE system_results SET state='deleted' WHERE requestId=? AND state='pending'",
		);
		for (const { session, event } of this.pending()) if (!sessions.has(session)) remove.run(event.requestId);
	}

	wake(session: string) {
		if (this.#db.prepare(`${select} AND r.session=? LIMIT 1`).get(session)) this.#changed?.();
	}

	outstanding(id: string) {
		return !!this.#db.prepare("SELECT 1 FROM system_results WHERE requestId=? AND state='pending'").get(id);
	}
}

// 只有原代次可能仍持有旧许可。停止中仍有 pid，不能当成已退出。
export async function drainWorker(
	{ session, event, generation }: Issued,
	server: ServerParts,
	current: WorkerState | undefined,
	ctx: Context,
) {
	if (
		server.workers.generation(session) !== generation ||
		(current?.generation === generation && !current.running && current.pid === undefined)
	)
		return;
	if (!current?.running || current.generation !== generation) throw new PluginError("conflict", "等待核对在途统计");
	const { requestId, eventId } = event;
	const deadline = withAbortSignal(AbortSignal.timeout(5000), ctx);
	const result = await server.root(async (call) => {
		const target = await call.get(CapabilityResult, { session });
		return target.drain({ requestId, eventId }, call);
	}, deadline);
	deadline.abortSignal?.throwIfAborted();
	if (result.generation !== generation || result.requestId !== requestId || result.eventId !== eventId)
		throw new PluginError("conflict", "在途统计未确认");
}

// Chord 的 on 在断线后退避重试；单个坏目标不能阻止其他会话签收。
export async function deliver(
	queue: ResultQueue,
	access: (session: string, event: ResultEvent) => ResultPermission,
	generation: (session: string) => number | undefined,
	background: BackgroundOpen,
	ctx: Ctx,
) {
	const failures: unknown[] = [];
	for (const item of queue.pending()) {
		ctx.abortSignal?.throwIfAborted();
		const { session, event } = item;
		const permission = access(session, event);
		if (permission === "inactive") queue.inactive(event);
		if (permission === "inactive" || permission === "retry") continue;
		const deadline = withAbortSignal(AbortSignal.timeout(30000), ctx);
		try {
			const result = await background(
				session,
				async (call) => {
					const target = await call.get(CapabilityResult, { session });
					const current = access(session, event);
					if (current === "inactive") queue.inactive(event);
					if (current === "inactive" || current === "retry") return;
					return target.deliver(event, call);
				},
				deadline,
			);
			if (!result || access(session, event) === "retry") continue;
			deadline.abortSignal?.throwIfAborted();
			if (
				!queue.ack(item, result, generation(session)) &&
				result.state !== "inactive" &&
				result.state !== "deferred"
			)
				throw new Error("Result not acknowledged");
		} catch (error) {
			ctx.abortSignal?.throwIfAborted();
			// 撤权或锁定主动中止旧投递时，新状态会重新唤醒队列。
			if (queue.draining(event.requestId) || access(session, event) === "retry") continue;
			failures.push(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, "会话结果尚未签收");
}
