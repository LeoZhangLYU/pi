import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type TestContext, test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { SessionLock, Sessions } from "../../plugins/sessions/contract.ts";
import { matchesApproval } from "../../plugins/system-team/approval.ts";
import { initialWork } from "../../plugins/system-team/context.ts";
import {
	CapabilityLookup,
	DraftSchema,
	SystemControl,
	SystemControlV1,
	SystemControlV2,
} from "../../plugins/system-team/contract.ts";
import { type Change, ChangeSchema, type Task } from "../../plugins/system-team/control-contract.ts";
import { Dispatcher, limitsFrom } from "../../plugins/system-team/dispatch.ts";
import { assigned, changeTask, initialTeam } from "../../plugins/system-team/roster.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { SessionTree } from "../../plugins/tree/contract.ts";
import { type JobOutcome, type SystemJob, snapshotDigest } from "../../src/hosts/system-runner.ts";
import type { HeldIn } from "../../src/runtime/refs.ts";
import { Browser, browserTests } from "./browser.ts";
import { boundIn, holdIn, poll, startFixture, TEST, textsOf, until } from "./helpers.ts";

const change = compile(ChangeSchema);

test("only the fixed text-statistics grant and revoke actions cross the Owner control contract", () => {
	assert.equal(change.check({ action: "grant_text_stats" }), true);
	assert.equal(change.check({ action: "revoke_text_stats" }), true);
	assert.equal(change.check({ action: "run", command: "rm -rf /" }), false);
	assert.equal(change.check({ action: "install", package: "word-count" }), false);
	assert.equal(change.check({ action: "grant_text_stats", package: "other" }), false);
});

function reviewedTask(): Task {
	const team = initialTeam();
	const id = crypto.randomUUID();
	const projectId = crypto.randomUUID();
	const binding = {
		taskId: id,
		projectId,
		conversation: 1,
		version: 1,
		memberId: "developer",
		attempt: 4,
		sample: "A😀",
		expected: 2,
	};
	const digest = snapshotDigest(binding);
	return {
		id,
		revision: 12,
		epoch: 5,
		teamRevision: team.revision,
		phase: "awaiting_owner",
		control: "auto",
		note: "",
		checkpoint: "",
		slots: assigned(team),
		work: {
			...initialWork(projectId, { objective: "Count code points", constraints: [], conversation: 1 }),
			next: "reviewer",
			attempt: 5,
			artifacts: [{ ...binding, digest }],
			current: digest,
			review: { memberId: "reviewer", attempt: 5, digest, passed: true, tests: 4 },
		},
	};
}

test("grant_text_stats needs the current independent review and previews a pending approval", () => {
	const task = reviewedTask();
	const team = initialTeam();
	const granted = changeTask(task, team, { action: "grant_text_stats" }, () => true);
	assert.equal(granted.phase, "verifying");
	assert.equal(granted.work?.current, task.work?.current);
	assert.equal(granted.work?.review?.digest, task.work?.review?.digest);
	for (const invalid of [
		{ ...task, phase: "paused" as const },
		{ ...task, work: { ...task.work!, review: undefined } },
		{ ...task, work: { ...task.work!, current: "f".repeat(64) } },
		{ ...task, work: { ...task.work!, review: { ...task.work!.review!, passed: false } } },
		{ ...task, work: { ...task.work!, review: { ...task.work!.review!, memberId: "developer" } } },
	]) {
		assert.throws(() => changeTask(invalid, team, { action: "grant_text_stats" } satisfies Change, () => true));
	}
});

function outcome(job: SystemJob): JobOutcome {
	switch (job.role) {
		case "manager":
			return { kind: "plan", plan: { operator: "check", developer: "sample", reviewer: "verify" } };
		case "operator":
			return { kind: "scope", applicable: true };
		case "developer":
			return { kind: "sample", sample: "A😀", expected: 2 };
		case "reviewer":
			return { kind: "review", passed: true, tests: 4, digest: job.artifact!.digest };
	}
}

function taskFixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "p2-approval-"));
	const path = join(dir, "capability-requests.sqlite");
	let permitted = true;
	let now = Date.now();
	const open = () =>
		new RequestStore(path, {
			model: () => true,
			canGrant: () => permitted,
			canUse: (id, conversation) => permitted && id === session && conversation <= 2,
			now: () => now,
		});
	let store = open();
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const session = randomUUID();
	const id = store.prepare(session, {
		key: 1,
		conversation: 1,
		objective: "Count Unicode code points",
		constraints: ["Only this session"],
		tool: "text_stats",
	}).id;
	const dispatcher = new Dispatcher(store.control!, {
		limits: limitsFrom(),
		model: () => "faux/faux-1",
		permitted: () => true,
		async run(job, meter) {
			meter.reserve(100, 0);
			meter.record(40, 0);
			return { outcome: outcome(job), machine: job.role };
		},
	});
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const preview = (
		action: "grant_text_stats" | "revoke_text_stats" | "reject_text_stats" | "cancel" | "takeover" | "return",
	) =>
		store.control!.preview(actor, {
			target: id,
			expectedRevision: store.control!.inspect(id).revision,
			change: { action },
		});
	const confirm = (previewId: string, operationId = randomUUID()) =>
		store.control!.confirm(actor, { previewId, operationId });
	return {
		get control() {
			return store.control!;
		},
		session,
		id,
		dispatcher,
		actor,
		preview,
		confirm,
		restart() {
			store.close();
			store = open();
		},
		allow(value: boolean) {
			permitted = value;
		},
		expire() {
			now += 600001;
		},
	};
}

test("确认回复丢失和重启只保留一个待核验意图，核验完成才开放，撤销后旧操作失效", async (t) => {
	const f = taskFixture(t);
	await f.dispatcher.pump(BACKGROUND_CONTEXT);
	const p = f.preview("grant_text_stats");
	const op = randomUUID();
	const duplicate = f.preview("grant_text_stats");
	const digest = f.control.inspect(f.id).task!.work!.current!;
	assert.match(JSON.stringify(p), new RegExp(digest));
	assert.match(JSON.stringify(p), new RegExp(f.session));
	f.confirm(p.previewId, op);
	assert.throws(() => f.confirm(duplicate.previewId));
	f.restart();
	const receipt = f.control.receipt(f.actor, op);
	assert.ok(receipt);
	assert.deepEqual(f.confirm(p.previewId, op), receipt);
	const jobs = f.control.verifications();
	assert.equal(jobs.length, 1);
	const [job] = jobs;
	assert.equal(job.operation, op);
	assert.equal(job.artifactDigest, digest);
	assert.equal(job.reviewer, "reviewer");
	assert.deepEqual(job.permissions, ["main", "top-level"]);
	assert.equal(f.control.allowed(f.session, 1), false);
	assert.equal(f.control.verified(job, 2), true);
	assert.equal(f.control.verified(job, 2), false);
	f.restart();
	f.expire();
	assert.equal(f.control.inspect(f.id).task?.phase, "ready");
	assert.equal(f.control.allowed(f.session, 2), true);
	assert.equal(f.control.allowed(f.session, 3), false);
	assert.equal(f.control.allowed(randomUUID(), 1), false);
	f.allow(false);
	assert.equal(f.control.allowed(f.session, 1), false);
	f.allow(true);
	assert.throws(() => f.preview("cancel"));
	f.confirm(f.preview("revoke_text_stats").previewId);
	f.restart();
	assert.deepEqual(f.confirm(p.previewId, op), receipt);
	assert.equal(f.control.allowed(f.session, 1), false);
	assert.equal(f.control.inspect(f.id).task?.phase, "revoked");
});

