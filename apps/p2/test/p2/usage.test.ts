import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Monitor } from "../../plugins/trace/monitor.ts";
import { Session } from "../../src/runtime/chord.ts";
import { telemetryStore } from "../../src/runtime/host-dirs.ts";
import { holdIn, poll, startFixture, textsOf, until } from "./helpers.ts";

test("按时间和宿主筛选，直接父任务区分压缩、重试和补交，不泄漏错误正文", async (t) => {
	const f = await startFixture();
	t.after(() => f.close());
	const ref = await holdIn(f.browser(), Monitor, {}, "owner");
	const db = new DatabaseSync(telemetryStore(f.dataDir));
	t.after(() => db.close());
	const now = Date.now();
	const host = Session({ id: "demo" }).key;
	const add = (
		id: string,
		parent: string,
		task: string,
		phase: string,
		attempt: number,
		stop: string,
		age = 60000,
		source = host,
	) => {
		const stmt = db.prepare(
			"INSERT INTO telemetry_spans (id,trace_id,parent_id,name,started_us,ended_us,attributes,status,events,links) VALUES (?,?,?,?,?,?,?,?,?,?)",
		);
		const at = (now - age) * 1000;
		stmt.run(
			parent,
			"test",
			null,
			"pi.durable.phase",
			at,
			at + 100000,
			JSON.stringify({ "chord.host": source, "task.id": Number(id), "task.name": task, phase, attempt }),
			"{}",
			"[]",
			"[]",
		);
		stmt.run(
			id,
			"test",
			parent,
			"pi.ai.request",
			at,
			at + 100000,
			JSON.stringify({
				"chord.host": source,
				provider: "fake",
				model: "meter",
				stop,
				"usage.input": 3,
				"usage.output": 2,
				"usage.cache_read": 4,
				"usage.cache_write": 1,
				"cost.total": stop === "error" ? 0 : 0.12,
			}),
			JSON.stringify({ status: stop === "error" ? "error" : "ok", error: { message: "400 private-error" } }),
			"[]",
			"[]",
		);
	};
	add("11", "a", "pi.generation", "request", 2, "error");
	add("12", "b", "pi.compaction", "summarize", 1, "stop");
	add("13", "c", "pi.generation", "finalize", 1, "stop");
	add("14", "d", "pi.generation", "request", 1, "stop", 90000000);
	add("15", "e", "pi.generation", "request", 1, "stop", 1000, "server");
	const report = await ref.usage({ range: "day", zone: 0, session: "demo" }, ctx);
	assert.equal(report.state, "ready");
	const all = report.total;
	assert.equal(all.calls, 3);
	assert.equal(all.successes, 2);
	assert.equal(all.errors, 1);
	assert.equal(all.http400, 1);
	assert.equal(all.compactions, 1);
	assert.equal(all.compactTokens, 10);
	assert.equal(all.retries, 1);
	assert.equal(all.retryTokens, 10);
	assert.equal(all.finalizes, 1);
	assert.equal(all.cost, 0.24);
	assert.equal(all.unpriced, 1);
	assert.equal(all.durationMs, 300);
	assert.equal(report.tasks.length, 3);
	assert.equal(report.models[0]?.read, 12);
	const ledger = new DatabaseSync(join(f.dataDir, "operations-usage.sqlite"), { readOnly: true });
	try {
		const plan = ledger
			.prepare(
				"EXPLAIN QUERY PLAN SELECT * FROM samples WHERE host=? AND at>=? AND at<=? ORDER BY at DESC LIMIT 100001",
			)
			.all(host, 0, now);
		assert.match(String(plan[0]?.detail), /host=\?/);
	} finally {
		ledger.close();
	}
	assert.doesNotMatch(JSON.stringify(report), /private-error|chord.host/);
	assert.equal((await ref.usage({ range: "week", zone: 0, session: "demo" }, ctx)).total.calls, 4);
	assert.equal((await ref.usage({ range: "month", zone: 480 }, ctx)).total.calls, 5);
	db.prepare("DELETE FROM telemetry_spans WHERE trace_id='test'").run();
	const retained = await ref.usage({ range: "month", zone: 480, session: "demo" }, ctx);
	assert.equal(retained.total.calls, 4);
	assert.equal(retained.partial, true);
	add("16", "z", "pi.generation", "request", 2, "stop");
	db.prepare("DELETE FROM telemetry_spans WHERE id='z'").run();
	const before = await ref.usage({ range: "week", zone: 0, session: "demo" }, ctx);
	assert.equal(before.total.calls, 5);
	db.exec(
		`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<700) INSERT INTO telemetry_spans (id,trace_id,name,started_us,ended_us) SELECT 'span'||i,'test','noise',${now * 1000},${now * 1000} FROM n`,
	);
	await ref.usage({ range: "week", zone: 0, session: "demo" }, ctx);
	db.prepare(
		"INSERT INTO telemetry_spans (id,trace_id,name,started_us,ended_us,attributes) VALUES ('z','test','pi.durable.phase',?,?,?)",
	).run(
		now * 1000,
		now * 1000,
		JSON.stringify({ "chord.host": host, "task.id": 16, "task.name": "pi.generation", phase: "request", attempt: 2 }),
	);
	const after = await ref.usage({ range: "week", zone: 0, session: "demo" }, ctx);
	assert.equal(after.total.calls, 5);
	assert.ok(
		after.tasks.some((s) => s.key === "#16" && s.retries === 1),
		"随后入库的直接父阶段应能补全归属",
	);
});

