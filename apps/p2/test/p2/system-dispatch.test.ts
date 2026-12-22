import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { SessionLock, Sessions } from "../../plugins/sessions/contract.ts";
import { type Change, SystemControl, SystemControlV1 } from "../../plugins/system-team/contract.ts";
import { Dispatcher, limitsFrom } from "../../plugins/system-team/dispatch.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import {
	clearSystemContexts,
	hasSystemContexts,
	type JobOutcome,
	type SystemJob,
} from "../../src/hosts/system-runner.ts";
import { Browser, browserTests } from "./browser.ts";
import { boundIn, holdIn, poll, startFixture, TEST, textsOf, until } from "./helpers.ts";

const plan = { operator: "check scope", developer: "sample", reviewer: "verify" };
function outcome(a: SystemJob): JobOutcome {
	switch (a.role) {
		case "manager":
			return { kind: "plan", plan };
		case "operator":
			return { kind: "scope", applicable: true };
		case "developer":
			return { kind: "sample", sample: "A😀", expected: 2 };
		case "reviewer":
			return { kind: "review", digest: a.artifact!.digest, passed: true, tests: 4 };
	}
}
function setup(
	t: TestContext,
	run: (job: SystemJob, signal: AbortSignal) => Promise<JobOutcome>,
	env: NodeJS.ProcessEnv = {},
) {
	const store = new RequestStore(":memory:", { model: () => true, hasContexts: () => false });
	t.after(() => store.close());
	const control = store.control!;
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const calls: SystemJob[] = [];
	const dispatcher = new Dispatcher(control, {
		limits: limitsFrom(env),
		model: () => "faux/faux-1",
		permitted: () => true,
		async run(job, meter, ctx) {
			calls.push(job);
			meter.reserve(120, 0.05);
			meter.record(100, 0.02);
			const result = await run(job, ctx.abortSignal!);
			return { outcome: result, machine: randomUUID(), tokens: 100, usd: 0.02 };
		},
	});
	let key = 0;
	const request = (project = randomUUID()) =>
		store.prepare(project, {
			key: ++key,
			conversation: 1,
			objective: "Text statistics",
			constraints: [],
			tool: "text_stats",
		}).id;
	const get = (id: string) => control.inspect(id).task!;
	const apply = (target: string, change: Change) => {
		const p = control.preview(actor, { target, expectedRevision: control.inspect(target).revision, change });
		control.confirm(actor, { previewId: p.previewId, operationId: randomUUID() });
	};
	const next = (id: string) => dispatcher.dispatch(id, get(id).revision, BACKGROUND_CONTEXT);
	return { store, control, dispatcher, calls, request, get, apply, next };
}

test("空闲、已有工具和仅评估不调用模型；同一任务唯一租约，全局最多两份，手动不派发", async (t) => {
	const wait = Promise.withResolvers<void>();
	const f = setup(t, async (a) => {
		await wait.promise;
		return outcome(a);
	});
	const assessed = f.store.assess(randomUUID(), {
		key: 1,
		conversation: 1,
		objective: "test",
		constraints: [],
		tool: "text_stats",
		route: "direct",
	});
	await f.dispatcher.pump(TEST);
	assert.equal(f.calls.length, 0);
	assert.equal(f.get(assessed.id).work, undefined);
	const a = f.request(),
		b = f.request(),
		c = f.request();
	const run = f.next(a),
		second = f.next(b);
	await f.dispatcher.dispatch(a, 1, TEST);
	await f.next(c);
	assert.equal(f.calls.length, 2);
	f.apply(a, { action: "takeover" });
	assert.equal(f.get(a).pending, "stop");
	wait.resolve();
	await Promise.all([run, second]);
	assert.equal(f.get(a).work?.plan, undefined);
	assert.equal(f.get(a).pending, undefined);
	assert.equal(f.get(a).control, "manual");
	await f.next(a);
	assert.equal(f.calls.length, 2);
	assert.equal(f.get(b).work?.next, "operator");
	f.apply(a, { action: "return" });
	await f.next(a);
	assert.equal(f.get(a).work?.next, "operator");
	assert.notEqual(f.calls[0].epoch, f.calls[2].epoch);
	assert.equal(f.get(a).work?.tokens, 200);
});

