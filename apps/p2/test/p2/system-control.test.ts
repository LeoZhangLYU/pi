import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { type Change, SystemControl } from "../../plugins/system-team/contract.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { APP, holdIn, http, startFixture, TEST, textsOf, until } from "./helpers.ts";

const channel = () => ({ actor: "owner:local", connection: new AbortController().signal });
const model = (name: string) => name === "faux/faux-1";
function fixture() {
	let now = Date.now();
	const store = new RequestStore(":memory:", { model, now: () => now });
	const control = store.control!;
	const caller = channel();
	let key = 0;
	const request = () =>
		store.assess("test", { key: ++key, conversation: 1, objective: "Offline OCR", constraints: [] }).id;
	const preview = (target: string, change: Change) =>
		control.preview(caller, { target, expectedRevision: control.inspect(target).revision, change });
	const apply = (target: string, change: Change) =>
		control.confirm(caller, { previewId: preview(target, change).previewId, operationId: randomUUID() });
	return {
		store,
		control,
		caller,
		request,
		preview,
		apply,
		expire: () => {
			now += 600_000;
		},
	};
}

test("今后默认和单任务分开；停用或收窄权限立即撤销资格，旧结果不能覆盖检查点", (t) => {
	const { store, control, request, apply, preview } = fixture();
	t.after(() => store.close());
	const first = request();
	apply("defaults", { action: "add", role: "developer", name: "Dev B" });
	const next = control.inspect("defaults").team.members.find((m) => m.name === "Dev B")!;
	apply("defaults", {
		action: "edit",
		id: next.id,
		model: "faux/faux-1",
		prompt: "Use fixtures only",
		skills: ["unit-tests"],
		reportsTo: "manager",
	});
	apply("defaults", { action: "assign", role: "developer", id: next.id });
	const second = request();
	const developer = (id: string) => control.inspect(id).task?.slots.find((m) => m.role === "developer");
	assert.equal(developer(first)?.id, "developer");
	assert.equal(developer(second)?.prompt, "Use fixtures only");
	assert.equal(developer(second)?.id, next.id);
	apply(first, { action: "reassign", role: "developer", id: next.id });
	assert.equal(developer(first)?.id, next.id);
	assert.equal(control.inspect(first).task?.phase, "paused");
	apply(first, { action: "return" });
	const lease = control.begin(first, control.inspect(first).revision, "developer");
	assert.ok(control.finish(lease, "checkpoint 1"));
	const stale = control.begin(first, control.inspect(first).revision, "developer");
	apply("defaults", { action: "edit", id: next.id, tools: ["read"] });
	assert.ok(stale.signal.aborted);
	assert.equal(control.finish(stale, "bad"), false);
	assert.equal(control.inspect(first).task?.checkpoint, "checkpoint 1");
	assert.equal(control.inspect(second).task?.phase, "paused");
	assert.deepEqual(developer(first)?.tools, ["read"]);
	apply(first, { action: "return" });
	const running = control.begin(first, control.inspect(first).revision, "developer");
	apply("defaults", { action: "edit", id: next.id, enabled: false });
	assert.ok(running.signal.aborted);
	assert.equal(control.finish(running, "late"), false);
	assert.throws(() => preview(first, { action: "return" }));
	apply(first, { action: "reassign", role: "developer", id: "developer" });
	apply("defaults", { action: "remove", id: next.id });
	assert.equal(developer(first)?.id, "developer");
	assert.ok(!control.inspect("defaults").team.members.some((m) => m.id === next.id));
});

