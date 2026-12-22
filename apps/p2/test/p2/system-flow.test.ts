import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { type InboxState, type LiveState, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { SessionLock, Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import {
	CapabilityLookup,
	CapabilityLookupV1,
	CapabilityResult,
	type Change,
	ResultAccess,
	SummarySchema,
	SystemControl,
} from "../../plugins/system-team/contract.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { SessionTree } from "../../plugins/tree/contract.ts";
import { processLogs } from "../../src/runtime/logs.ts";
import type { HeldIn } from "../../src/runtime/refs.ts";
import { ServerNatives } from "../../src/runtime/server.ts";
import { openSessionStorage } from "../../src/runtime/session-store.ts";
import { SHELL_ENTRY, shellData } from "../../src/runtime/shell.ts";
import { Browser, browserTests } from "./browser.ts";
import { APP, boundIn, type Fixture, holdIn, poll, startFixture, TEST, textsOf, until } from "./helpers.ts";

const check = compile(SummarySchema);
const secret = "文档甲中🙂";
const input = { action: "prepare", tool: "text_stats", objective: "统计 Unicode 码点" };
const real = { skip: !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 150000 };

function setup(t: TestContext) {
	const dataDir = mkdtempSync(join(tmpdir(), "p2-system-flow-"));
	const previous = {
		P2_SYSTEM_TEAM: process.env.P2_SYSTEM_TEAM,
		P2_SYSTEM_IMAGE: process.env.P2_SYSTEM_IMAGE,
		P2_SYSTEM_TEAM_ACTIVE: process.env.P2_SYSTEM_TEAM_ACTIVE,
	};
	process.env.P2_SYSTEM_TEAM = "protected";
	process.env.P2_SYSTEM_IMAGE = process.env.P2_TEST_SYSTEM_IMAGE;
	let instance: Fixture | undefined;
	async function close() {
		await instance?.close();
		instance = undefined;
	}
	t.after(async () => {
		await close();
		for (const [key, value] of Object.entries(previous))
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		rmSync(dataDir, { recursive: true, force: true });
	});
	return {
		dataDir,
		close,
		async start(active = true, web = false) {
			await close();
			process.env.P2_SYSTEM_TEAM_ACTIVE = active ? "1" : "0";
			instance = await startFixture({ dataDir, web });
			const owner = instance.browser();
			const sessions = await holdIn(owner, Sessions, {}, "owner");
			const control = await holdIn(owner, SystemControl, {}, "owner");
			const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
			const inspect = (target: string) => control.inspect({ target }, TEST);
			return {
				instance,
				owner,
				sessions,
				control,
				lookup,
				inspect,
				chat: (session: string, conversation = 1) => holdIn(owner, Chat, { session, conversation }, "participant"),
				async change(target: string, change: Change) {
					const { previewId } = await control.preview(
						{ target, expectedRevision: (await inspect(target)).revision, change },
						TEST,
					);
					return control.confirm({ previewId, operationId: randomUUID() }, TEST);
				},
			};
		},
	};
}

type Participant = HeldIn<typeof Chat, "participant">;
async function send(chat: Participant, text: string) {
	const last = chat.view.value?.entries.at(-1)?.id ?? 0;
	await chat.send({ requestId: randomUUID(), text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	return view!.entries
		.filter((entry) => entry.id > last)
		.flatMap((entry) => entry.model ?? [])
		.findLast((m) => m.role === "toolResult");
}
async function request(chat: Participant, args: typeof input & { resumeText?: string }) {
	const tool = await send(chat, `request_capability ${JSON.stringify(args)}`);
	assert.ok(tool && !tool.isError, JSON.stringify(tool?.content));
	assert.ok(check.check(tool.details));
	assert.ok(!JSON.stringify(tool.details).includes(secret));
	return tool.details.id;
}
function results(chat: Participant) {
	return (chat.view.value?.entries ?? []).filter((e) => e.kind === "p2.capability-result");
}

test("原申请改派、接管、交还、复核、批准后只续算一次；重启不重复、无新模型轮次", real, async (t) => {
	const f = setup(t);
	const api = await f.start();
	await api.change("defaults", { action: "add", role: "reviewer", name: "独立复核乙" });
	const reviewer = (await api.inspect("defaults")).team.members.find((m) => m.name === "独立复核乙")!;
	const { id } = await api.sessions.create({ cwd: "~" }, TEST);
	const chat = await api.chat(id);
	await chat.shell(
		{ command: "printf x >> /workspace/once.txt", includeInContext: true, requestId: randomUUID() },
		TEST,
	);
	const written = await until(chat.view, (v) => !!v?.entries.some((e) => e.kind === SHELL_ENTRY));
	assert.equal(shellData(written?.entries.find((e) => e.kind === SHELL_ENTRY)?.data)?.exitCode, 0);
	const target = await request(chat, { ...input, resumeText: secret });
	const task = async () => (await api.inspect(target)).task!;
	await poll(async () => (await task()).phase === "awaiting_owner", 60000, "first review");
	await api.change(target, { action: "reassign", role: "reviewer", id: reviewer.id });
	await poll(async () => !(await task()).active);
	await api.change(target, { action: "takeover" });
	assert.equal((await task()).control, "manual");
	assert.deepEqual(results(chat), []);
	await api.change(target, { action: "return" });
	await poll(async () => (await task()).phase === "awaiting_owner", 60000, "independent review");
	assert.equal((await task()).work?.review?.memberId, reviewer.id);
	assert.ok(!JSON.stringify(await task()).includes(secret));
	assert.ok(!JSON.stringify(await api.lookup.inspect({ id: target }, TEST)).includes(secret));
	const tree = await holdIn(api.owner, SessionTree, { session: id }, "owner");
	await tree.select({ conversation: 1 }, TEST);
	await tree.rename({ conversation: 1, label: "原分支" }, TEST);
	const before = chat.view.value!.entries.filter((e) => e.model).map((e) => e.id);
	await api.change(target, { action: "grant_text_stats" });
	await poll(async () => (await task()).phase === "ready", 35000);
	await poll(() => results(chat).length > 0, 10000, "original conversation result");
	const [result] = results(chat);
	assert.equal(result.model, undefined);
	assert.deepEqual(result.data, { requestId: target, phase: "ready", count: 5 });
	assert.deepEqual(
		chat.view.value!.entries.filter((e) => e.model).map((e) => e.id),
		before,
	);
	await chat.shell({ command: "wc -c < /workspace/once.txt", includeInContext: false, requestId: randomUUID() }, TEST);
	const checked = await until(chat.view, (v) => (v?.entries.filter((e) => e.kind === SHELL_ENTRY).length ?? 0) >= 2);
	const shells = checked!.entries.filter((e) => e.kind === SHELL_ENTRY);
	assert.equal(shells.length, 2);
	assert.equal(shellData(shells[1].data)?.output.trim(), "1");
	await f.close();
	const off = await f.start(false);
	const saved = await off.lookup.inspect({ id: target, session: id }, TEST);
	assert.equal(saved?.progress?.phase, "ready");
	assert.equal(saved?.progress?.suspended, true);
	assert.equal(saved?.assessment.phase, "unconfirmed");
	const paused = await off.chat(id);
	assert.ok((await send(paused, 'text_stats {"text":"停发期间"}'))?.isError);
	assert.deepEqual(results(paused), [result]);
	const reopened = await f.start();
	const same = await reopened.chat(id);
	await until(same.view, (v) => !!v?.entries.some((e) => e.id === result.id));
	assert.deepEqual(results(same), [result]);
	assert.equal((await reopened.inspect(target)).task?.phase, "ready");
	await reopened.change(target, { action: "revoke_text_stats" });
	await poll(() => results(same).length === 2);
	assert.deepEqual(results(same)[1].data, { requestId: target, phase: "revoked" });
});

test(
	"仅申请能力时拒绝结果返回原分支，手机与桌面都显示只读结果行",
	{ ...real, skip: real.skip || !browserTests },
	async (t) => {
		const f = setup(t);
		const api = await f.start(true, true);
		const { id } = await api.sessions.create({ cwd: "~" }, TEST);
		const chat = await api.chat(id);
		const target = await request(chat, input);
		await poll(async () => (await api.inspect(target)).task?.phase === "awaiting_owner", 60000);
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.signIn(api.instance.owner);
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${api.instance.server.port}/s/${id}`);
		await browser.wait(`document.querySelector('[data-testid=capability-result]')`);
		await api.change(target, { action: "reject_text_stats" });
		await poll(() => results(chat).length > 0, 5000, "rejection delivered");
		assert.deepEqual(
			results(chat).map((e) => e.data),
			[{ requestId: target, phase: "rejected" }],
		);
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await browser.wait(`document.querySelector('[data-testid=capability-delivered]')`);
			assert.match(
				await browser.evaluate<string>(`document.querySelector('[data-testid=capability-delivered]').textContent`),
				/已拒绝|declined/i,
			);
			assert.equal(
				await browser.evaluate(`document.querySelectorAll('[data-testid=capability-delivered]').length`),
				1,
			);
		}
	},
);

test("关闭系统团队不降级保护环境、不派工、不接受新请求，仍可查原任务和回执", real, async (t) => {
	const f = setup(t);
	const before = await f.start();
	const { id } = await before.sessions.create({ cwd: "~" }, TEST);
	await f.close();
	const db = new RequestStore(join(f.dataDir, "capability-requests.sqlite"), { model: () => true });
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const args = { key: 1000, conversation: 1, objective: input.objective, constraints: [], tool: input.tool };
	const cancelled = db.prepare(id, args).id;
	const waiting = db.prepare(id, { ...args, key: 1001 }).id;
	const { previewId } = db.control!.preview(actor, {
		target: cancelled,
		expectedRevision: 1,
		change: { action: "cancel" },
	});
	const receipt = db.control!.confirm(actor, { previewId, operationId: randomUUID() });
	db.close();
	const off = await f.start(false, browserTests);
	assert.equal(off.control.enabled.value, false);
	const chat = await off.chat(id);
	assert.ok((await send(chat, `request_capability ${JSON.stringify(input)}`))?.isError);
	assert.deepEqual(results(chat), []);
	assert.match((await off.lookup.inspect({ id: cancelled, session: id }, TEST))!.assessment.summary, /已取消/);
	const legacy = await boundIn(off.owner, CapabilityLookupV1, {}, "owner");
	const record = await legacy.inspect({ id: cancelled, session: id }, TEST);
	assert.ok(record && !("progress" in record));
	assert.match(record.assessment.summary, /已取消/);
	assert.deepEqual((await off.inspect(cancelled)).history, [receipt]);
	assert.equal((await off.inspect(waiting)).task?.work?.calls, 0);
	await assert.rejects(off.change(waiting, { action: "takeover" }));
	assert.equal((await off.inspect(waiting)).task?.phase, "waiting");
	const cli = await promisify(execFile)(
		process.execPath,
		["--import", "./src/source.ts", "scripts/system-team.ts", "receipt", receipt.operationId],
		{
			cwd: APP,
			env: { ...process.env, P2_DATA_DIR: f.dataDir, PORT: String(off.instance.server.port) },
			timeout: 15000,
		},
	);
	assert.ok(cli.stdout.includes(receipt.operationId));
	if (browserTests) {
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.signIn(off.instance.owner);
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${off.instance.server.port}/s/${id}`);
		await browser.click("[aria-label=Settings]");
		await browser.click("[data-testid=plugins-open]");
		await browser.click("[data-testid=capability-id]");
		await browser.call("Input.insertText", { text: cancelled });
		await browser.click("[data-testid=capability-lookup]");
		await browser.wait("document.querySelector('[data-testid=capability-details]')");
		const details = await browser.evaluate<string>(
			"document.querySelector('[data-testid=capability-details]').textContent",
		);
		assert.match(details, /已取消|cancelled/i);
		assert.match(details, /待原分支|pending in the original branch/i);
		assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=system-takeover]').length"), 0);
	}
});

test("冷启动核验和结果入账不恢复无关业务，用户打开原对话后正常恢复", real, async (t) => {
	const f = setup(t);
	const api = await f.start();
	const { id } = await api.sessions.create({ cwd: "~" }, TEST);
	const chat = await api.chat(id);
	const target = await request(chat, { ...input, resumeText: secret });
	await poll(async () => (await api.inspect(target)).task?.phase === "awaiting_owner", 60000);
	const text = "slow unrelated";
	await chat.send({ text, requestId: randomUUID() }, TEST);
	const busy = await until(chat.view, (v) => !!(v?.docs["pi.live"] as LiveState | undefined)?.generation?.message);
	const taskId = (busy!.docs["pi.live"] as LiveState).run!.taskId;
	await f.close();
	settle(f.dataDir, [target], target);
	const cold = await f.start();
	await poll(
		async () => {
			const saved = (await cold.lookup.inspect({ id: target }, TEST))?.progress;
			return saved?.phase === "ready" && !saved.pending;
		},
		45000,
		"cold verification and receipt",
	);
	await f.close();
	// 只在整个临时实例退出后离线读取，不额外激活 Chat。
	const stored = await openSessionStorage(f.dataDir, id, TEST);
	try {
		const task = await stored.storage.task(taskId, TEST);
		assert.equal(task?.state.status, "pending", "后台投递启动了未完成的业务");
		const rows = await stored.storage.scanEntries(
			{ conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
			50,
			undefined,
			TEST,
		);
		assert.deepEqual(
			rows.items.filter((e) => e.model).map((e) => e.id),
			busy!.entries.filter((e) => e.model).map((e) => e.id),
			"投递重新调度了流式业务，追加了中断的回答",
		);
		assert.deepEqual(
			rows.items.filter((e) => e.kind === "p2.capability-result").map((e) => e.data),
			[{ requestId: target, phase: "ready" }],
		);
	} finally {
		await stored.close();
	}
	const reopened = await f.start();
	const status = await holdIn(reopened.owner, SessionStatus, {}, "reader");
	const workers = (await reopened.instance.server.host.registry(ServerNatives, TEST)).value!.workers;
	assert.equal(workers.generation(id), 0);
	await reopened.change(target, { action: "revoke_text_stats" });
	await poll(async () => !(await reopened.lookup.inspect({ id: target }, TEST))!.progress!.pending, 30000);
	const generation = workers.generation(id);
	assert.ok(generation);
	const idle = await until(status.statuses, (value) => !!value[id]?.running);
	assert.deepEqual(idle[id].busy, []);
	assert.equal(idle[id].tasks, 0);
	const same = await reopened.chat(id);
	await until(same.view, (v) => textsOf(v).some((s) => s.startsWith(`Echo: ${text}`)), 30000);
	assert.equal(workers.generation(id), generation);
	assert.deepEqual(
		results(same).map((e) => e.data),
		[
			{ requestId: target, phase: "ready" },
			{ requestId: target, phase: "revoked" },
		],
	);
});

test("重置排队时不抢先展示结果，原 Worker 领取后撤销只交付撤销状态", real, async (t) => {
	const f = setup(t);
	const api = await f.start();
	const { id } = await api.sessions.create({ cwd: "~" }, TEST);
	const chat = await api.chat(id);
	const target = await request(chat, { ...input, resumeText: secret });
	await poll(async () => (await api.inspect(target)).task?.phase === "awaiting_owner", 60000);
	await chat.send({ text: "slow prior", requestId: randomUUID() }, TEST);
	await until(chat.view, (v) => !!(v?.docs["pi.live"] as LiveState | undefined)?.generation?.message);
	await chat.reset({}, TEST);
	await until(
		chat.view,
		(v) =>
			!!(v?.docs["pi.inbox"] as InboxState | undefined)?.items.some(
				(item) => item.mode === "write" && item.entry.head === "self",
			),
	);
	await f.close();
	const [{ event }] = settle(f.dataDir, [target]);
	const cold = await f.start();
	const status = await holdIn(cold.owner, SessionStatus, {}, "reader");
	await until(status.statuses, (value) => !!value[id]?.running, 30000);
	const workers = (await cold.instance.server.host.registry(ServerNatives, TEST)).value!.workers;
	const generation = workers.generation(id);
	assert.ok(generation);
	// 模拟原代次已反查但回执丢失；Owner 的核对和停止确认走实际 Worker 的 IPC。
	const peer = cold.instance.as({ kind: "worker", session: id, generation });
	const access = await holdIn(peer, ResultAccess, {}, "worker");
	assert.equal(await access.check(event, TEST), "resume");
	const receipt = await cold.change(target, { action: "revoke_text_stats" });
	assert.deepEqual(await cold.control.receipt({ operationId: receipt.operationId }, TEST), receipt);
	assert.equal(await access.check(event, TEST), "retry");
	assert.equal((await cold.lookup.inspect({ id: target }, TEST))?.progress?.pending, true);
	const same = await cold.chat(id);
	await until(same.view, (v) => !!v?.entries.some((e) => e.kind === "pi.reset"), 30000);
	await poll(() => results(same).length > 0, 70000);
	assert.deepEqual(
		results(same).map((e) => e.data),
		[{ requestId: target, phase: "revoked" }],
	);
	assert.equal(workers.generation(id), generation);
	assert.deepEqual(
		processLogs.notices().filter((n) => n.source === "server" && n.message.includes("会话结果尚未签收")),
		[],
		"排队的重置不是投递故障",
	);
});

test("待投递期间切到其他分支再切回，即使重启后仍只通知", real, async (t) => {
	const f = setup(t);
	const api = await f.start();
	const { id } = await api.sessions.create({ cwd: "~" }, TEST);
	const chat = await api.chat(id);
	const target = await request(chat, { ...input, resumeText: secret });
	await poll(async () => (await api.inspect(target)).task?.phase === "awaiting_owner", 60000);
	await f.close();
	settle(f.dataDir, [target]);
	const off = await f.start(false);
	const tree = await holdIn(off.owner, SessionTree, { session: id }, "owner");
	const { entry } = (await tree.tree(TEST)).nodes.find((n) => n.role === "user")!;
	const branch = await tree.navigate({ entry }, TEST);
	assert.notEqual(branch.conversation, 1);
	await tree.select({ conversation: 1 }, TEST);
	await until(off.sessions.sessions, (list) => list.find((s) => s.id === id)?.main === 1);
	const after = await f.start();
	const original = await after.chat(id);
	await poll(() => results(original).length === 1, 30000);
	assert.deepEqual(results(original)[0].data, { requestId: target, phase: "ready" });
});

// 在临时 Server 已退出时提交已完成的模拟核验，冻结在发送前。真实核验由上面的全链路用例覆盖。
function settle(path: string, requests: string[], awaitingVerification?: string) {
	const db = new RequestStore(join(path, "capability-requests.sqlite"), {
		model: () => true,
		canGrant: () => true,
		canUse: () => true,
	});
	try {
		const active = db.control!;
		const actor = { actor: "owner:local", connection: new AbortController().signal };
		for (const target of requests) {
			const { previewId } = active.preview(actor, {
				target,
				expectedRevision: active.inspect(target).revision,
				change: { action: "grant_text_stats" },
			});
			active.confirm(actor, { previewId, operationId: randomUUID() });
			if (target === awaitingVerification) continue;
			const job = active.verifications().find((job) => job.task === target)!;
			assert.equal(active.verified(job, 2), true);
		}
		assert.deepEqual(
			active.verifications().map((job) => job.task),
			awaitingVerification ? [awaitingVerification] : [],
		);
		assert.equal(active.results.pending().length, requests.length - (awaitingVerification ? 1 : 0));
		return active.results.pending();
	} finally {
		db.close();
	}
}

test(
	"投递前退出：归档、锁定、分支变化、业务停止和克隆分别核实，只有归档恢复的原目标续算",
	{ ...real, timeout: 240000 },
	async (t) => {
		const f = setup(t);
		const before = await f.start();
		const create = async () => {
			const { id } = await before.sessions.create({ cwd: "~" }, TEST);
			const chat = await before.chat(id);
			const target = await request(chat, { ...input, resumeText: secret });
			return { id, chat, target };
		};
		const archived = await create(),
			locked = await create(),
			switched = await create(),
			stopped = await create();
		const cases = [archived, locked, switched, stopped];
		await poll(
			async () =>
				(await Promise.all(cases.map(({ target }) => before.inspect(target)))).every(
					(view) => view.task?.phase === "awaiting_owner",
				),
			120000,
			"four independent reviews",
		);
		const tree = await holdIn(before.owner, SessionTree, { session: switched.id }, "owner");
		const { entry } = (await tree.tree(TEST)).nodes.find((n) => n.role === "user")!;
		const { conversation } = await tree.navigate({ entry }, TEST);
		await until(before.sessions.sessions, (list) => list.find((s) => s.id === switched.id)?.main === conversation);
		const locks = await holdIn(before.owner, SessionLock, {}, "owner");
		await locks.set(
			{ session: locked.id, lock: { mcp: [], projectMcp: false, instructions: false, capabilities: [] } },
			TEST,
		);
		const copy = await before.sessions.clone({ id: archived.id }, TEST);
		const clone = await before.chat(copy.id);
		await until(clone.view, (v) => !!v?.entries.length);
		await before.sessions.archive({ id: archived.id }, TEST);
		await f.close();
		const pending = settle(
			f.dataDir,
			cases.map((c) => c.target),
			stopped.target,
		);
		const off = await f.start(false);
		const offWorkers = (await off.instance.server.host.registry(ServerNatives, TEST)).value!.workers;
		for (const item of cases) assert.equal(offWorkers.generation(item.id), 0);
		const paused = await off.chat(stopped.id);
		await until(paused.view, (v) => !!v?.entries.length);
		await paused.stop(TEST);
		assert.equal((await off.inspect(stopped.target)).task?.phase, "verifying");
		assert.deepEqual(results(paused), []);
		const restored = await f.start();
		const workers = (await restored.instance.server.host.registry(ServerNatives, TEST)).value!.workers;
		const pendingStatus = async (id: string) => (await restored.lookup.inspect({ id }, TEST))!.assessment.nextAction;
		await poll(
			async () => {
				const status = (await restored.lookup.inspect({ id: stopped.target }, TEST))!.progress;
				return status?.phase === "ready" && !status.pending;
			},
			45000,
			"cold delivery",
		);
		for (const item of [archived, locked, switched]) {
			assert.match(await pendingStatus(item.target), /待原分支/);
			assert.equal(workers.generation(item.id), 0, "不应为投递启动 Worker");
		}
		const original = await restored.chat(stopped.id);
		await poll(() => results(original).length === 1);
		assert.deepEqual(results(original)[0].data, { requestId: stopped.target, phase: "ready" });
		await assert.rejects(whenLive(restored.owner.hold(CapabilityResult, { session: stopped.id }, TEST)), {
			code: "forbidden",
		});
		const stale = restored.instance.as({ kind: "worker", session: stopped.id, generation: 9999 });
		const check = await holdIn(stale, ResultAccess, {}, "worker");
		await assert.rejects(check.check(pending[0].event, TEST), { code: "forbidden" });
		const other = await restored.chat(copy.id);
		await until(other.view, (v) => !!v?.entries.length);
		assert.deepEqual(results(other), []);
		assert.equal(await restored.lookup.inspect({ id: archived.target, session: copy.id }, TEST), null);
		const branch = await restored.chat(switched.id, conversation);
		await until(branch.view, (v) => v !== null);
		assert.deepEqual(results(branch), []);
		const back = await holdIn(restored.owner, SessionTree, { session: switched.id }, "owner");
		await back.select({ conversation: 1 }, TEST);
		const previous = await restored.chat(switched.id);
		await poll(() => results(previous).length === 1);
		assert.deepEqual(results(previous)[0].data, { requestId: switched.target, phase: "ready" });
		assert.deepEqual(results(branch), []);
		await restored.change(locked.target, { action: "revoke_text_stats" });
		assert.equal(workers.generation(locked.id), 0);
		const unlock = await holdIn(restored.owner, SessionLock, {}, "owner");
		await unlock.set({ session: locked.id, lock: null }, TEST);
		const unlocked = await restored.chat(locked.id);
		await poll(() => results(unlocked).length === 1);
		assert.deepEqual(results(unlocked)[0].data, { requestId: locked.target, phase: "revoked" });
		await restored.sessions.restore({ id: archived.id }, TEST);
		await poll(
			async () => !(await pendingStatus(archived.target)).includes("待原分支"),
			30000,
			"unarchived delivery",
		);
		const revived = await restored.chat(archived.id);
		await poll(() => results(revived).length === 1);
		assert.deepEqual(results(revived)[0].data, { requestId: archived.target, phase: "ready", count: 5 });
		assert.deepEqual(results(other), []);
	},
);