test("旧契约、模型草案和已过期或来源失效的预览不能授权，拒绝申请不发许可", async (t) => {
	assert.equal(compile(DraftSchema).check({ target: randomUUID(), action: "grant_text_stats" }), false);
	const f = taskFixture(t);
	await f.dispatcher.pump(BACKGROUND_CONTEXT);
	const one = f.preview("grant_text_stats");
	f.expire();
	assert.throws(() => f.confirm(one.previewId));
	const two = f.preview("grant_text_stats");
	f.allow(false);
	assert.throws(() => f.confirm(two.previewId));
	f.allow(true);
	f.confirm(f.preview("reject_text_stats").previewId);
	assert.throws(() => f.confirm(two.previewId));
	assert.equal(f.control.inspect(f.id).task?.phase, "rejected");
	assert.equal(f.control.allowed(f.session, 1), false);
});

test("未核验的许可绑定复核、依赖、权限和内容，失败或未知结果暂停，接管后拒绝迟到成功", async (t) => {
	for (const mode of ["wrong", "unknown", "takeover", "expired", "removed", "revoked", "cancelled"]) {
		const f = taskFixture(t);
		await f.dispatcher.pump(BACKGROUND_CONTEXT);
		f.confirm(f.preview("grant_text_stats").previewId);
		const [job] = f.control.verifications();
		const task = f.control.inspect(f.id).task!;
		assert.equal(matchesApproval(job, task), true);
		assert.equal(matchesApproval({ ...job, permissions: ["main", "main"] }, task), false);
		assert.equal(matchesApproval({ ...job, dependencies: [] }, task), false);
		assert.equal(matchesApproval(job, { ...task, note: "新范围" }), false);
		assert.equal(matchesApproval(job, { ...task, work: { ...task.work!, review: undefined } }), false);
		assert.equal(
			matchesApproval(job, {
				...task,
				work: { ...task.work!, artifacts: [{ ...task.work!.artifacts[0], sample: "改动" }] },
			}),
			false,
		);
		if (mode === "takeover") f.confirm(f.preview("takeover").previewId);
		if (mode === "revoked") f.confirm(f.preview("revoke_text_stats").previewId);
		if (mode === "cancelled") f.confirm(f.preview("cancel").previewId);
		if (mode === "expired") f.expire();
		if (mode === "removed") f.control.removeMissingSessions(new Set());
		f.control.verified(job, mode === "wrong" ? 3 : mode === "unknown" ? undefined : 2);
		f.restart();
		assert.equal(f.control.allowed(f.session, 1), false);
		assert.equal(f.control.verifications().length, 0);
		assert.equal(f.control.verified(job, 2), false);
		const after = f.control.inspect(f.id).task!;
		assert.equal(
			after.phase,
			mode === "removed" || mode === "revoked" ? "revoked" : mode === "cancelled" ? "cancelled" : "paused",
		);
		if (mode === "wrong" || mode === "unknown") assert.ok(after.work?.reason);
	}
});

test("接管后再次批准相同版本，旧核验不能再启动或提交结果", async (t) => {
	const f = taskFixture(t);
	await f.dispatcher.pump(BACKGROUND_CONTEXT);
	f.confirm(f.preview("grant_text_stats").previewId);
	const [old] = f.control.verifications();
	f.confirm(f.preview("takeover").previewId);
	f.confirm(f.preview("return").previewId);
	f.confirm(f.preview("grant_text_stats").previewId);
	const [current] = f.control.verifications();
	assert.notEqual(current.operation, old.operation);
	assert.equal(f.control.canVerify(old), false);
	assert.equal(f.control.verified(old, 2), false);
	assert.equal(f.control.canVerify(current), true);
	assert.equal(f.control.verified(current, 2), true);
	assert.equal(f.control.canVerify(current), false);
});