test("预览绑定调用者、连接、目标版本与期限；操作幂等，拒绝循环、自审、越权和未知模型", (t) => {
	const { store, control, request, preview, caller, apply, expire } = fixture();
	t.after(() => store.close());
	const id = request();
	for (const change of [
		{ action: "edit", id: "manager", reportsTo: "manager" },
		{ action: "edit", id: "reviewer", tools: ["bash"] },
		{ action: "edit", id: "developer", model: "no/missing" },
		{ action: "assign", role: "reviewer", id: "developer" },
	] satisfies Change[])
		assert.throws(() => preview("defaults", change));
	assert.throws(() => preview(id, { action: "reassign", role: "reviewer", id: "developer" }));
	assert.throws(() => preview(id, { action: "add", role: "reviewer", name: "Wrong scope" }));
	const expired = preview(id, { action: "pause" });
	expire();
	assert.throws(() => control.confirm(caller, { previewId: expired.previewId, operationId: randomUUID() }));
	const one = preview(id, { action: "takeover" });
	const args = { previewId: one.previewId, operationId: randomUUID() };
	assert.throws(() => control.confirm(channel(), args));
	assert.throws(() => control.confirm({ ...caller, actor: "owner:device:other" }, args));
	const receipt = control.confirm(caller, args);
	assert.deepEqual(control.confirm(caller, args), receipt);
	assert.throws(() => control.confirm(caller, { ...args, operationId: randomUUID() }));
	assert.equal(control.inspect(id).history.length, 1);
	apply("defaults", { action: "edit", id: "developer", tools: ["read"] });
	apply("defaults", { action: "reset" });
	assert.deepEqual(control.inspect("defaults").team.members.find((m) => m.id === "developer")?.tools, ["read"]);
});

test("预览后受影响范围扩大时必须重做；已确认的撤权可由任务追溯到成员和操作，不含原文", (t) => {
	const { store, control, caller, request, preview, apply } = fixture();
	t.after(() => store.close());
	const first = request();
	const change = { action: "edit", id: "reviewer", enabled: false, prompt: "Private role instructions" } as const;
	const pending = preview("defaults", change);
	assert.deepEqual(pending.affected, [first]);
	const second = request();
	assert.throws(() => control.confirm(caller, { previewId: pending.previewId, operationId: randomUUID() }));
	assert.equal(control.inspect(first).revision, 1);
	assert.equal(control.inspect("defaults").history.length, 0);
	const receipt = apply("defaults", change);
	for (const id of [first, second]) {
		const after = control.inspect(id);
		assert.equal(after.task?.phase, "paused");
		assert.equal(after.history[0]?.operationId, receipt.operationId);
		assert.match(JSON.stringify(after.history), /reviewer/);
		assert.doesNotMatch(JSON.stringify(after.history), /Private role instructions/);
	}
});

test("接管后重启：普通执行暂停，外部执行保留待核对，旧提交无效", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "p2-interrupted-"));
	const path = join(dir, "requests.sqlite");
	let db = new RequestStore(path, { model });
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const control = db.control!;
	const actor = channel();
	const leases = (["work", "external"] as const).map((kind, index) => {
		const id = db.assess("s", { key: index + 1, conversation: 1, objective: "OCR", constraints: [] }).id;
		const lease = control.begin(id, 1, "operator", kind);
		const p = control.preview(actor, { target: id, expectedRevision: 2, change: { action: "takeover" } });
		control.confirm(actor, { previewId: p.previewId, operationId: randomUUID() });
		return lease;
	});
	db.close();
	db = new RequestStore(path, { model });
	const restarted = db.control!;
	for (const lease of leases) {
		const task = restarted.inspect(lease.id).task!;
		assert.equal(task.phase, "paused");
		assert.equal(task.control, "manual");
		assert.equal(restarted.finish(lease, "late"), false);
	}
	const [work, external] = leases;
	assert.equal(restarted.inspect(work.id).task?.pending, undefined);
	assert.equal(restarted.inspect(external.id).task?.pending, "reconcile");
	assert.throws(() => restarted.reconcile(external.id, external.epoch + 1));
	restarted.reconcile(external.id, external.epoch);
	assert.equal(restarted.inspect(external.id).task?.pending, undefined);
});