test("复核失败必须由经理协调，最多两轮自动返工，保留历史快照但不继续派发", async (t) => {
	const f = setup(t, async (a) =>
		a.role === "reviewer" ? { kind: "review", passed: false, tests: 4, digest: a.artifact!.digest } : outcome(a),
	);
	const id = f.request();
	await f.dispatcher.pump(TEST);
	const task = f.get(id);
	assert.equal(task.phase, "paused");
	assert.equal(task.work?.reason, "rework");
	assert.equal(f.calls.filter((a) => a.role === "manager").length, 3);
	assert.equal(f.calls.filter((a) => a.role === "reviewer").length, 3);
	assert.equal(new Set(task.work?.artifacts.map((a) => a.digest)).size, 3);
	assert.equal(task.work?.review, undefined);
	assert.equal(task.work?.current, undefined);
});

test("模型预算、上下文预算、执行超时、权限不足或隔离失败均暂停，不无界重试", async (t) => {
	assert.throws(() => limitsFrom({ P2_SYSTEM_MAX_JOBS: "3" }));
	for (const env of [{ P2_SYSTEM_MAX_TOKENS: "110" }, { P2_SYSTEM_MAX_USD: "0.01" }, { P2_SYSTEM_MAX_CALLS: "1" }]) {
		const f = setup(t, async (a) => outcome(a), env);
		const id = f.request();
		await f.dispatcher.pump(TEST);
		assert.equal(f.get(id).phase, "paused");
		assert.equal(f.get(id).work?.reason, "budget");
		assert.ok((f.get(id).work?.calls ?? 0) <= 1);
	}
	const slow = setup(
		t,
		async (a, signal) => {
			await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
			return outcome(a);
		},
		{ P2_SYSTEM_TIMEOUT_MS: "50" },
	);
	const id = slow.request();
	await slow.dispatcher.pump(TEST);
	assert.equal(slow.get(id).work?.reason, "timeout", JSON.stringify(slow.get(id)));
	assert.equal(slow.get(id).work?.plan, undefined);
	const lost = setup(t, async () => {
		throw new Error("private provider response");
	});
	const failed = lost.request();
	await lost.dispatcher.pump(TEST);
	assert.equal(lost.get(failed).phase, "paused");
	assert.doesNotMatch(JSON.stringify(lost.get(failed)), /private provider/);
	const denied = setup(t, async (a) => outcome(a));
	denied.apply("defaults", { action: "edit", id: "developer", tools: ["read"] });
	const blocked = denied.request();
	await denied.dispatcher.pump(TEST);
	assert.equal(denied.get(blocked).phase, "paused");
	assert.ok(!denied.calls.some((j) => j.role === "developer"));
});

test("准备任务分工缺少必需工具时不消耗经理和运维的模型额度", async (t) => {
	const f = setup(t, async (job) => outcome(job));
	f.apply("defaults", { action: "edit", id: "developer", tools: ["read"] });
	const id = f.request();
	await f.dispatcher.pump(TEST);
	assert.deepEqual(
		f.calls.map((job) => job.role),
		[],
	);
	assert.equal(f.get(id).phase, "paused");
	assert.equal(f.get(id).work?.calls, 0);
});

test("交还准备任务时必须重新分配具备必要工具的成员，恢复默认权限不够", async (t) => {
	const f = setup(t, async (job) => outcome(job));
	const id = f.request();
	f.apply("defaults", { action: "edit", id: "reviewer", tools: [] });
	assert.throws(() => f.apply(id, { action: "return" }));
	f.apply("defaults", { action: "edit", id: "reviewer", tools: ["read"] });
	assert.throws(() => f.apply(id, { action: "return" }));
	f.apply(id, { action: "reassign", role: "reviewer", id: "reviewer" });
	f.apply(id, { action: "return" });
	await f.dispatcher.pump(TEST);
	assert.equal(f.get(id).phase, "awaiting_owner");
	assert.equal(f.calls.length, 4);
});

