import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { compile } from "@earendil-works/pi-schema";
import { invalid } from "@p2/app/v1";
import { initialWork } from "./context.ts";
import { type Assessment, type RequestRecord, RequestSchema, type RequestView, type Summary } from "./contract.ts";
import { Control, type Policy } from "./control.ts";

const record = compile(RequestSchema);
const routes = {
	direct: "已直接提供指定工具",
	codemode: "可通过 codemode 调用指定工具",
	tool_search: "可通过 tool_search 按需加载指定工具",
};

export class RequestStore {
	readonly #db: DatabaseSync;

	readonly control?: Control;
	constructor(path: string, policy?: Policy | "history") {
		this.#db = new DatabaseSync(path, { readOnly: policy === "history" });
		if (policy === "history") return;
		this.#db.exec(`CREATE TABLE IF NOT EXISTS requests (
			id TEXT PRIMARY KEY, session TEXT NOT NULL, task INTEGER NOT NULL, conversation INTEGER NOT NULL,
			payload TEXT NOT NULL, UNIQUE (session, task)
		) STRICT`);
		if (policy) this.control = new Control(this.#db, policy);
	}

	close() {
		this.control?.close();
		this.#db.close();
	}

	assess(session: string, input: Assessment): Summary {
		return this.#register(session, input, false);
	}
	prepare(session: string, input: Assessment): Summary {
		if (!this.control || input.tool !== "text_stats" || input.route)
			throw invalid("args", "仅支持准备未开放的文本统计方案");
		return this.control.status(this.#register(session, input, true));
	}
	#register(session: string, input: Assessment, prepare: boolean): Summary {
		const { key, conversation, objective, constraints, tool } = input;
		const prior = this.#db
			.prepare("SELECT conversation, payload FROM requests WHERE session = ? AND task = ?")
			.get(session, key);
		if (prior) {
			const saved = decode(prior.payload);
			// 重放时工具集合可能已变化，原评估只描述申请当时的情况。
			if (
				prior.conversation !== conversation ||
				!!this.control?.inspect(saved.assessment.id).task?.work !== prepare ||
				saved.objective !== objective ||
				saved.tool !== tool ||
				saved.constraints.length !== constraints.length ||
				saved.constraints.some((value, i) => value !== constraints[i])
			)
				throw invalid("args", "Conflicting capability request");
			return saved.assessment;
		}
		const route = tool ? input.route : undefined;
		const assessment: Summary = {
			id: randomUUID(),
			phase: route ? "available" : "unconfirmed",
			...(route ? { route } : {}),
			revision: 1,
			summary: prepare
				? "已申请隔离准备文本统计方案，未授权或安装。"
				: route
					? `申请时本会话${routes[route]}，尚未验证是否满足需求。`
					: "尚未确认有匹配的工具。没有派工或安装。",
			nextAction: prepare
				? "在申请详情查看进度。"
				: route
					? "使用前核对参数和限制。"
					: "请补充工具名或由所有者核对现有扩展。",
			steps: [],
		};
		const payload: RequestRecord = { objective, constraints, tool, assessment, createdAt: Date.now() };
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#db
				.prepare("INSERT INTO requests (id, session, task, conversation, payload) VALUES (?, ?, ?, ?, ?)")
				.run(assessment.id, session, key, conversation, JSON.stringify(payload));
			this.control?.register(assessment.id, prepare ? initialWork(session, input) : undefined);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
		return assessment;
	}

	view(record: RequestRecord, suspended: boolean): RequestView {
		const id = record.assessment.id;
		const task = this.control?.inspect(id).task;
		if (!this.control || !task?.work) return record;
		return {
			...record,
			assessment: this.control.status(record.assessment),
			progress: { phase: task.phase, pending: this.control.results.outstanding(id), suspended },
		};
	}

	inspect(id: string, session?: string) {
		const row = this.#db
			.prepare("SELECT payload FROM requests WHERE id = ? AND (? IS NULL OR session = ?)")
			.get(id, session ?? null, session ?? null);
		return row ? decode(row.payload) : null;
	}
}

function decode(payload: unknown): RequestRecord {
	if (typeof payload !== "string") throw new Error("Invalid request record");
	const value: unknown = JSON.parse(payload);
	if (!record.check(value)) throw new Error("Invalid request record");
	return value;
}