test("预览列出单项差异；模型在预览后失效时拒绝默认及本次改派", (t) => {
	let online = true;
	const store = new RequestStore(":memory:", { model: () => online });
	t.after(() => store.close());
	const control = store.control!,
		actor = channel();
	const id = store.assess("s", { key: 1, conversation: 1, objective: "OCR", constraints: [] }).id;
	const preview = (target: string, change: Change) =>
		control.preview(actor, { target, expectedRevision: control.inspect(target).revision, change });
	const confirm = (p: { previewId: string }) =>
		control.confirm(actor, { previewId: p.previewId, operationId: randomUUID() });
	confirm(preview("defaults", { action: "add", role: "developer", name: "Backup" }));
	const member = control.inspect("defaults").team.members.at(-1)!;
	const edit = preview("defaults", { action: "edit", id: member.id, model: "faux/faux-1" });
	assert.deepEqual(
		edit.diff.map((d) => d.after),
		["faux/faux-1"],
	);
	confirm(edit);
	const assign = preview("defaults", { action: "assign", role: "developer", id: member.id });
	const reassign = preview(id, { action: "reassign", role: "developer", id: member.id });
	online = false;
	assert.throws(() => confirm(reassign));
	assert.throws(() => confirm(assign));
	assert.throws(() => preview("defaults", { action: "assign", role: "developer", id: member.id }));
});

test("已撤权的超长回报仅确认停止，不能卡住交还或外部核对", (t) => {
	const { store, control, request, apply } = fixture();
	t.after(() => store.close());
	for (const kind of ["work", "external"] as const) {
		const id = request();
		const lease = control.begin(id, 1, "operator", kind);
		apply(id, { action: "takeover" });
		assert.equal(control.finish(lease, "x".repeat(2001)), false);
		if (kind === "external") control.reconcile(id, lease.epoch);
		apply(id, { action: "return" });
		assert.equal(control.inspect(id).task?.checkpoint, "");
	}
});

function modelFixture() {
	let online = true;
	const store = new RequestStore(":memory:", { model: () => online });
	const control = store.control!,
		caller = channel();
	const preview = (change: Change) =>
		control.preview(caller, { target: "defaults", expectedRevision: control.inspect("defaults").revision, change });
	const commit = (p: { previewId: string }) =>
		control.confirm(caller, { previewId: p.previewId, operationId: randomUUID() });
	const apply = (change: Change) => commit(preview(change));
	apply({ action: "edit", id: "developer", model: "faux/faux-1" });
	return {
		store,
		control,
		caller,
		preview,
		commit,
		apply,
		offline: () => {
			online = false;
		},
	};
}

test("外部执行期间模型失效也须保留核对记录", (t) => {
	const { store, control, offline } = modelFixture();
	t.after(() => store.close());
	const id = store.assess("s", { key: 1, conversation: 1, objective: "OCR", constraints: [] }).id;
	const lease = control.begin(id, 1, "operator", "external");
	offline();
	assert.equal(control.finish(lease, "unverified"), false);
	assert.equal(control.inspect(id).task?.pending, "reconcile");
	control.reconcile(id, lease.epoch);
});

test("失效模型不能阻止停用和收窄工具", (t) => {
	const { store, apply, offline } = modelFixture();
	t.after(() => store.close());
	offline();
	apply({ action: "edit", id: "developer", model: "faux/faux-1", tools: ["read"] });
	apply({ action: "edit", id: "developer", model: "faux/faux-1", enabled: false });
});

test("停用默认成员时自动替补必须在预览和确认时模型可用", (t) => {
	const { store, control, apply, preview, commit, offline } = modelFixture();
	t.after(() => store.close());
	for (const name of ["A", "B"]) apply({ action: "add", name, role: "developer" });
	const [a, b] = control.inspect("defaults").team.members.slice(-2);
	apply({ action: "assign", role: "developer", id: a.id });
	const disable = { action: "edit", id: a.id, enabled: false } as const;
	const prior = preview(disable);
	offline();
	assert.throws(() => commit(prior));
	apply(disable);
	assert.equal(control.inspect("defaults").team.assignments.developer, b.id);
});