test("清理中断后按原操作号核实目录，不重删、不误报完成或影响新尝试", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "p2-clear-"));
	const path = join(dir, "db.sqlite");
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const folder = (project: string, id: string) => join(dir, "system-runs", project, id);
	let deleted = 0;
	let observable = true;
	let interrupt: "before" | "after" | "none" = "after";
	const policy = {
		model: () => true,
		hasContexts: (project: string, id: string) => (observable ? hasSystemContexts(dir, project, id) : undefined),
		clear(project: string, id: string) {
			if (interrupt === "before") throw new Error("interrupted before removal");
			clearSystemContexts(dir, project, id);
			deleted++;
			if (interrupt === "after") throw new Error("interrupted after removal");
		},
	};
	let store = new RequestStore(path, policy);
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const project = randomUUID();
	const id = store.prepare(project, {
		key: 1,
		conversation: 1,
		objective: "test",
		tool: "text_stats",
		constraints: [],
	}).id;
	const inspect = () => store.control!.inspect(id);
	const preview = (change: Change) => ({
		previewId: store.control!.preview(actor, { target: id, expectedRevision: inspect().revision, change }).previewId,
		operationId: randomUUID(),
	});
	function attempt() {
		const control = store.control!;
		const lease = control.begin(id, inspect().revision, "manager");
		mkdirSync(join(folder(project, id), lease.member, String(lease.epoch)), { recursive: true });
		control.finish(lease, "");
		return lease.epoch;
	}
	function restart() {
		store.close();
		store = new RequestStore(path, policy);
	}
	const first = attempt();
	const earlyReturn = preview({ action: "return" });
	const completed = preview({ action: "clear" });
	assert.throws(() => store.control!.confirm(actor, completed), /interrupted after/);
	assert.equal(existsSync(folder(project, id)), false);
	observable = false;
	assert.throws(() => store.control!.confirm(actor, earlyReturn), /清理结果未知/);
	restart();
	assert.equal(store.control!.receipt(actor, completed.operationId), null);
	assert.deepEqual(inspect().history, []);
	assert.throws(() => preview({ action: "return" }), /清理结果未知/);
	assert.throws(() => preview({ action: "clear" }), /清理结果未知/);
	observable = true;
	restart();
	assert.equal(inspect().task?.work?.clearedThrough, first);
	const receipt = store.control!.receipt(actor, completed.operationId);
	assert.equal(receipt?.action, "clear");
	assert.equal(inspect().task?.work?.clearedThrough, first);
	assert.deepEqual(inspect().history, [receipt]);
	assert.equal(store.control!.receipt({ ...actor, actor: "owner:other" }, completed.operationId), null);
	store.control!.confirm(actor, preview({ action: "return" }));
	const second = attempt();
	assert.deepEqual(store.control!.confirm(actor, completed), receipt);
	assert.ok(existsSync(folder(project, id)));
	interrupt = "before";
	const incomplete = preview({ action: "clear" });
	assert.throws(() => store.control!.confirm(actor, incomplete), /interrupted before/);
	interrupt = "none";
	restart();
	assert.equal(deleted, 1);
	assert.ok(existsSync(folder(project, id)));
	assert.equal(store.control!.receipt(actor, incomplete.operationId), null);
	assert.equal(inspect().task?.work?.clearedThrough, first);
	const retry = preview({ action: "clear" });
	assert.throws(() => store.control!.confirm(actor, { ...retry, operationId: incomplete.operationId }));
	store.control!.confirm(actor, retry);
	restart();
	assert.equal(inspect().task?.work?.clearedThrough, second);
	assert.equal(store.control!.receipt(actor, incomplete.operationId), null);
	assert.equal(inspect().history.filter((r) => r.action === "clear").length, 2);
	assert.equal(deleted, 2);
});

test("停用后恢复权限也不能接受旧产物；已完成复核在改派后作废", async (t) => {
	const ready = Promise.withResolvers<void>(),
		done = Promise.withResolvers<void>();
	const f = setup(t, async (a) => {
		if (a.role === "developer") {
			ready.resolve();
			await done.promise;
		}
		return outcome(a);
	});
	const id = f.request();
	const running = f.dispatcher.pump(TEST);
	await ready.promise;
	f.apply("defaults", { action: "edit", id: "developer", enabled: false });
	f.apply("defaults", { action: "edit", id: "developer", enabled: true });
	done.resolve();
	await running;
	assert.equal(f.get(id).work?.artifacts.length, 0);
	assert.throws(() => f.apply(id, { action: "return" }));
	f.apply(id, { action: "reassign", role: "developer", id: "developer" });
	f.apply(id, { action: "return" });
	await f.dispatcher.pump(TEST);
	assert.equal(f.get(id).phase, "awaiting_owner");
	f.apply(id, { action: "reassign", role: "reviewer", id: "reviewer" });
	assert.equal(f.get(id).work?.review, undefined);
	f.apply(id, { action: "return" });
	await f.dispatcher.pump(TEST);
	assert.equal(f.calls.filter((a) => a.role === "reviewer").length, 2);
	f.apply(id, { action: "takeover" });
	f.apply(id, { action: "note", text: "Changed requirement" });
	f.apply(id, { action: "return" });
	assert.equal(f.get(id).work?.next, "manager");
	assert.equal(f.get(id).work?.current, undefined);
});

