import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type InboxState, type LiveState, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { PluginCatalog } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { SessionLock, Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { CapabilityLookup, RESULT_ENTRY, VerifyTextStats } from "../../plugins/system-team/contract.ts";
import { type LocalChange, LocalControl } from "../../plugins/system-team/local-contract.ts";
import { SessionTree } from "../../plugins/tree/contract.ts";
import { installLocal, selectVersion } from "../../src/hosts/external-plugins.ts";
import { ServerNatives } from "../../src/runtime/server.ts";
import { openSessionStorage } from "../../src/runtime/session-store.ts";
import { type Fixture, hire, holdIn, poll, TEST, textsOf, until } from "./helpers.ts";
import { localFixture, localSession } from "./local-fixture.ts";

type Local = Awaited<ReturnType<typeof localFixture>>;
type Api = Awaited<ReturnType<typeof localSession>>;
const original = "文档甲中🙂";
const results = (chat: Api["chat"]) =>
	chat.view.value?.entries.filter((e) => e.kind === RESULT_ENTRY).map((e) => e.data) ?? [];
const modelIds = (chat: Api["chat"]) => chat.view.value!.entries.filter((e) => e.model).map((e) => e.id);
async function ask(chat: Api["chat"], text: string) {
	const last = chat.view.value?.entries.at(-1)?.id ?? 0;
	await chat.send({ requestId: randomUUID(), text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	return view!.entries
		.filter((e) => e.id > last)
		.flatMap((e) => e.model ?? [])
		.findLast((m) => m.role === "toolResult");
}
async function management(instance: Fixture, target: string) {
	const owner = instance.browser();
	const control = await holdIn(owner, LocalControl, {}, "owner");
	const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
	const inspect = () => control.inspect({ target }, TEST);
	async function change(change: LocalChange) {
		const { previewId } = await control.preview(
			{ target, expectedRevision: (await inspect()).revision, change },
			TEST,
		);
		return control.confirm({ previewId, operationId: randomUUID() }, TEST);
	}
	const workers = (await instance.server.host.registry(ServerNatives, TEST)).value!.workers;
	return {
		owner,
		inspect,
		change,
		lookup,
		control,
		workers,
		open: (session: string) => holdIn(owner, Chat, { session, conversation: 1 }, "participant"),
	};
}
async function prepare(f: Local, session?: string) {
	const api = await localSession(f, { resumeText: original, session });
	await api.change({ action: "start" });
	await poll(async () => (await api.inspect()).phase === "awaiting_owner", 10000, "统计独立复核");
	return api;
}
async function grant(api: Pick<Api, "change" | "inspect">) {
	await api.change({ action: "grant_text_stats" });
	await poll(async () => (await api.inspect()).phase !== "verifying", 5000, "原会话 Worker 自动核验");
	assert.equal((await api.inspect()).phase, "ready");
}

test("既有业务会话切换 local 只恢复一次；接管、改派、交还、核验和重启不重放业务", async (t) => {
	const f = await localFixture(t);
	delete process.env.P2_SYSTEM_TEAM;
	const plain = await f.start();
	const owner = plain.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id } = await sessions.create({ cwd: f.work }, TEST);
	const chat = await holdIn(owner, Chat, { session: id, conversation: 1 }, "participant");
	await ask(chat, "before local");
	await f.stop();
	process.env.P2_SYSTEM_TEAM = "local";
	const profile = await f.enroll();
	const api = await prepare(f, id);
	assert.ok(textsOf(api.chat.view.value).includes("Echo: before local"));
	await api.change({ action: "add", role: "reviewer", name: "复核乙" }, "defaults");
	const replacement = (await api.inspect()).team.members.find((m) => m.name === "复核乙")!;
	await api.change({ action: "reassign", role: "reviewer", id: replacement.id });
	await api.change({ action: "takeover" });
	assert.equal((await api.inspect()).task?.control, "manual");
	assert.deepEqual(results(api.chat), []);
	await api.change({ action: "return" });
	await poll(async () => (await api.inspect()).phase === "awaiting_owner", 7000);
	assert.equal((await api.inspect()).task?.work?.review?.memberId, replacement.id);
	assert.ok(!JSON.stringify(await api.inspect()).includes(original));
	const before = modelIds(api.chat);
	await grant(api);
	const verifier = await holdIn(api.instance.server.host, VerifyTextStats, { session: id }, "server");
	try {
		assert.equal((await verifier.verify({ conversation: 1 }, TEST)).count, 2);
	} finally {
		verifier.release();
	}
	await poll(() => results(api.chat).length === 1, 4000);
	const delivery = { requestId: api.target, phase: "ready", count: 5 };
	assert.deepEqual(results(api.chat), [delivery]);
	assert.deepEqual(modelIds(api.chat), before);
	await f.stop();
	// 在关闭的测试实例里只退回签收状态，模拟 Worker 已提交但 Server 未收回执。
	const db = new DatabaseSync(join(profile.control, "capability-requests.sqlite"));
	try {
		assert.equal(
			db.prepare("UPDATE system_results SET state='pending' WHERE requestId=? AND phase='ready'").run(api.target)
				.changes,
			1,
		);
	} finally {
		db.close();
	}
	const restored = await management(await f.start(), api.target);
	await poll(async () => (await restored.lookup.inspect({ id: api.target }, TEST))?.progress?.pending === false, 8000);
	const same = await restored.open(id);
	await until(same.view, (v) => !!v?.entries.length);
	assert.deepEqual(results(same), [delivery]);
	assert.deepEqual(modelIds(same), before);
	assert.deepEqual((await ask(same, 'text_stats {"text":"中🙂"}'))?.details, { count: 2 });
	assert.equal((await ask(same, "bash"))?.isError, false);
});

test("后台核验和投递冷启动不唤醒无关业务，打开后仍能正常恢复", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	const { chat, session, target } = api;
	await chat.send({ text: "slow unrelated", requestId: randomUUID() }, TEST);
	const busy = await until(chat.view, (v) => !!(v?.docs["pi.live"] as LiveState | undefined)?.generation?.message);
	const taskId = (busy!.docs["pi.live"] as LiveState).run!.taskId;
	const before = modelIds(chat);
	const next = await management(await f.start(), target);
	assert.equal(next.workers.generation(session), 0);
	await grant(next);
	await poll(async () => (await next.lookup.inspect({ id: target }, TEST))?.progress?.pending === false, 9000);
	assert.ok(next.workers.generation(session) > 0);
	await f.stop();
	const stored = await openSessionStorage(f.data, session, TEST);
	try {
		const task = await stored.storage.task(taskId, TEST);
		assert.equal(task?.state.status, "pending");
		const rows = await stored.storage.scanEntries(
			{ conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
			60,
			undefined,
			TEST,
		);
		assert.deepEqual(
			rows.items.filter((e) => e.model).map((e) => e.id),
			before,
		);
		assert.deepEqual(
			rows.items.filter((e) => e.kind === RESULT_ENTRY).map((e) => e.data),
			[{ requestId: target, phase: "ready" }],
		);
	} finally {
		await stored.close();
	}
	const cold = await management(await f.start(), target);
	const status = await holdIn(cold.owner, SessionStatus, {}, "reader");
	await cold.change({ action: "revoke_text_stats" });
	await poll(async () => (await cold.lookup.inspect({ id: target }, TEST))?.progress?.pending === false, 9000);
	const idle = await until(status.statuses, (v) => !!v[session]?.running);
	assert.equal(idle[session].tasks, 0);
	const restarted = await cold.open(session);
	await until(restarted.view, (v) => textsOf(v).some((text) => text.startsWith("Echo: slow unrelated")), 20000);
	assert.deepEqual(results(restarted), [
		{ requestId: target, phase: "ready" },
		{ requestId: target, phase: "revoked" },
	]);
});

test("停发保留查询与撤销，阻止授权、开工和工具调用；解封不恢复已撤销许可", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	const { session, target, chat } = api;
	await grant(api);
	await poll(() => results(chat).length === 1);
	assert.deepEqual((await ask(chat, 'text_stats {"text":"a"}'))?.details, { count: 1 });
	process.env.P2_SYSTEM_TEAM_ACTIVE = "0";
	const stopped = await management(await f.start(), target);
	const view = await stopped.inspect();
	assert.equal(view.active, false);
	assert.equal(view.phase, "ready");
	assert.ok(stopped.control.enabled.value);
	assert.equal((await stopped.lookup.inspect({ id: target }, TEST))?.assessment.phase, "unconfirmed");
	const same = await stopped.open(session);
	assert.ok((await ask(same, 'text_stats {"text":"停发"}'))?.isError);
	assert.ok(
		(await ask(same, 'request_capability {"action":"propose","objective":"新需求","tool":"text_stats"}'))?.isError,
	);
	assert.equal((await ask(same, "bash"))?.isError, false);
	const members = await holdIn(stopped.owner, Subagents, {}, "reader");
	const helper = await hire(same, members, session, { name: "helper", message: "hello" });
	assert.ok(!helper.tools.includes("text_stats"));
	await assert.rejects(stopped.change({ action: "grant_text_stats" }));
	await assert.rejects(stopped.change({ action: "start" }));
	await stopped.change({ action: "revoke_text_stats" });
	assert.equal((await stopped.inspect()).phase, "revoked");
	process.env.P2_SYSTEM_TEAM_ACTIVE = "1";
	const reopened = await management(await f.start(), target);
	const live = await reopened.open(session);
	await poll(() => results(live).length === 2, 10000);
	assert.ok((await ask(live, 'text_stats {"text":"已撤销"}'))?.isError);
	assert.equal((await reopened.inspect()).task?.work?.calls, 4);
});

test("原会话授权不授予同 Worker 成员或克隆；停发重启、锁定及退出后不沿用失效许可", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	const { session, target, chat } = api;
	await grant(api);
	await poll(() => results(chat).length === 1);
	const members = await holdIn(api.owner, Subagents, {}, "reader");
	const member = await hire(chat, members, session, { name: "member", message: 'text_stats {"text":"member"}' });
	assert.ok(!member.tools.includes("text_stats"));
	const child = await holdIn(api.owner, Chat, { session, conversation: member.conversationId }, "participant");
	await until(
		child.view,
		(v) =>
			!!v?.entries.some((e) =>
				e.model?.some((m) => m.role === "toolResult" && m.toolName === "text_stats" && m.isError),
			),
	);
	await until(chat.view, (v) => !(v?.docs["pi.live"] as LiveState | undefined)?.run);
	const copy = await api.sessions.clone({ id: session }, TEST);
	await until(api.sessions.operations, (ops) => !ops.some((o) => o.target === copy.id && o.phase === "running"));
	await until(api.sessions.sessions, (rows) => rows.some((s) => s.id === copy.id));
	const clone = await holdIn(api.owner, Chat, { session: copy.id, conversation: 1 }, "participant");
	assert.ok((await ask(clone, 'text_stats {"text":"副本"}'))?.isError);
	const locks = await holdIn(api.owner, SessionLock, {}, "owner");
	await locks.set({ session, lock: { mcp: [], projectMcp: false, instructions: false, capabilities: [] } }, TEST);
	assert.ok((await ask(chat, 'text_stats {"text":"锁定"}'))?.isError);
	await locks.set({ session, lock: null }, TEST);
	process.env.P2_SYSTEM_TEAM_ACTIVE = "0";
	const suspended = await management(await f.start(), target);
	assert.equal((await suspended.inspect()).active, false);
	process.env.P2_SYSTEM_TEAM_ACTIVE = "1";
	const live = await management(await f.start(), target);
	const originalChat = await live.open(session);
	assert.deepEqual((await ask(originalChat, 'text_stats {"text":"恢复"}'))?.details, { count: 2 });
	delete process.env.P2_SYSTEM_TEAM;
	await f.start();
	process.env.P2_SYSTEM_TEAM = "local";
	const lost = await management(await f.start(), target);
	assert.equal(lost.lookup.local.value.mode, "observe");
	await assert.rejects(lost.inspect());
	assert.ok((await ask(await lost.open(session), 'text_stats {"text":"退出"}'))?.isError);
	await f.stop();
	await f.enroll();
	const fresh = await management(await f.start(), target);
	await assert.rejects(fresh.inspect());
	assert.ok((await ask(await fresh.open(session), 'text_stats {"text":"新代次"}'))?.isError);
});