test("重启后核验期限已过，目录变化不会将超时误报为所有者撤销", async (t) => {
	const f = taskFixture(t);
	await f.dispatcher.pump(BACKGROUND_CONTEXT);
	f.confirm(f.preview("grant_text_stats").previewId);
	const [pending] = f.control.verifications();
	f.expire();
	f.restart();
	f.control.removeMissingSessions(new Set([f.session]));
	assert.equal(f.control.verified(pending, 2), false);
	const task = f.control.inspect(f.id).task!;
	assert.equal(task.phase, "paused");
	assert.equal(task.work?.reason, "timeout");
	assert.equal(f.control.allowed(f.session, 1), false);
	assert.deepEqual(f.control.verifications(), []);
});

test("收窄复核员权限立即撤销已启用许可，恢复权限和重启不会复活旧批准", async (t) => {
	const f = taskFixture(t);
	await f.dispatcher.pump(BACKGROUND_CONTEXT);
	f.confirm(f.preview("grant_text_stats").previewId);
	const [job] = f.control.verifications();
	assert.equal(f.control.verified(job, 2), true);
	assert.equal(f.control.allowed(f.session, 1), true);
	for (const tools of [[], ["read"]] satisfies "read"[][]) {
		const p = f.control.preview(f.actor, {
			target: "defaults",
			expectedRevision: f.control.inspect("defaults").revision,
			change: { action: "edit", id: "reviewer", tools },
		});
		if (!tools.length) assert.deepEqual(p.affected, [f.id]);
		f.confirm(p.previewId);
		assert.equal(f.control.allowed(f.session, 1), false);
	}
	f.restart();
	assert.equal(f.control.inspect(f.id).task?.phase, "paused");
	assert.equal(f.control.allowed(f.session, 1), false);
	assert.equal(f.control.verified(job, 2), false);
	assert.throws(() => f.preview("grant_text_stats"));
});

async function askIn(target: HeldIn<typeof Chat, "participant">, text: string) {
	const before = target.view.value?.entries.at(-1)?.id ?? 0;
	await target.send({ text, requestId: randomUUID() }, TEST);
	const view = await until(target.view, (current) => textsOf(current).includes(`Echo: ${text}`));
	return view?.entries
		.filter((entry) => entry.id > before)
		.flatMap((entry) => entry.model ?? [])
		.findLast((message) => message.role === "toolResult");
}

function protect(t: TestContext) {
	const previous = { P2_SYSTEM_TEAM: process.env.P2_SYSTEM_TEAM, P2_SYSTEM_IMAGE: process.env.P2_SYSTEM_IMAGE };
	process.env.P2_SYSTEM_TEAM = "protected";
	process.env.P2_SYSTEM_IMAGE = process.env.P2_TEST_SYSTEM_IMAGE;
	t.after(() => {
		for (const [key, value] of Object.entries(previous))
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
	});
}