test("没有合格替补时仍可立即停用默认成员，任务保持暂停", (t) => {
	const { store, control, apply, offline } = modelFixture();
	t.after(() => store.close());
	apply({ action: "add", role: "developer", name: "A" });
	const a = control.inspect("defaults").team.members.at(-1)!;
	apply({ action: "assign", role: "developer", id: a.id });
	const request = (key: number) => store.assess("s", { key, conversation: 1, objective: "OCR", constraints: [] }).id;
	const id = request(1);
	const lease = control.begin(id, 1, "developer");
	offline();
	apply({ action: "edit", id: a.id, enabled: false });
	assert.ok(lease.signal.aborted);
	assert.equal(control.finish(lease, "late"), false);
	assert.equal(control.inspect(id).task?.phase, "paused");
	assert.equal(control.inspect(request(2)).task?.phase, "paused");
	apply({ action: "remove", id: a.id });
	assert.equal(control.inspect(request(3)).task?.phase, "paused");
});

test("未收到的预览不能耗尽连接名额，最旧的失效", (t) => {
	const { store, caller, control, request, preview } = fixture();
	t.after(() => store.close());
	const id = request();
	const plans = Array.from({ length: 33 }, () => preview(id, { action: "pause" }));
	assert.throws(() => control.confirm(caller, { previewId: plans[0].previewId, operationId: randomUUID() }));
	control.confirm(caller, { previewId: plans[32].previewId, operationId: randomUUID() });
});

test("仅凭操作号可在重连后只读核实原收据，不会产生第二次变更", (t) => {
	const { store, control, request, apply } = fixture();
	t.after(() => store.close());
	const id = request();
	const receipt = apply(id, { action: "takeover" });
	assert.deepEqual(control.receipt(channel(), receipt.operationId), receipt);
	assert.equal(control.receipt({ ...channel(), actor: "owner:device:other" }, receipt.operationId), null);
	assert.equal(control.receipt(channel(), randomUUID()), null);
	assert.equal(control.inspect(id).revision, 2);
});

test("未提供管理服务时 CLI 不能无限等待", { timeout: 25000 }, async (t) => {
	const f = await startFixture({ plugins: ["devices"] });
	t.after(() => f.close());
	const cli = spawn(
		process.execPath,
		["--import", "./src/source.ts", "scripts/system-team.ts", "inspect", "defaults"],
		{ cwd: APP, env: { ...process.env, P2_DATA_DIR: f.dataDir, PORT: String(f.server.port) }, timeout: 15000 },
	);
	const code = await new Promise((resolve) => cli.once("exit", resolve));
	assert.equal(code, 1);
});

test("经理停用仍可接管，等待停机和外部核对；交还重验，取消后不可再启动", (t) => {
	const { store, control, request, apply, preview } = fixture();
	t.after(() => store.close());
	const id = request();
	const begin = () => control.begin(id, control.inspect(id).revision, "operator");
	const old = begin();
	apply(id, { action: "takeover" });
	assert.ok(old.signal.aborted);
	assert.throws(() => preview(id, { action: "return" }));
	assert.equal(control.finish(old, "old"), false);
	assert.throws(begin);
	apply(id, { action: "note", text: "Check offline" });
	apply(id, { action: "return" });
	const external = control.begin(id, control.inspect(id).revision, "operator", "external");
	apply(id, { action: "takeover" });
	assert.equal(control.inspect(id).task?.pending, "reconcile");
	assert.throws(() => preview(id, { action: "return" }));
	assert.equal(control.finish(external, "unverified"), false);
	assert.equal(control.inspect(id).task?.pending, "reconcile");
	control.reconcile(id, external.epoch);
	apply(id, { action: "return" });
	apply("defaults", { action: "edit", id: "manager", enabled: false });
	apply(id, { action: "takeover" });
	assert.throws(() => preview(id, { action: "return" }));
	apply(id, { action: "cancel" });
	assert.throws(begin);
	assert.throws(() => preview(id, { action: "return" }));
	assert.equal(control.inspect(id).task?.phase, "cancelled");
});

