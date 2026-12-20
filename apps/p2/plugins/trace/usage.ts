import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { Session } from "@p2/app/v1";
import { telemetryStore } from "@p2/app/v1/node";
import { privateWrite } from "@p2/app/v1/server";
import type { Report, Summary } from "./monitor.ts";

type Filter = { range: "recent" | "day" | "week" | "month"; zone: number; session?: string };
type Row = Record<string, SQLOutputValue>;
const day = 86400000;
function empty(key: string): Summary {
	return {
		key,
		calls: 0,
		successes: 0,
		completed: 0,
		errors: 0,
		http400: 0,
		retries: 0,
		retryTokens: 0,
		finalizes: 0,
		slow: 0,
		durationMs: 0,
		input: 0,
		output: 0,
		read: 0,
		write: 0,
		cost: 0,
		unpriced: 0,
		compactions: 0,
		compactTokens: 0,
	};
}

// 不复制原始异常、消息、事件、请求 ID。关联只认同一宿主、同一 trace 的直接父阶段。
const projection = `SELECT a.id AS id, a.started_us/1000.0 AS at,
 json_extract(a.attributes,'$."chord.host"') AS host,
 json_extract(a.attributes,'$.provider') || '/' || json_extract(a.attributes,'$.model') AS model,
 json_extract(p.attributes,'$."task.id"') AS task,
 json_extract(p.attributes,'$."task.name"') AS kind,
 json_extract(p.attributes,'$.phase') AS phase,
 json_extract(p.attributes,'$.attempt') AS attempt,
 json_extract(p.attributes,'$.outcome') AS outcome,
 json_extract(a.attributes,'$.stop') AS stop,
 CASE WHEN json_extract(a.status,'$.error.message') GLOB '400[^0-9]*' THEN 1 ELSE 0 END AS rejected,
 max(0,a.ended_us-a.started_us)/1000.0 AS ms,
 json_extract(a.attributes,'$."usage.input"') AS input,
 json_extract(a.attributes,'$."usage.output"') AS output,
 json_extract(a.attributes,'$."usage.cache_read"') AS hit,
 json_extract(a.attributes,'$."usage.cache_write"') AS written,
 json_extract(a.attributes,'$."cost.total"') AS cost
 FROM telemetry_spans a LEFT JOIN telemetry_spans p ON p.id=a.parent_id AND p.trace_id=a.trace_id
 AND p.name='pi.durable.phase' AND json_extract(a.attributes,'$."chord.host"')=json_extract(p.attributes,'$."chord.host"')
 WHERE a.rowid>? AND a.rowid<=? AND a.name='pi.ai.request' AND a.started_us>=?`;