test("补交前的空 stop 和失败补交不计入已回答的生成任务", async (t) => {
	const f = await startFixture();
	t.after(() => f.close());
	const ref = await holdIn(f.browser(), Monitor, {}, "owner");
	const db = new DatabaseSync(telemetryStore(f.dataDir));
	t.after(() => db.close());
	const at = (Date.now() - 1000) * 1000;
	const insert = db.prepare(
		"INSERT INTO telemetry_spans(id,trace_id,name,parent_id,started_us,ended_us,attributes) VALUES(?,'combined',?,?,?,?,?)",
	);
	const host = Session({ id: "demo" }).key;
	for (const task of [1, 2]) {
		for (const phase of ["request", "finalize"]) {
			const id = `${task}-${phase}`;
			const outcome = phase === "request" ? "next=finalize" : task === 1 ? "next=finish" : "faulted";
			insert.run(
				id,
				"pi.durable.phase",
				null,
				at,
				at + 1,
				JSON.stringify({ "chord.host": host, phase, outcome, "task.id": task, "task.name": "pi.generation" }),
			);
			insert.run(
				`call-${id}`,
				"pi.ai.request",
				id,
				at,
				at + 1,
				JSON.stringify({ "chord.host": host, stop: "stop", "cost.total": 0.1 }),
			);
		}
	}
	const result = await ref.usage({ session: "demo", range: "day", zone: 0 }, ctx);
	assert.equal(result.total.calls, 4);
	assert.equal(result.total.completed, 1);
	assert.equal(result.tasks.find((r) => r.key === "#1")?.cost, 0.2);
	assert.equal(result.tasks.find((r) => r.key === "#2")?.completed, 0);
});

test("真实假模型请求在遥测入库后可见", async (t) => {
	const f = await startFixture();
	t.after(() => f.close());
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const row = await sessions.create({ cwd: f.workspace }, ctx);
	const chat = await holdIn(owner, Chat, { session: row.id, conversation: row.main }, "participant");
	await chat.send({ text: "hello", requestId: "private" }, ctx);
	await until(chat.view, (v) => textsOf(v).includes("Echo: hello"));
	const ref = await holdIn(owner, Monitor, {}, "owner");
	await poll(
		async () =>
			(await ref.usage({ range: "recent", zone: 0, session: row.id }, ctx)).models.some(
				(m) => m.key.includes("faux-1") && m.successes > 0,
			),
		10000,
		"模型遥测入库",
	);
});

test("遥测停采后重新启用，跨过缺口的窗口仍标注不完整", async () => {
	const dataDir = mkdtempSync(join(tmpdir(), "ops-coverage-"));
	const previous = process.env.P2_TELEMETRY;
	try {
		for (const mode of ["start", "off", "resume"]) {
			if (mode === "off") process.env.P2_TELEMETRY = "off";
			else delete process.env.P2_TELEMETRY;
			const fixture = await startFixture({ dataDir });
			try {
				const ref = await holdIn(fixture.browser(), Monitor, {}, "owner");
				if (mode === "start") {
					const db = new DatabaseSync(telemetryStore(dataDir));
					const then = (Date.now() - 3600000) * 1000;
					db.prepare(
						"INSERT INTO telemetry_spans(id, trace_id, name, started_us, ended_us) VALUES('begin','test','noise',?,?)",
					).run(then, then);
					db.close();
				}
				const report = await ref.usage({ range: "recent", zone: 0 }, ctx);
				assert.equal(report.state, mode === "off" ? "off" : "ready");
				assert.equal(report.partial, mode === "resume");
			} finally {
				await fixture.close();
			}
		}
	} finally {
		if (previous === undefined) delete process.env.P2_TELEMETRY;
		else process.env.P2_TELEMETRY = previous;
		rmSync(dataDir, { recursive: true });
	}
});

test("关闭遥测不打开或创建数据文件", async (t) => {
	const previous = process.env.P2_TELEMETRY;
	process.env.P2_TELEMETRY = "off";
	t.after(() => {
		if (previous === undefined) delete process.env.P2_TELEMETRY;
		else process.env.P2_TELEMETRY = previous;
	});
	const f = await startFixture();
	t.after(() => f.close());
	const ref = await holdIn(f.browser(), Monitor, {}, "owner");
	assert.equal((await ref.usage({ range: "week", zone: 0 }, ctx)).state, "off");
	assert.equal(existsSync(telemetryStore(f.dataDir)), false);
});