test("F2 清理工程上下文后顶层分支仍可用，脚本、一次性 Agent 和撤权后搜索不能取得统计", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	const { session, owner, chat, sessions } = api;
	await grant(api);
	await poll(() => results(chat).length === 1);
	await api.change({ action: "clear" });
	const tree = await holdIn(owner, SessionTree, { session }, "owner");
	const first = (await tree.tree(TEST)).nodes.find((n) => n.role === "user")!;
	const { conversation } = await tree.navigate({ entry: first.entry }, TEST);
	assert.notEqual(conversation, 1);
	await until(sessions.sessions, (rows) => rows.find((r) => r.id === session)?.main === conversation);
	const branch = await holdIn(owner, Chat, { session, conversation }, "participant");
	assert.deepEqual((await ask(branch, 'text_stats {"text":"分支"}'))?.details, { count: 2 });
	const script = await ask(
		branch,
		`codemode ${[
			"const names = Object.keys(tools);",
			'let refused = "";',
			'try { await tools.agent({prompt:"x",schema:{},tools:["text_stats"]}); } catch (e) { refused = String(e.message); }',
			'return { visible:names.includes("text_stats"), read:names.includes("read"), refused };',
		].join("\n")}`,
	);
	assert.ok(script && !script.isError, JSON.stringify(script?.content));
	const output = script.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	assert.match(output, /"visible":\s*false/);
	assert.match(output, /"read":\s*true/);
	assert.match(output, /"refused":\s*"Unknown tools: text_stats/);
	await api.change({ action: "revoke_text_stats" });
	await f.stop();
	writeFileSync(join(f.data, "settings.json"), JSON.stringify({ codemode: false }));
	const after = await management(await f.start(), api.target);
	const reopened = await holdIn(after.owner, Chat, { session, conversation }, "participant");
	const found = await ask(reopened, 'tool_search {"query":"text_stats terminal"}');
	assert.ok(found && !found.isError, JSON.stringify(found?.content));
	assert.match(JSON.stringify(found.details), /"terminal"/);
	assert.doesNotMatch(JSON.stringify(found.details), /"text_stats"/);
	assert.ok((await ask(reopened, 'text_stats {"text":"撤权后"}'))?.isError);
	assert.equal((await after.inspect()).task?.work?.calls, 4);
});