/** 遥测只留七天。按写入顺序增量提取计量数字；重复读取同一跨度不会重复累计。 */
export class UsageLedger {
	readonly directory: string;
	private active?: Promise<void>;
	constructor(directory: string) {
		this.directory = directory;
	}
	refresh() {
		this.active ??= this.sync().finally(() => {
			this.active = undefined;
		});
		return this.active;
	}
	private resumed?: number;
	private async sync() {
		if (process.env.P2_TELEMETRY === "off") return;
		// 所有查询窗口均截至现在，只需记住最后一次恢复采集的时刻。
		if (this.resumed === undefined) {
			const file = join(this.directory, "operations-coverage");
			const value = await readFile(file, "utf8").catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ENOENT") return "0";
				throw error;
			});
			if (value === "off") {
				const resumed = Date.now();
				await privateWrite(file, String(resumed));
				this.resumed = resumed;
			} else {
				if (!/^\d+$/.test(value)) throw new Error("Invalid telemetry coverage");
				this.resumed = Number(value);
			}
		}
		const file = join(this.directory, "operations-usage.sqlite");
		await (await open(file, "a", 0o600)).close();
		const db = new DatabaseSync(file);
		try {
			db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS samples(id TEXT PRIMARY KEY,at REAL,host TEXT,model TEXT,task INTEGER,kind TEXT,phase TEXT,attempt INTEGER,outcome TEXT,stop TEXT,rejected INTEGER,ms REAL,input REAL,output REAL,hit REAL,written REAL,cost REAL);
 CREATE INDEX IF NOT EXISTS samples_at ON samples(at);
 CREATE INDEX IF NOT EXISTS samples_host_at ON samples(host,at);
 CREATE INDEX IF NOT EXISTS missing_parent ON samples(id,at) WHERE task IS NULL;
 CREATE TABLE IF NOT EXISTS progress(singleton INTEGER PRIMARY KEY,last INTEGER,through TEXT,since REAL);`);
			const raw = new DatabaseSync(telemetryStore(this.directory), { readOnly: true });
			try {
				const at = Date.now();
				const cutoff = at - 30 * day;
				db.prepare("DELETE FROM samples WHERE at<?").run(cutoff);
				const previous = db.prepare("SELECT * FROM progress").get();
				let last = Number(previous?.last ?? 0);
				const latest = Number(raw.prepare("SELECT max(rowid) AS id FROM telemetry_spans").get()?.id ?? 0);
				const matches =
					raw.prepare("SELECT id FROM telemetry_spans WHERE rowid=?").get(last)?.id === previous?.through;
				if (!matches) last = 0;
				const from =
					Number(raw.prepare("SELECT min(started_us) AS first FROM telemetry_spans").get()?.first ?? at * 1000) /
					1000;
				const since = matches && previous ? Number(previous.since) : Math.max(from, at - 7 * day);
				const scan = raw.prepare(projection);
				const insert = db.prepare("INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
				const mark = db.prepare("INSERT OR REPLACE INTO progress VALUES (1,?,?,?)");
				const boundary = raw.prepare(
					"SELECT rowid,id FROM telemetry_spans WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 1 OFFSET 2047",
				);
				// 上报先后顺序不固定。按子跨度主键回查迟到的父阶段，而不是猜测相邻行的归属。
				const resolve = raw.prepare(
					`SELECT json_extract(p.attributes,'$."task.id"') AS task,json_extract(p.attributes,'$."task.name"') AS kind,json_extract(p.attributes,'$.phase') AS phase,json_extract(p.attributes,'$.attempt') AS attempt,json_extract(p.attributes,'$.outcome') AS outcome FROM telemetry_spans a JOIN telemetry_spans p ON a.parent_id=p.id AND a.trace_id=p.trace_id AND p.name='pi.durable.phase' AND json_extract(a.attributes,'$."chord.host"')=json_extract(p.attributes,'$."chord.host"') WHERE a.id=?`,
				);
				const patch = db.prepare("UPDATE samples SET task=?,kind=?,phase=?,attempt=?,outcome=? WHERE id=?");
				const unbound = db.prepare(
					"SELECT id FROM samples WHERE task IS NULL AND at>=? AND host LIKE 'session|%' AND id>? ORDER BY id LIMIT 128",
				);
				let cursor = "";
				while (true) {
					const page = unbound.all(at - 7 * day, cursor);
					if (!page.length) break;
					db.exec("BEGIN");
					try {
						for (const row of page) {
							cursor = String(row.id);
							const parent = resolve.get(cursor);
							if (parent)
								patch.run(parent.task!, parent.kind!, parent.phase!, parent.attempt!, parent.outcome!, cursor);
						}
						db.exec("COMMIT");
					} catch (e) {
						db.exec("ROLLBACK");
						throw e;
					}
					await yieldTurn();
				}
				while (last < latest) {
					const end =
						boundary.get(last, latest) ??
						raw.prepare("SELECT rowid,id FROM telemetry_spans WHERE rowid=?").get(latest);
					if (!end) break;
					const rows = scan.all(last, end.rowid!, cutoff * 1000);
					db.exec("BEGIN");
					try {
						for (const row of rows) insert.run(...Object.values(row));
						mark.run(end.rowid!, end.id!, since);
						db.exec("COMMIT");
					} catch (error) {
						db.exec("ROLLBACK");
						throw error;
					}
					last = Number(end.rowid);
					await yieldTurn();
				}
			} finally {
				raw.close();
			}
		} finally {
			db.close();
		}
	}
	async usage(filter: Filter, signal: AbortSignal): Promise<Report> {
		const at = Date.now();
		const since = at - { recent: 0.25, day: 24, week: 168, month: 720 }[filter.range] * 3600000;
		const report: Report = {
			at,
			since,
			partial: false,
			state: "off",
			total: empty("total"),
			models: [],
			tasks: [],
			days: [],
		};
		if (process.env.P2_TELEMETRY === "off") return report;
		try {
			await this.refresh();
			signal.throwIfAborted();
			const db = new DatabaseSync(join(this.directory, "operations-usage.sqlite"), { readOnly: true });
			try {
				const coverage = Number(db.prepare("SELECT since FROM progress").get()?.since ?? at);
				report.partial = Math.max(coverage, this.resumed ?? at) > since;
				const models = new Map<string, Summary>();
				const days = new Map<string, Summary>();
				const tasks = new Map<string, Summary>();
				const answered = new Set<string>();
				const scope = filter.session === undefined ? null : Session({ id: filter.session }).key;
				const query = db.prepare(
					`SELECT * FROM samples WHERE at>=? AND at<=? ${scope === null ? "" : "AND host=?"} AND (stop IS NULL OR stop NOT IN ('pending','deferred')) ORDER BY at DESC LIMIT 100001`,
				);
				let count = 0;
				for (const row of query.iterate(since, at, ...(scope === null ? [] : [scope]))) {
					if (++count > 100000) {
						report.partial = true;
						break;
					}
					if (count % 512 === 0) {
						await yieldTurn();
						signal.throwIfAborted();
					}
					const date = new Date(Number(row.at) + filter.zone * 60000).toISOString().slice(0, 10);
					// finish 之前已经提交最终回答；next=finalize 的空 stop 还没有。
					const key = `${row.host}:${row.task}`;
					const completed =
						row.kind === "pi.generation" &&
						row.task !== null &&
						row.stop === "stop" &&
						(row.outcome === "done" || row.outcome === "next=finish") &&
						!answered.has(key)
							? 1
							: 0;
					if (completed) answered.add(key);
					add(report.total, row, completed);
					add(bucket(models, String(row.model ?? "—")), row, completed);
					add(bucket(days, date), row, completed);
					if (row.task !== null && scope !== null) add(bucket(tasks, `#${row.task}`), row, completed);
				}
				const sorted = (map: Map<string, Summary>) =>
					Array.from(map.values()).sort((a, b) => tokens(b) - tokens(a));
				report.models = sorted(models).slice(0, 100);
				report.tasks = sorted(tasks).slice(0, 30);
				report.days = [...days.values()];
				report.partial ||= models.size > 100 || tasks.size > 30;
				report.state = "ready";
			} finally {
				db.close();
			}
		} catch {
			signal.throwIfAborted();
			report.state = "missing";
		}
		return report;
	}
}
function tokens(s: Summary) {
	return s.input + s.output + s.read + s.write;
}
function bucket(groups: Map<string, Summary>, key: string) {
	let value = groups.get(key);
	if (!value) {
		value = empty(key);
		groups.set(key, value);
	}
	return value;
}
function add(s: Summary, r: Row, completed: number) {
	s.calls++;
	s.durationMs += Number(r.ms);
	if (Number(r.ms) > 60000) s.slow++;
	if (r.stop === "error" || !r.stop) {
		s.errors++;
		if (r.rejected) s.http400++;
	}
	if (r.stop === "stop" || r.stop === "toolUse" || r.stop === "length") s.successes++;
	s.completed += completed;
	const before = tokens(s);
	s.input += Number(r.input);
	s.output += Number(r.output);
	s.read += Number(r.hit);
	s.write += Number(r.written);
	const amount = tokens(s) - before;
	if (Number(r.cost) > 0) s.cost += Number(r.cost);
	else if (amount > 0) s.unpriced++;
	if (r.kind === "pi.compaction") {
		s.compactions++;
		s.compactTokens += amount;
	}
	if (r.kind === "pi.generation" && r.phase === "request" && Number(r.attempt) > 1) {
		s.retries++;
		s.retryTokens += amount;
	}
	if (r.kind === "pi.generation" && r.phase === "finalize") s.finalizes++;
}