test("重启保留配置、任务、收据与审计，未确认预览失效", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "p2-control-"));
	const path = join(dir, "requests.sqlite");
	let store = new RequestStore(path, { model });
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const actor = channel();
	const id = store.assess("s", { key: 1, conversation: 1, objective: "OCR", constraints: [] }).id;
	const control = store.control!;
	const preview = control.preview(actor, {
		target: "defaults",
		expectedRevision: 1,
		change: { action: "edit", id: "manager", prompt: "Sensitive configuration text" },
	});
	const op = { previewId: preview.previewId, operationId: randomUUID() };
	const receipt = control.confirm(actor, op);
	const old = control.preview(actor, { target: id, expectedRevision: 1, change: { action: "takeover" } });
	store.close();
	store = new RequestStore(path, { model });
	assert.deepEqual(store.control!.confirm(channel(), op), receipt);
	assert.throws(() => store.control!.confirm(actor, { previewId: old.previewId, operationId: randomUUID() }));
	const view = store.control!.inspect("defaults");
	assert.equal(view.revision, 2);
	assert.doesNotMatch(JSON.stringify(view.history), /Sensitive configuration text/);
	assert.equal(store.control!.inspect(id).task?.control, "auto");
});

test("观察模式不能写，Worker 和转发主体不能调用 Owner 管理服务", async (t) => {
	const prev = process.env.P2_SYSTEM_TEAM;
	process.env.P2_SYSTEM_TEAM = "observe";
	t.after(() => {
		if (prev === undefined) delete process.env.P2_SYSTEM_TEAM;
		else process.env.P2_SYSTEM_TEAM = prev;
	});
	const f = await startFixture();
	t.after(() => f.close());
	const owner = await holdIn(f.browser(), SystemControl, {}, "owner");
	assert.equal(owner.enabled.value, false);
	await assert.rejects(owner.inspect({ target: "defaults" }, TEST));
	for (const principal of [
		{ kind: "worker", session: "s", generation: 1 },
		{ kind: "owner", access: "relay" },
	] as const) {
		await assert.rejects(whenLive(f.as(principal).hold(SystemControl, {}, TEST)));
	}
});