test(
	"保护模式下只在 Owner 授权并完成固定样例后提供文本统计，其他会话不可调用",
	{
		skip: !process.env.P2_TEST_SYSTEM_IMAGE || !browserTests,
		timeout: 150000,
	},
	async (t) => {
		protect(t);
		const fixture = await startFixture({ web: true });
		t.after(() => fixture.close());
		const owner = fixture.browser();
		const control = await holdIn(owner, SystemControl, {}, "owner");
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const created = await sessions.create({ cwd: "~" }, TEST);
		const chat = await holdIn(owner, Chat, { session: created.id, conversation: created.main }, "participant");
		const ask = (text: string) => askIn(chat, text);
		const absent = await ask('text_stats {"text":"未批准"}');
		assert.ok(absent?.isError);
		const request = await ask(
			'request_capability {"action":"prepare","objective":"只统计文本码点","constraints":["仅本会话"],"tool":"text_stats"}',
		);
		assert.ok(request && !request.isError);
		const requestId = JSON.stringify(request.content).match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(requestId);
		const current = async () => (await control.inspect({ target: requestId }, TEST)).task!;
		await poll(async () => (await current()).phase === "awaiting_owner", 50000);
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.signIn(fixture.owner);
		const click = async (name: string) => {
			const sel = `[data-testid=system-${name}]`;
			await browser.wait(`document.querySelector('${sel}')`);
			await browser.evaluate(`document.querySelector('${sel}').scrollIntoView({block:"center"})`);
			await browser.click(sel);
		};
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${created.id}`);
		await browser.wait(`document.querySelector('[data-testid=capability-result]')`);
		await browser.evaluate(
			`document.querySelector('[data-testid=capability-result]').scrollIntoView({block:'center'})`,
		);
		await browser.click("[data-testid=capability-result]");
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await click("grant_text_stats");
			await browser.wait(
				`document.querySelector('[data-testid=system-preview]')?.textContent.includes('${created.id}')`,
			);
			const preview = await browser.evaluate<string>(
				`document.querySelector('[data-testid=system-preview]').textContent`,
			);
			assert.ok(preview.includes((await current()).work!.current!));
			assert.match(preview, /text_stats:v1/);
			assert.equal(
				await browser.evaluate(
					`document.querySelector('[data-testid=system-preview]').scrollWidth<=document.querySelector('[data-testid=system-preview]').clientWidth`,
				),
				true,
			);
			if (width === 390) {
				await click("dismiss");
				assert.equal((await current()).phase, "awaiting_owner");
			} else await click("confirm");
		}
		await poll(async () => ["ready", "paused", "revoked"].includes((await current()).phase), 35000, "activation");
		assert.equal((await current()).phase, "ready", (await current()).work?.reason);
		for (const api of [
			await boundIn(fixture.browser(), SystemControlV1, {}, "owner"),
			await boundIn(fixture.browser(), SystemControlV2, {}, "owner"),
		]) {
			const view: { task?: { phase: string }; history: unknown[] } = await api.inspect({ target: requestId }, TEST);
			assert.equal(view.task?.phase, "paused");
			assert.equal(view.history.length, 0);
		}
		const sample = await ask('text_stats {"text":"中🙂"}');
		assert.ok(sample && !sample.isError, sample ? JSON.stringify(sample.content) : "missing result");
		assert.deepEqual(sample.content, [{ type: "text", text: "Code points: 2" }]);
		assert.equal((await current()).phase, "ready");
		const normal = await ask('text_stats {"text":"é\\n"}');
		assert.ok(normal && !normal.isError, normal ? JSON.stringify(normal.content) : "missing result");
		assert.deepEqual(normal.content, [{ type: "text", text: "Code points: 3" }]);
		const other = await sessions.create({ cwd: "~" }, TEST);
		const otherChat = await holdIn(owner, Chat, { session: other.id, conversation: other.main }, "participant");
		const denied = await askIn(otherChat, 'text_stats {"text":"中🙂"}');
		assert.ok(denied?.isError, denied ? JSON.stringify(denied.content) : "missing cross-session result");
		const locks = await holdIn(owner, SessionLock, {}, "owner");
		const lock = { mcp: [], projectMcp: false, instructions: false, capabilities: [] };
		const progress = () =>
			browser.evaluate<string>(`document.querySelector('[data-testid=system-progress]')?.textContent`);
		await locks.set({ session: created.id, lock }, TEST);
		assert.ok((await ask('text_stats {"text":"locked"}'))?.isError);
		await poll(async () => /暂停使用|Access suspended/.test(await progress()));
		await locks.set({ session: created.id, lock: null }, TEST);
		await poll(async () => /已启用|Ready/.test(await progress()));
		assert.deepEqual((await ask('text_stats {"text":"解锁"}'))?.content, [{ type: "text", text: "Code points: 2" }]);
		await locks.set({ session: created.id, lock }, TEST);
		await poll(async () => /暂停使用|Access suspended/.test(await progress()));
		await click("revoke_text_stats");
		await click("confirm");
		await poll(async () => (await current()).phase === "revoked");
		await locks.set({ session: created.id, lock: null }, TEST);
		assert.ok((await ask('text_stats {"text":"撤销后"}'))?.isError);
	},
);

test(
	"确认已落库但尚未核验时重启，只补做原会话固定核验，不重放批准或角色作业",
	{ skip: !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 120000 },
	async (t) => {
		protect(t);
		const dataDir = mkdtempSync(join(tmpdir(), "p2-pending-approval-"));
		t.after(() => rmSync(dataDir, { recursive: true, force: true }));
		const before = await startFixture({ dataDir });
		let target: string;
		let session: string;
		try {
			const client = before.browser();
			const sessions = await holdIn(client, Sessions, {}, "owner");
			session = (await sessions.create({ cwd: "~" }, TEST)).id;
			const chat = await holdIn(client, Chat, { session, conversation: 1 }, "participant");
			const request = await askIn(
				chat,
				'request_capability {"action":"prepare","objective":"按码点统计","tool":"text_stats"}',
			);
			assert.ok(request && !request.isError);
			const id = JSON.stringify(request.content).match(/[a-f0-9-]{36}/)?.[0];
			assert.ok(id);
			target = id;
			const admin = await holdIn(client, SystemControl, {}, "owner");
			await poll(async () => (await admin.inspect({ target }, TEST)).task?.phase === "awaiting_owner", 50000);
		} finally {
			await before.close();
		}
		// 仅在临时 Server 关闭后写入确认事务，模拟提交后、启动核验前退出。
		const pending = new RequestStore(join(dataDir, "capability-requests.sqlite"), {
			model: () => true,
			canGrant: () => true,
		});
		const operationId = randomUUID();
		try {
			const control = pending.control!;
			const owner = { actor: "owner:local", connection: new AbortController().signal };
			const { previewId } = control.preview(owner, {
				target,
				expectedRevision: control.inspect(target).revision,
				change: { action: "grant_text_stats" },
			});
			control.confirm(owner, { previewId, operationId });
			assert.equal(control.inspect(target).task?.phase, "verifying");
		} finally {
			pending.close();
		}
		const after = await startFixture({ dataDir });
		try {
			const client = after.browser();
			const admin = await holdIn(client, SystemControl, {}, "owner");
			const inspect = () => admin.inspect({ target }, TEST);
			await poll(async () => (await inspect()).task?.phase !== "verifying", 35000);
			const { task, history } = await inspect();
			assert.equal(task?.phase, "ready", task?.work?.reason);
			assert.equal(task?.work?.calls, 4);
			assert.deepEqual(
				history.map((r) => r.operationId),
				[operationId],
			);
			const clear = await admin.preview(
				{ target, expectedRevision: task.revision, change: { action: "clear" } },
				TEST,
			);
			const clearId = randomUUID();
			const cleared = await admin.confirm({ previewId: clear.previewId, operationId: clearId }, TEST);
			assert.deepEqual(await admin.receipt({ operationId: clearId }, TEST), cleared);
			const state = (await inspect()).task!;
			assert.equal(state.phase, "ready");
			assert.equal(state.work?.clearedThrough, task.work?.attempt);
			assert.deepEqual(state.work?.review, task.work?.review);
			assert.equal(state.work?.calls, 4);
			const chat = await holdIn(client, Chat, { session, conversation: 1 }, "participant");
			assert.deepEqual((await askIn(chat, 'text_stats {"text":"中🙂"}'))?.content, [
				{ type: "text", text: "Code points: 2" },
			]);
		} finally {
			await after.close();
		}
	},
);

test(
	"许可跨保护实例重启保留，顶层分支可用，克隆会话不继承",
	{ skip: !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 150000 },
	async (t) => {
		protect(t);
		const dataDir = mkdtempSync(join(tmpdir(), "p2-grant-restart-"));
		let fixture = await startFixture({ dataDir });
		t.after(async () => {
			await fixture.close();
			rmSync(dataDir, { recursive: true, force: true });
		});
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id } = await sessions.create({ cwd: "~" }, TEST);
		const chat = await holdIn(owner, Chat, { session: id, conversation: 1 }, "participant");
		const request = await askIn(
			chat,
			'request_capability {"action":"prepare","objective":"统计文本","constraints":[],"tool":"text_stats"}',
		);
		assert.ok(request && !request.isError);
		const target = JSON.stringify(request.content).match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(target);
		const control = await holdIn(owner, SystemControl, {}, "owner");
		const current = () => control.inspect({ target }, TEST);
		await poll(async () => (await current()).task?.phase === "awaiting_owner", 50000);
		const { previewId } = await control.preview(
			{ target, expectedRevision: (await current()).revision, change: { action: "grant_text_stats" } },
			TEST,
		);
		for (const legacy of [
			await boundIn(owner, SystemControlV1, {}, "owner"),
			await boundIn(owner, SystemControlV2, {}, "owner"),
		]) {
			const operationId = randomUUID();
			await assert.rejects(legacy.confirm({ previewId, operationId }, TEST));
			assert.equal(await control.receipt({ operationId }, TEST), null);
			assert.equal((await current()).task?.phase, "awaiting_owner");
		}
		await control.confirm({ previewId, operationId: randomUUID() }, TEST);
		await poll(async () => (await current()).task?.phase === "ready", 35000);
		await fixture.close();
		fixture = await startFixture({ dataDir });
		const client = fixture.browser();
		const root = await holdIn(client, Chat, { session: id, conversation: 1 }, "participant");
		const resumed = await askIn(root, 'text_stats {"text":"重启🙂"}');
		assert.deepEqual(resumed?.content, [{ type: "text", text: "Code points: 3" }]);
		const list = await holdIn(client, Sessions, {}, "owner");
		const tree = await holdIn(client, SessionTree, { session: id }, "owner");
		const last = (await tree.tree(TEST)).nodes.findLast((node) => node.role === "user")!;
		const { conversation } = await tree.navigate({ entry: last.entry }, TEST);
		assert.notEqual(conversation, 1);
		await until(list.sessions, (rows) => rows.find((row) => row.id === id)?.main === conversation);
		const branch = await holdIn(client, Chat, { session: id, conversation }, "participant");
		const counted = await askIn(branch, 'text_stats {"text":"分支"}');
		assert.deepEqual(counted?.content, [{ type: "text", text: "Code points: 2" }]);
		const copy = await list.clone({ id }, TEST);
		const copyTree = await holdIn(client, SessionTree, { session: copy.id }, "owner");
		const main = (await copyTree.tree(TEST)).main;
		assert.equal(main, conversation);
		const cloned = await holdIn(client, Chat, { session: copy.id, conversation: main }, "participant");
		assert.ok((await askIn(cloned, 'text_stats {"text":"副本"}'))?.isError);

		const lookup = await holdIn(client, CapabilityLookup, {}, "owner");
		const status = async () => (await lookup.inspect({ id: target, session: id }, TEST))!.assessment;
		assert.equal((await status()).phase, "available");
		await list.archive({ id }, TEST);
		assert.equal((await status()).phase, "unconfirmed");
		assert.match((await status()).summary, /暂停使用/);
		await list.restore({ id }, TEST);
		assert.equal((await status()).phase, "available");
		await until(branch.state, (state) => state.kind === "live");
		const restored = await askIn(branch, 'text_stats {"text":"恢复分支"}');
		assert.deepEqual(restored?.content, [{ type: "text", text: "Code points: 4" }]);

		const admin = await holdIn(client, SystemControl, {}, "owner");
		const revoke = await admin.preview(
			{
				target,
				expectedRevision: (await admin.inspect({ target }, TEST)).revision,
				change: { action: "revoke_text_stats" },
			},
			TEST,
		);
		await admin.confirm({ previewId: revoke.previewId, operationId: randomUUID() }, TEST);
		await fixture.close();
		fixture = await startFixture({ dataDir });
		const reopened = await holdIn(fixture.browser(), Chat, { session: id, conversation }, "participant");
		assert.ok((await askIn(reopened, 'text_stats {"text":"撤销后重启"}'))?.isError);
	},
);
