import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { SessionLock, Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { CapabilityLookup, CapabilityRequests } from "../../plugins/system-team/contract.ts";
import { expectChord, type Fixture, hire, holdIn, startFixture, TEST, textsOf, until } from "./helpers.ts";

function setup(t: TestContext) {
	const previous = process.env.P2_SYSTEM_TEAM;
	const dataDir = mkdtempSync(join(tmpdir(), "p2-capabilities-"));
	let fixture: Fixture | undefined;
	t.after(async () => {
		if (previous === undefined) delete process.env.P2_SYSTEM_TEAM;
		else process.env.P2_SYSTEM_TEAM = previous;
		await fixture?.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const requests = join(dataDir, "requests.jsonl");
	async function stop() {
		await fixture?.close();
		fixture = undefined;
	}
	return {
		dataDir,
		requests,
		stop,
		async start(mode?: string) {
			await stop();
			if (mode) process.env.P2_SYSTEM_TEAM = mode;
			else delete process.env.P2_SYSTEM_TEAM;
			fixture = await startFixture({ dataDir, workerEnv: { P2_FAKE_REQUESTS: requests } });
			return fixture;
		},
	};
}

test("未启用时不提供申请工具、不创建申请库", async (t) => {
	const { start, dataDir } = setup(t);
	const f = await start();
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: f.workspace }, TEST);
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const result = await ask(chat, "off", { action: "assess", objective: "read" });
	assert.match(JSON.stringify(result?.content), /not available/);
	assert.ok(!existsSync(join(dataDir, "capability-requests.sqlite")));
});

test("按会话去重、拒绝过期代次和跨会话读取，退回关闭模式后 Owner 可查历史", async (t) => {
	const { start, stop, dataDir } = setup(t);
	const f = await start("observe");
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const one = await sessions.create({ cwd: f.workspace }, TEST);
	await holdIn(owner, Chat, { session: one.id, conversation: one.main }, "participant");
	const two = await sessions.create({ cwd: f.workspace }, TEST);
	await holdIn(owner, Chat, { session: two.id, conversation: two.main }, "participant");
	const worker = f.as({ kind: "worker", session: one.id, generation: 1 });
	const api = await holdIn(worker, CapabilityRequests, {}, "worker");
	const other = await holdIn(
		f.as({ kind: "worker", session: two.id, generation: 2 }),
		CapabilityRequests,
		{},
		"worker",
	);
	const input = { key: 42, conversation: 1, objective: "PDF OCR", constraints: ["offline"] };
	const [first, second] = await Promise.all([api.assess(input, TEST), api.assess(input, TEST)]);
	assert.deepEqual(first, second);
	assert.deepEqual(first.steps, []);
	assert.equal(first.phase, "unconfirmed");
	assert.deepEqual(await api.status({ id: first.id }, TEST), first);
	await expectChord(api.assess({ ...input, objective: "changed" }, TEST), "invalid");
	await expectChord(api.assess({ ...input, key: 43, objective: " " }, TEST), "invalid");
	await expectChord(api.assess({ ...input, key: 44, constraints: Array(9).fill("x") }, TEST), "invalid");
	await assert.rejects(other.status({ id: first.id }, TEST), { code: "not_found" });
	assert.notEqual((await other.assess(input, TEST)).id, first.id);
	const stale = f.as({ kind: "worker", session: one.id, generation: 999 });
	const expired = await holdIn(stale, CapabilityRequests, {}, "worker");
	await expectChord(expired.assess(input, TEST), "forbidden");
	await expectChord(expired.status({ id: first.id }, TEST), "forbidden");
	await expectChord(whenLive(worker.hold(CapabilityLookup, {}, TEST)), "forbidden");
	await expectChord(whenLive(owner.hold(CapabilityRequests, {}, TEST)), "forbidden");
	await expectChord(api.assess({ ...input, key: 45, objective: "x".repeat(1001) }, TEST), "invalid");
	await expectChord(api.assess({ ...input, key: 46, constraints: ["x".repeat(201)] }, TEST), "invalid");
	await stop();
	const db = new DatabaseSync(join(dataDir, "capability-requests.sqlite"), { readOnly: true });
	try {
		assert.equal(db.prepare("SELECT count(*) AS n FROM requests WHERE session = ?").get(one.id)?.n, 1);
	} finally {
		db.close();
	}
	const restarted = await start();
	const lookup = await holdIn(restarted.browser(), CapabilityLookup, {}, "owner");
	assert.equal(lookup.visible.value, true);
	await expectChord(
		whenLive(restarted.as({ kind: "worker", session: one.id, generation: 1 }).hold(CapabilityRequests, {}, TEST)),
		"forbidden",
	);
	const restored = await lookup.inspect({ id: first.id }, TEST);
	assert.deepEqual(restored?.assessment, first);
	assert.equal(restored?.objective, "PDF OCR");
	assert.equal(await lookup.inspect({ id: first.id, session: two.id }, TEST), null);
});

async function ask(chat: RefIn<typeof Chat, "participant">, requestId: string, args: object) {
	const text = `request_capability ${JSON.stringify(args)}`;
	await chat.send({ requestId, text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	return view?.entries
		.flatMap((entry) => entry.model ?? [])
		.findLast((m): m is ToolResultMessage => m.role === "toolResult");
}

test("主会话按实际工具评估，未知需求只登记，不触发派工或安装", async (t) => {
	const { start, dataDir, requests } = setup(t);
	const f = await start("observe");
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: f.workspace, title: "Requests" }, TEST);
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	await chat.send({ text: "hello", requestId: "hello" }, TEST);
	await until(chat.view, (v) => textsOf(v).includes("Echo: hello"));
	assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 1);
	writeFileSync(join(f.workspace, "fixture.txt"), "read as usual");
	await chat.send({ text: "tool", requestId: "read" }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes("Echo: tool"));
	const read = view?.entries
		.flatMap((entry) => entry.model ?? [])
		.find((m) => m.role === "toolResult" && m.toolName === "read");
	assert.ok(read?.role === "toolResult" && !read.isError);
	assert.match(JSON.stringify(read.content), /read as usual/);
	assert.ok(!existsSync(join(dataDir, "capability-requests.sqlite")));
	const known = await ask(chat, "known", { action: "assess", objective: "读取文件", tool: "read" });
	assert.equal(known?.toolName, "request_capability");
	assert.equal(known.isError, false, JSON.stringify(known.content));
	assert.match(JSON.stringify(known.content), /available/);
	const missing = await ask(chat, "missing", {
		action: "assess",
		objective: "private objective",
		constraints: ["offline"],
		tool: "no_such_tool",
	});
	assert.equal(missing?.isError, false, JSON.stringify(missing?.content));
	const output = JSON.stringify(missing.content);
	assert.match(output, /unconfirmed/);
	assert.doesNotMatch(output, /private objective|offline/);
	const id = output.match(/[a-f0-9-]{36}/)?.[0];
	assert.ok(id);
	const status = await ask(chat, "lookup", { action: "status", id });
	assert.deepEqual(status?.content, missing.content);
	const denied = await ask(chat, "extra", { action: "assess", objective: "other", approved: true });
	assert.equal(denied?.isError, true);
	assert.equal(
		(await ask(chat, "claimed", { action: "assess", objective: "OCR", tool: "ocr", route: "direct" }))?.isError,
		true,
	);
	assert.equal((await ask(chat, "approve", { action: "approve", id }))?.isError, true);
	assert.ok(!existsSync(join(dataDir, "plugins.json")));
});