test("许可不能脱离本机代次在其他控制库中单独生效", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	await grant(api);
	await poll(() => results(api.chat).length === 1);
	await f.stop();
	const db = new DatabaseSync(join(f.profile.control, "capability-requests.sqlite"));
	try {
		assert.equal(
			db
				.prepare("UPDATE system_approvals SET payload=json_remove(payload,'$.localEpoch') WHERE task=?")
				.run(api.target).changes,
			1,
		);
	} finally {
		db.close();
	}
	const next = await management(await f.start(), api.target);
	await poll(async () => (await next.inspect()).phase === "revoked", 3000);
	assert.ok((await ask(await next.open(api.session), 'text_stats {"text":"其他代次"}'))?.isError);
});

test("新代次不接受误恢复的旧控制库和许可", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	await grant(api);
	await poll(() => results(api.chat).length === 1);
	await f.stop();
	const fresh = await f.enroll();
	const file = "capability-requests.sqlite";
	copyFileSync(join(f.profile.control, file), join(fresh.control, file));
	const next = await management(await f.start(), api.target);
	assert.equal(next.lookup.local.value.mode, "observe");
	assert.notEqual((await next.lookup.inspect({ id: api.target }, TEST))?.assessment.phase, "available");
	assert.ok((await ask(await next.open(api.session), 'text_stats {"text":"旧许可"}'))?.isError);
});