test("重启不重放已领取作业，待派工和停机记录分别恢复；重复请求不新增工作", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "p2-dispatch-"));
	const path = join(dir, "db.sqlite");
	let store = new RequestStore(path, { model: () => true });
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const session = randomUUID();
	const requirement = { key: 1, conversation: 1, objective: "Test", constraints: [], tool: "text_stats" };
	const id = store.prepare(session, requirement).id;
	const next = store.prepare(session, { ...requirement, key: 2 }).id;
	assert.equal(store.prepare(session, requirement).id, id);
	assert.throws(() => store.assess(session, requirement));
	const old = store.control!.begin(id, 1, "manager");
	store.close();
	store = new RequestStore(path, { model: () => true });
	assert.equal(store.control!.finish(old, "late"), false);
	assert.equal(store.control!.inspect(id).task?.phase, "paused");
	assert.deepEqual(
		store.control!.queued().map((job) => job.id),
		[next],
	);
});

test("状态查询不把已作废的复核和旧版分工当作当前进度", async (t) => {
	const f = setup(t, async (a) => outcome(a));
	const id = f.request();
	const completed = () =>
		f.control
			.status(f.store.inspect(id)!.assessment)
			.steps.filter((step) => step.phase === "已完成")
			.map((step) => step.role)
			.sort();
	await f.dispatcher.pump(TEST);
	assert.deepEqual(completed(), ["developer", "manager", "operator", "reviewer"]);
	f.apply(id, { action: "reassign", role: "reviewer", id: "reviewer" });
	assert.deepEqual(completed(), ["developer", "manager", "operator"]);
	f.apply(id, { action: "reassign", role: "developer", id: "developer" });
	assert.deepEqual(completed(), ["manager", "operator"]);
	f.apply(id, { action: "takeover" });
	f.apply(id, { action: "note", text: "换一套样例" });
	assert.deepEqual(completed(), []);
	f.apply(id, { action: "return" });
	await f.next(id);
	assert.deepEqual(completed(), ["manager"]);
});

test("改派下一阶段不能跳过开发；更新目标后新快照绑定新版，清理保留复核", async (t) => {
	const f = setup(t, async (a) => outcome(a));
	const id = f.request();
	f.apply(id, { action: "reassign", role: "reviewer", id: "reviewer" });
	f.apply(id, { action: "return" });
	await f.dispatcher.pump(TEST);
	assert.equal(f.get(id).phase, "awaiting_owner");
	const prior = f.get(id).work!;
	f.apply(id, { action: "takeover" });
	f.apply(id, { action: "note", text: "保留换行" });
	f.apply(id, { action: "return" });
	await f.dispatcher.pump(TEST);
	const work = f.get(id).work!;
	assert.notEqual(work.current, prior.current);
	assert.equal(work.artifacts.at(-1)?.version, 2);
	assert.equal(new Set(f.calls.map((j) => j.attempt)).size, f.calls.length);
	assert.match(f.calls.at(-1)!.input, /保留换行/);
	f.apply(id, { action: "clear" });
	assert.equal(f.get(id).phase, "awaiting_owner");
	assert.deepEqual(f.get(id).work?.review, work.review);
});