for (const codemode of [true, false]) {
	const route = codemode ? "codemode" : "tool_search";
	test(`主助手能识别通过 ${route} 使用的 terminal，不触发工具`, async (t) => {
		const { start, dataDir } = setup(t);
		writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ codemode }));
		const f = await start("observe");
		const owner = f.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create({ cwd: f.workspace }, TEST);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const result = await ask(chat, "terminal", { action: "assess", objective: "交互终端", tool: "terminal" });
		assert.equal(result?.isError, false);
		const output = JSON.stringify(result.content);
		assert.match(output, /\[available\]/);
		assert.ok(output.includes(route), output);
		const id = output.match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
		assert.equal((await lookup.inspect({ id }, TEST))?.assessment.route, route);
		assert.ok(
			!chat.view.value?.entries.some((entry) =>
				entry.model?.some((m) => m.role === "toolResult" && m.toolName !== "request_capability"),
			),
		);
	});
}

test("业务 HR 招聘的同名开发者不能代主助手提交申请", async (t) => {
	const { start, dataDir } = setup(t);
	const f = await start("observe");
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: f.workspace }, TEST);
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const children = await holdIn(owner, Subagents, {}, "reader");
	const member = await hire(chat, children, session, {
		name: "developer",
		message: 'request_capability {"action":"assess","objective":"OCR"}',
	});
	assert.ok(!member.tools.includes("request_capability"));
	const child = await holdIn(owner, Chat, { session, conversation: member.conversationId }, "participant");
	const view = await until(child.view, (v) => Boolean(v));
	const result = view?.entries
		.flatMap((entry) => entry.model ?? [])
		.find((m) => m.role === "toolResult" && m.toolName === "request_capability");
	assert.ok(result?.role === "toolResult" && result.isError);
	assert.match(JSON.stringify(result.content), /not available|only in the session's main/);
	assert.ok(!existsSync(join(dataDir, "capability-requests.sqlite")));
});

test("锁定会话即使由所有者发起也不能提交申请", async (t) => {
	const { start, dataDir } = setup(t);
	const f = await start("observe");
	const owner = f.browser();
	const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
	assert.equal(lookup.visible.value, true);
	assert.equal(await lookup.inspect({ id: "00000000-0000-0000-0000-000000000000" }, TEST), null);
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: f.workspace }, TEST);
	const locks = await holdIn(owner, SessionLock, {}, "owner");
	await locks.set({ session, lock: { mcp: [], projectMcp: false, instructions: false, capabilities: [] } }, TEST);
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const result = await ask(chat, "locked", { action: "assess", objective: "OCR" });
	assert.equal(result?.isError, true);
	assert.match(JSON.stringify(result.content), /not available in a locked session/);
	const restarted = await start();
	const history = await holdIn(restarted.browser(), CapabilityLookup, {}, "owner");
	assert.equal(history.visible.value, false);
	assert.ok(!existsSync(join(dataDir, "capability-requests.sqlite")));
});