test("分支折返、停止和排队重置只通知，不消费原消息", async (t) => {
	const f = await localFixture(t);
	for (const action of ["switch", "stop", "reset"]) {
		const api = await prepare(f);
		const { session, chat, target } = api;
		if (action === "switch") {
			const tree = await holdIn(api.owner, SessionTree, { session }, "owner");
			const first = (await tree.tree(TEST)).nodes.find((n) => n.role === "user")!;
			const branch = await tree.navigate({ entry: first.entry }, TEST);
			assert.notEqual(branch.conversation, 1);
			await tree.select({ conversation: 1 }, TEST);
			await until(api.sessions.sessions, (rows) => rows.find((r) => r.id === session)?.main === 1);
		} else if (action === "stop") await chat.stop(TEST);
		else {
			await chat.send({ text: "slow before reset", requestId: randomUUID() }, TEST);
			await until(chat.view, (v) => !!(v?.docs["pi.live"] as LiveState | undefined)?.generation?.message);
			await chat.reset({}, TEST);
			await until(
				chat.view,
				(v) =>
					!!(v?.docs["pi.inbox"] as InboxState | undefined)?.items.some(
						(item) => item.mode === "write" && item.entry.head === "self",
					),
			);
		}
		await grant(api);
		if (action === "reset") {
			assert.deepEqual(results(chat), []);
			await until(chat.view, (v) => !!v?.entries.some((e) => e.kind === "pi.reset"));
		}
		await poll(() => results(chat).length === 1, 10000);
		assert.deepEqual(results(chat), [{ requestId: target, phase: "ready" }]);
	}
});