test("模型请求未结算时重启保留预算，申请动作与评估不能相互升级", async (t) => {
	const store = new RequestStore(":memory:", { model: () => true });
	t.after(() => store.close());
	const c = store.control!;
	const input = { key: 1, conversation: 1, objective: "Count", constraints: [], tool: "text_stats" };
	const project = randomUUID();
	store.assess(project, input);
	assert.throws(() => store.prepare(project, input));
	const id = store.prepare(project, { ...input, key: 2 }).id;
	const dispatcher = new Dispatcher(c, {
		limits: limitsFrom({ P2_SYSTEM_MAX_CALLS: "1" }),
		model: () => "faux/faux-1",
		permitted: () => true,
		async run(_job, meter) {
			meter.reserve(300, 0.03);
			throw new Error("failed after sending");
		},
	});
	await dispatcher.pump(TEST);
	const work = c.inspect(id).task!.work!;
	assert.equal(work.calls, 1);
	assert.equal(work.tokens, 300);
	assert.equal(work.usd, 0.03);
});

const image = process.env.P2_TEST_SYSTEM_IMAGE;
test("保护实例重启后无需新申请或打开页面就自动派发等待任务", { skip: !image, timeout: 100000 }, async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "p2-dispatch-restart-"));
	const old = { P2_SYSTEM_TEAM: process.env.P2_SYSTEM_TEAM, P2_SYSTEM_IMAGE: process.env.P2_SYSTEM_IMAGE };
	process.env.P2_SYSTEM_TEAM = "protected";
	process.env.P2_SYSTEM_IMAGE = image;
	t.after(() => {
		for (const [name, value] of Object.entries(old))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		rmSync(dataDir, { recursive: true, force: true });
	});
	const first = await startFixture({ dataDir });
	const { id: session, main } = await (async () => {
		try {
			const sessions = await holdIn(first.browser(), Sessions, {}, "owner");
			return await sessions.create({ cwd: "~" }, TEST);
		} finally {
			await first.close();
		}
	})();
	const store = new RequestStore(join(dataDir, "capability-requests.sqlite"), { model: () => true });
	const input = { key: 1, conversation: main, objective: "检查文本统计", constraints: [], tool: "text_stats" };
	const id = store.prepare(session, input).id;
	const interrupted = store.prepare(session, { ...input, key: 2 }).id;
	store.control!.begin(interrupted, 1, "manager");
	store.close();
	const restarted = await startFixture({ dataDir });
	try {
		await poll(async () => existsSync(join(dataDir, "system-runs", session, id)), 20000);
		const control = await holdIn(restarted.browser(), SystemControl, {}, "owner");
		const inspect = async (target: string) => (await control.inspect({ target }, TEST)).task!;
		await poll(async () => (await inspect(id)).phase === "awaiting_owner", 50000);
		assert.equal((await inspect(id)).work?.calls, 4);
		assert.equal((await inspect(interrupted)).phase, "paused");
		assert.equal((await inspect(interrupted)).work?.calls, 0);
	} finally {
		await restarted.close();
	}
});

