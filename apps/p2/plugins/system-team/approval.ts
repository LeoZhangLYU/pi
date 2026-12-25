import { hash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { arr, compile, int, lit, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { snapshotDigest } from "@p2/app/v1/server";
import type { Task } from "./control-contract.ts";

const permissions = ["main", "top-level"] as const;
const dependencies = ["text_stats:v1"] as const;
const digest = str({ pattern: "^[a-f0-9]{64}$" });
const approval = obj({
	localEpoch: opt(str()),
	task: str(),
	session: str(),
	conversation: int({ minimum: 1 }),
	version: int({ minimum: 1 }),
	action: lit("grant_text_stats"),
	digest,
	artifactDigest: digest,
	status: oneOf(["verifying", "ready", "revoked", "failed"]),
	permissions: arr(oneOf(permissions)),
	dependencies: arr(str()),
	reviewer: str(),
	reviewAttempt: int({ minimum: 1 }),
	reviewDigest: digest,
	operation: str(),
	actor: str(),
	createdAt: int(),
	expiresAt: int(),
});
export type TextStatsApproval = Static<typeof approval>;
const check = compile(approval);

export function reviewed(task: Task) {
	const w = task.work,
		a = w?.artifacts.at(-1),
		r = w?.review;
	if (
		!w ||
		!a ||
		!r ||
		w.next !== "reviewer" ||
		!r.passed ||
		r.tests !== 4 ||
		a.digest !== w.current ||
		r.digest !== a.digest ||
		a.taskId !== task.id ||
		a.projectId !== w.projectId ||
		a.conversation !== w.conversation ||
		a.version !== w.version ||
		a.memberId !== task.slots.find((m) => m.role === "developer" && m.enabled)?.id ||
		r.memberId !== task.slots.find((m) => m.role === "reviewer" && m.enabled)?.id ||
		r.memberId === a.memberId ||
		a.attempt >= r.attempt ||
		r.attempt !== w.attempt ||
		r.attempt > task.epoch ||
		a.digest !== snapshotDigest(a) ||
		[...a.sample].length !== a.expected
	)
		return;
	return { w, a, r };
}

export function binding(task: Task, localEpoch?: string) {
	const evidence = reviewed(task);
	if (!evidence) return;
	const { w, a, r } = evidence;
	const details = {
		...(localEpoch ? { localEpoch } : {}),
		task: task.id,
		session: w.projectId,
		conversation: w.conversation,
		version: w.version,
		action: "grant_text_stats" as const,
		artifactDigest: a.digest,
		permissions: [...permissions],
		dependencies: [...dependencies],
		reviewer: r.memberId,
		reviewAttempt: r.attempt,
		reviewDigest: r.digest,
	};
	const fingerprint = hash(
		"sha256",
		JSON.stringify([
			details,
			w.objective,
			w.constraints,
			task.note,
			task.teamRevision,
			task.slots,
			r.tests,
			r.passed,
		]),
	);
	return { ...details, digest: fingerprint };
}

export function matchesApproval(record: TextStatsApproval, task: Task, now = Date.now(), localEpoch?: string) {
	const current = binding(task, localEpoch);
	return (
		!!current &&
		record.localEpoch === localEpoch &&
		(record.status === "ready" || (record.status === "verifying" && now < record.expiresAt)) &&
		task.phase === record.status &&
		task.control === "auto" &&
		!task.active &&
		!task.pending &&
		Object.entries(current).every(
			([key, value]) => JSON.stringify(record[key as keyof typeof current]) === JSON.stringify(value),
		)
	);
}

export class TextStatsApprovals {
	readonly #db: DatabaseSync;
	readonly #epoch?: string;
	constructor(db: DatabaseSync, epoch?: string) {
		this.#epoch = epoch;
		this.#db = db;
		db.exec(`CREATE TABLE IF NOT EXISTS system_approvals(task TEXT PRIMARY KEY, session TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS one_active_text_stats ON system_approvals(session) WHERE status IN ('verifying','ready');`);
	}
	matches(record: TextStatsApproval, task: Task, now: number) {
		return matchesApproval(record, task, now, this.#epoch);
	}
	#read(row: Record<string, unknown>): TextStatsApproval {
		if (typeof row.payload !== "string") throw new Error("Invalid approval");
		const record: unknown = JSON.parse(row.payload);
		if (
			!check.check(record) ||
			record.task !== row.task ||
			record.session !== row.session ||
			record.status !== row.status
		)
			throw new Error("Invalid approval");
		return record;
	}
	active(session: string) {
		const row = this.#db
			.prepare("SELECT * FROM system_approvals WHERE session=? AND status IN ('verifying','ready')")
			.get(session);
		return row && this.#read(row);
	}
	list(status?: "verifying") {
		return this.#db
			.prepare("SELECT * FROM system_approvals WHERE status IN ('verifying','ready') AND (? IS NULL OR status=?)")
			.all(status ?? null, status ?? null)
			.map((row) => this.#read(row));
	}
	grant(task: Task, actor: string, operation: string, createdAt: number, expiresAt: number) {
		const details = binding(task, this.#epoch);
		if (!details || createdAt >= expiresAt || this.active(details.session)) throw new Error("Approval unavailable");
		const record: TextStatsApproval = { ...details, status: "verifying", actor, operation, createdAt, expiresAt };
		this.#db
			.prepare(
				`INSERT INTO system_approvals VALUES(?,?,?,?) ON CONFLICT(task) DO UPDATE SET status=excluded.status,payload=excluded.payload,session=excluded.session`,
			)
			.run(record.task, record.session, record.status, JSON.stringify(record));
	}
	finish(record: TextStatsApproval, status: "ready" | "failed" | "revoked") {
		const result = this.#db
			.prepare(
				"UPDATE system_approvals SET status=?,payload=? WHERE task=? AND status=? AND json_extract(payload,'$.operation')=?",
			)
			.run(status, JSON.stringify({ ...record, status }), record.task, record.status, record.operation);
		if (result.changes !== 1) throw new Error("Stale approval");
	}
}