const image = process.env.P2_TEST_SYSTEM_IMAGE;
test(
	"真实 Owner 连接竞争、CLI 两步管理、模型仅拟草案，状态只返回本次任务",
	{ skip: !image, timeout: 120000 },
	async (t) => {
		const prev = process.env.P2_SYSTEM_TEAM,
			oldImage = process.env.P2_SYSTEM_IMAGE;
		process.env.P2_SYSTEM_TEAM = "protected";
		process.env.P2_SYSTEM_IMAGE = image!;
		t.after(() => {
			if (prev === undefined) delete process.env.P2_SYSTEM_TEAM;
			else process.env.P2_SYSTEM_TEAM = prev;
			if (oldImage === undefined) delete process.env.P2_SYSTEM_IMAGE;
			else process.env.P2_SYSTEM_IMAGE = oldImage;
		});
		const headers = { Host: "owner.test", Origin: "https://owner.test" };
		const f = await startFixture({ allowedHosts: [headers.Host] });
		t.after(() => f.close());
		const owner = f.browser();
		const device = async () => {
			const invitation = await f.http("/owner-token");
			assert.equal(invitation.status, 200);
			const result = await http(f.server.port, "/owner/claim", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: invitation.body,
			});
			assert.equal(result.status, 200);
			const client = f.client({ ...headers, Cookie: String(result.headers["set-cookie"]).split(";")[0] });
			return holdIn(client.host, SystemControl, {}, "owner");
		};
		const a = await device();
		const b = await device();
		const args = {
			target: "defaults",
			expectedRevision: 1,
			change: { action: "add", role: "developer", name: "Extra" },
		} as const;
		const temporary = f.browser();
		const original = await holdIn(temporary, SystemControl, {}, "owner");
		const abandoned = await original.preview(args, TEST);
		await temporary.close(TEST);
		const fresh = await holdIn(f.browser(), SystemControl, {}, "owner");
		await assert.rejects(fresh.confirm({ previewId: abandoned.previewId, operationId: randomUUID() }, TEST));
		const pa = await a.preview(args, TEST),
			pb = await b.preview(args, TEST);
		const ca = { previewId: pa.previewId, operationId: randomUUID() };
		await assert.rejects(b.confirm(ca, TEST));
		await assert.rejects(a.confirm({ ...ca, ...{ origin: "owner" } }, TEST));
		const receipt = await a.confirm(ca, TEST);
		assert.deepEqual(await a.confirm(ca, TEST), receipt);
		await assert.rejects(b.confirm({ previewId: pb.previewId, operationId: randomUUID() }, TEST));
		const cli = spawn(process.execPath, ["--import", "./src/source.ts", "scripts/system-team.ts"], {
			cwd: APP,
			env: { ...process.env, P2_DATA_DIR: f.dataDir, PORT: String(f.server.port) },
		});
		let output = "";
		cli.stdout.on("data", (chunk) => {
			output += chunk;
		});
		const exit = new Promise((resolve) => cli.once("exit", resolve));
		cli.stdin.write('inspect defaults\npreview defaults {"action":"edit","id":"developer","name":"Local dev"}\n');
		await new Promise<void>((resolve, reject) => {
			cli.stdout.on("data", () => {
				if (output.includes('"expiresAt"')) resolve();
			});
			cli.once("exit", () => reject(new Error("预览前连接已关闭")));
		});
		// 人工核对差异可能超过连接的 10 秒启动期限。
		const timer = setTimeout(() => cli.stdin.end("confirm\n"), 10500);
		t.after(() => clearTimeout(timer));
		assert.equal(await exit, 0);
		assert.match(output, /Local dev/);
		assert.doesNotMatch(output, /previewId|cookie|owner-key/i);
		const operationId = output.match(/操作号: ([0-9a-f-]{36})/)?.[1];
		assert.ok(operationId);
		assert.equal((await fresh.receipt({ operationId }, TEST))?.action, "edit");
		assert.equal(await b.receipt({ operationId }, TEST), null);
		const check = spawn(
			process.execPath,
			["--import", "./src/source.ts", "scripts/system-team.ts", "receipt", operationId],
			{ cwd: APP, env: { ...process.env, P2_DATA_DIR: f.dataDir, PORT: String(f.server.port) } },
		);
		let checked = "";
		check.stdout.on("data", (chunk) => {
			checked += chunk;
		});
		assert.equal(await new Promise((resolve) => check.once("close", resolve)), 0);
		assert.ok(checked.includes(operationId));
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create({ cwd: "/workspace" }, TEST);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const ask = async (text: string) => {
			await chat.send({ text, requestId: randomUUID() }, TEST);
			const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
			const result = view?.entries.flatMap((e) => e.model ?? []).findLast((m) => m.role === "toolResult");
			assert.ok(result && !result.isError);
			return JSON.stringify(result.content);
		};
		const id = (await ask('request_capability {"action":"assess","objective":"OCR"}')).match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		await ask(`suggest_team_change {"target":"${id}","action":"takeover"}`);
		assert.equal((await a.inspect({ target: id }, TEST)).task?.control, "auto");
		const preview = await a.preview({ target: id, expectedRevision: 1, change: { action: "takeover" } }, TEST);
		await a.confirm({ previewId: preview.previewId, operationId: randomUUID() }, TEST);
		const status = await ask(`request_capability {"action":"status","id":"${id}"}`);
		assert.match(status, /Local dev/);
		assert.match(status, /接管/);
		assert.doesNotMatch(status, /Extra|previewId|operationId/);
	},
);