test(
	"真实受保护主会话自动派工，开发中换人，复核接管交还，页面更新到等待确认，清理不删除证据",
	{ skip: !image || !browserTests, timeout: 180000 },
	async (t) => {
		const old = { P2_SYSTEM_TEAM: process.env.P2_SYSTEM_TEAM, P2_SYSTEM_IMAGE: process.env.P2_SYSTEM_IMAGE };
		process.env.P2_SYSTEM_TEAM = "protected";
		process.env.P2_SYSTEM_IMAGE = image;
		t.after(() => {
			for (const [name, value] of Object.entries(old))
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
		});
		const f = await startFixture({ web: true });
		t.after(() => f.close());
		const owner = f.browser();
		const control = await holdIn(owner, SystemControl, {}, "owner");
		const inspect = async (target: string) => (await control.inspect({ target }, TEST)).task!;
		const apply = async (target: string, change: Change) => {
			const current = await control.inspect({ target }, TEST);
			const p = await control.preview({ target, expectedRevision: current.revision, change }, TEST);
			await control.confirm({ previewId: p.previewId, operationId: randomUUID() }, TEST);
		};
		await apply("defaults", {
			action: "add",
			role: "developer",
			name: "Dev B",
			prompt: "private developer guidance",
		});
		const b = (await control.inspect({ target: "defaults" }, TEST)).team.members.at(-1)!;
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create({ cwd: "~" }, TEST);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const ask = async (text: string) => {
			await chat.send({ text, requestId: randomUUID() }, TEST);
			const v = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
			const tool = v?.entries.flatMap((e) => e.model ?? []).findLast((m) => m.role === "toolResult");
			assert.ok(tool && !tool.isError, tool?.role === "toolResult" ? JSON.stringify(tool.content) : "no result");
			return JSON.stringify(tool.content);
		};
		const result = await ask(
			'request_capability {"action":"prepare","objective":"以后支持文本统计","constraints":["仅本会话"],"tool":"text_stats"}',
		);
		const id = result.match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		const wait = async (predicate: (task: Awaited<ReturnType<typeof inspect>>) => boolean) => {
			try {
				await poll(async () => predicate(await inspect(id)), 50000);
			} catch {
				assert.fail(JSON.stringify(await inspect(id)));
			}
		};
		await wait((task) => task.active?.role === "developer");
		const first = (await inspect(id)).active!;
		await apply(id, { action: "reassign", role: "developer", id: b.id });
		await wait((task) => !task.pending);
		assert.equal((await inspect(id)).work?.artifacts.length, 0);
		await apply(id, { action: "return" });
		await wait((task) => task.active?.role === "developer" && task.active.id === b.id);
		assert.notEqual(first.epoch, (await inspect(id)).active?.epoch);
		await wait((task) => task.active?.role === "reviewer");
		await apply(id, { action: "takeover" });
		await wait((task) => !task.pending);
		assert.equal((await inspect(id)).control, "manual");
		assert.equal((await inspect(id)).work?.review, undefined);
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.signIn(f.owner);
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
		await browser.click("[data-testid=capability-result]");
		await browser.wait(`document.querySelector('[data-testid=system-progress]')`);
		await apply(id, { action: "return" });
		await wait((task) => task.phase === "awaiting_owner");
		await browser.wait(
			`document.querySelector('[data-testid=system-progress]')?.textContent.includes('Awaiting your decision')`,
		);
		const legacy = await boundIn(f.browser(), SystemControlV1, {}, "owner");
		const previous = await legacy.inspect({ target: id }, TEST);
		assert.equal(previous.task?.phase, "paused");
		assert.ok(previous.task && !("work" in previous.task));
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			const text = await browser.evaluate<string>(
				`document.querySelector('[data-testid=capability-details]').textContent`,
			);
			assert.doesNotMatch(text, /Assessment only|No assignment|private developer guidance/);
			assert.match(text, /Checks: 4/);
			assert.match(text, /Dev B/);
			assert.equal(
				await browser.evaluate(
					`document.querySelector('.system-controls').scrollWidth<=document.querySelector('.system-controls').clientWidth`,
				),
				true,
			);
		}
		const task = await inspect(id);
		const work = task.work!;
		assert.equal(work.artifacts.at(-1)?.memberId, b.id);
		assert.equal(work.review?.digest, work.current);
		assert.notEqual(work.review?.memberId, b.id);
		assert.ok(work.tokens > 0);
		assert.equal(work.calls, 4);
		const completed = work.history.filter((h) => h.state === "completed");
		assert.deepEqual(
			completed.map((a) => a.role),
			["manager", "operator", "developer", "reviewer"],
		);
		assert.equal(new Set(completed.map((a) => a.machine)).size, 4);
		const status = await ask(`request_capability {"action":"status","id":"${id}"}`);
		assert.match(status, /等待.*确认/);
		assert.match(status, /Dev B/);
		assert.doesNotMatch(status, /private developer guidance|previewId|operationId/);
		const path = join(f.dataDir, "system-runs", session, id);
		assert.ok(existsSync(path));
		await apply(id, { action: "clear" });
		assert.ok(!existsSync(path));
		const cleared = await inspect(id);
		assert.deepEqual(cleared.work?.artifacts, work.artifacts);
		assert.equal(cleared.phase, "awaiting_owner");
		assert.equal(sessions.sessions.value.length, 1);
		const again = await ask('request_capability {"action":"prepare","objective":"统计文本","tool":"text_stats"}');
		const other = again.match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(other);
		const locks = await holdIn(owner, SessionLock, {}, "owner");
		await locks.set({ session, lock: { mcp: [], projectMcp: false, instructions: false, capabilities: [] } }, TEST);
		await poll(async () => (await inspect(other)).phase === "paused");
		assert.equal((await inspect(other)).work?.review, undefined);
	},
);