test("归档不唤醒；停发允许停止，删除原目标使待办作废", async (t) => {
	const f = await localFixture(t);
	const api = await prepare(f);
	const { target, session } = api;
	await api.sessions.archive({ id: session }, TEST);
	await until(api.sessions.operations, (ops) => !ops.some((o) => o.session === session));
	await assert.rejects(api.change({ action: "grant_text_stats" }));
	const cold = await management(await f.start(), target);
	assert.equal(cold.workers.generation(session), 0);
	const sessions = await holdIn(cold.owner, Sessions, {}, "owner");
	await sessions.restore({ id: session }, TEST);
	await grant(cold);
	const originalChat = await cold.open(session);
	await poll(() => results(originalChat).length === 1);
	const waiting = await localSession(f);
	process.env.P2_SYSTEM_TEAM_ACTIVE = "0";
	const stopped = await management(await f.start(), waiting.target);
	await stopped.change({ action: "pause" });
	assert.equal((await stopped.inspect()).phase, "paused");
	await assert.rejects(stopped.change({ action: "return" }));
	await f.stop();
	// 只在完整关闭的临时库中模拟目录删除，生产 API 没有删除方法。
	const db = new DatabaseSync(join(f.data, "catalog.sqlite"));
	try {
		assert.equal(db.prepare("DELETE FROM sessions WHERE id IN (?,?)").run(session, waiting.session).changes, 2);
	} finally {
		db.close();
	}
	process.env.P2_SYSTEM_TEAM_ACTIVE = "1";
	const after = await management(await f.start(), target);
	await poll(async () => (await after.inspect()).phase === "revoked");
	assert.equal((await after.control.inspect({ target: waiting.target }, TEST)).phase, "cancelled");
	assert.equal(after.workers.generation(session), 0);
});

test("停发时保留已核实的原生扩展和原业务；更改插件版本后必须重新核对", async (t) => {
	const f = await localFixture(t);
	const source = join(f.root, "source");
	mkdirSync(source);
	const mark = join(f.root, "loaded");
	writeFileSync(
		join(source, "package.json"),
		JSON.stringify({ name: "local-fixture", version: "1.0.0", p2: { apiVersion: "1" } }),
	);
	writeFileSync(
		join(source, "server.ts"),
		`import {writeFileSync} from 'node:fs';import {defineFacet} from '@p2/app/v1';export default defineFacet(()=>writeFileSync(${JSON.stringify(mark)},'ok'));`,
	);
	await installLocal(f.data, source);
	await selectVersion(f.data, "local-fixture", { enabled: true });
	writeFileSync(
		join(source, "package.json"),
		JSON.stringify({ name: "local-fixture", version: "2.0.0", p2: { apiVersion: "1" } }),
	);
	await installLocal(f.data, source);
	await f.enroll();
	process.env.P2_SYSTEM_TEAM_ACTIVE = "0";
	const instance = await f.start();
	const owner = instance.browser();
	const plugins = await holdIn(owner, PluginCatalog, {}, "owner");
	const loaded = await plugins.list(TEST);
	assert.ok(existsSync(mark));
	assert.equal(readFileSync(mark, "utf8"), "ok");
	assert.equal(loaded.plugins[0]?.loaded, "1.0.0");
	const view = await holdIn(owner, CapabilityLookup, {}, "owner");
	assert.equal(view.local.value.mode, "suspended");
	await plugins.select({ name: "local-fixture", revision: loaded.revision, version: "2.0.0", enabled: true }, TEST);
	const again = await f.start();
	const lookup = await holdIn(again.browser(), CapabilityLookup, {}, "owner");
	assert.equal(lookup.local.value.mode, "observe");
});
