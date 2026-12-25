import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import type { RefIn } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { UploadedSchema } from "../../plugins/files/contract.ts";
import { PromptResources } from "../../plugins/prompt/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { TerminalServices } from "../../plugins/terminals/contract.ts";
import { connectRunningTerminalHost, connectTerminalHost } from "../../plugins/terminals/detached.ts";
import { encodeFrame } from "../../plugins/terminals/protocol.ts";
import { Workspace } from "../../plugins/workspace/contract.ts";
import { openLocalAdmission, readLocalProfile } from "../../src/hosts/local-admission.ts";
import { ServerNatives } from "../../src/runtime/server.ts";
import { SHELL_ENTRY, shellData } from "../../src/runtime/shell.ts";
import { APP, type Fixture, hire, holdIn, poll, TEST, textsOf, until } from "./helpers.ts";
import { localFixture } from "./local-fixture.ts";

async function ask(chat: RefIn<typeof Chat, "participant">, text: string) {
	await chat.send({ requestId: randomUUID(), text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	const result = view?.entries.flatMap((entry) => entry.model ?? []).findLast((m) => m.role === "toolResult");
	assert.ok(result);
	return result;
}
async function stopTerminal(data: string) {
	const socket = await connectRunningTerminalHost(data);
	if (!socket) return;
	socket.resume();
	socket.write(encodeFrame({ type: "shutdown" }));
	await new Promise((resolve) => socket.once("close", resolve));
}
test("业务文件、工作区、成员目录、迁移、Shell 和本机终端都受同一策略限制", async (t) => {
	const { start, data, work, profile } = await localFixture(t);
	const marker = join(profile.control, "note");
	writeFileSync(marker, "private-test");
	symlinkSync(marker, join(work, "link"));
	const f = await start();
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id } = await sessions.create({ cwd: work }, TEST);
	const where = { session: id, conversation: 1 };
	const chat = await holdIn(owner, Chat, where, "participant");
	assert.equal((await ask(chat, "write")).isError, false);
	assert.equal((await ask(chat, `read ${JSON.stringify({ path: marker })}`)).isError, true);
	assert.equal((await ask(chat, 'read {"path":"link"}')).isError, true);
	assert.match(JSON.stringify((await ask(chat, "bash")).content), new RegExp(work));
	const workspace = await holdIn(owner, Workspace, where, "reader");
	const file = await workspace.query({ kind: "file", path: "created.txt" }, TEST);
	assert.ok(file.kind === "file" && file.text === "before\n");
	await assert.rejects(workspace.query({ kind: "file", path: "link" }, TEST));
	const check = `test ! -r '${marker}' && test ! -w '${marker}' && test -f created.txt && test -z "$P2_SYSTEM_LOCAL_SEAL"`;
	await chat.shell({ command: check, includeInContext: true, requestId: randomUUID() }, TEST);
	const view = await until(chat.view, (v) => !!v?.entries.some((e) => e.kind === SHELL_ENTRY));
	assert.equal(shellData(view?.entries.find((e) => e.kind === SHELL_ENTRY)?.data)?.exitCode, 0);
	await assert.rejects(sessions.relocate({ id, cwd: profile.control, env: null }, TEST));
	await assert.rejects(sessions.create({ cwd: join(work, "..", "p2") }, TEST));
	const service = (await f.server.host.registry(TerminalServices, TEST)).value!.service;
	try {
		await service.call({
			op: "open",
			sessionId: id,
			key: randomUUID(),
			cols: 90,
			rows: 12,
			cwd: work,
			env: null,
			command: `${check} && printf yes > terminal-ok`,
		});
		await poll(() => existsSync(join(work, "terminal-ok")), 8000, "terminal");
		assert.equal((await (await f.server.host.registry(ServerNatives, TEST)).value!.local!.check()).kind, "local");
	} finally {
		await stopTerminal(data);
	}
	const moved = join(work, "next");
	mkdirSync(moved);
	await sessions.relocate({ id, cwd: moved, env: null }, TEST);
	await until(sessions.sessions, (rows) => rows.some((r) => r.id === id && r.cwd === moved));
	await until(sessions.operations, (ops) => !ops.some((op) => op.session === id));
	const team = await holdIn(owner, Subagents, {}, "reader");
	const member = await hire(chat, team, id, {
		name: "local-reader",
		cwd: work,
		message: `read ${JSON.stringify({ path: marker })}`,
	});
	const memberView = await holdIn(owner, Chat, { session: id, conversation: member.conversationId }, "participant");
	const answer = await until(
		memberView.view,
		(v) =>
			!!v?.entries.some((e) => e.model?.some((m) => m.role === "toolResult" && m.toolName === "read" && m.isError)),
	);
	assert.doesNotMatch(JSON.stringify(answer), /private-test/);
	assert.equal(readFileSync(marker, "utf8"), "private-test");
});

test("Owner 与项目 MCP 用受限 stdio，各自保留变量来源", async (t) => {
	const { start, data, work, profile } = await localFixture(t);
	const marker = join(profile.control, "test");
	writeFileSync(marker, "hidden");
	process.env.MCP_TEST_VALUE = "owner-value";
	copyFileSync(join(APP, "test/fixtures/mcp-server.mjs"), join(work, "fixture.mjs"));
	mkdirSync(join(work, ".pi"));
	const config = (name: string) => ({
		command: "/bin/sh",
		args: [
			"-c",
			`if test -r '${marker}' || test -w '${marker}'; then printf forbidden; else printf %s "$SOURCE"; fi > ${name}.result; exec node fixture.mjs`,
		],
		env: { SOURCE: `\${MCP_TEST_VALUE}` },
	});
	const shared = { ...config("shared"), shared: true, cwd: work };
	writeFileSync(join(data, "mcp.json"), JSON.stringify({ mcpServers: { owner: config("owner"), shared } }));
	writeFileSync(join(work, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { project: config("project") } }));
	const f = await start();
	assert.equal((await f.server.host.registry(ServerNatives, TEST)).value!.local!.current().kind, "local");
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id } = await sessions.create({ cwd: work }, TEST);
	await holdIn(owner, Chat, { session: id, conversation: 1 }, "participant");
	for (const name of ["owner", "shared", "project"]) {
		const path = join(work, `${name}.result`);
		await poll(() => existsSync(path), 12000, name);
		assert.equal(readFileSync(path, "utf8"), name === "project" ? `\${MCP_TEST_VALUE}` : "owner-value");
	}
});

test("F1 已有普通终端不证明受限，旧代次不能重开", async (t) => {
	const { data } = await localFixture(t);
	const socket = await connectTerminalHost(data, APP);
	socket.resume();
	try {
		const admission = await openLocalAdmission(data, APP, TEST);
		const gate = admission.current();
		assert.ok(gate.kind === "observe" && gate.reasons.includes("local-terminal-unverified"));
		assert.equal(readLocalProfile(data, APP), undefined);
		assert.equal(socket.destroyed, false);
		await admission.close();
	} finally {
		socket.destroy();
		await stopTerminal(data);
	}
});

for (const index of ["location", "cwd"])
	test(`主会话已覆盖但已有成员工作目录未覆盖时保留原业务：${index} 索引`, async (t) => {
		const f = await localFixture(t);
		const own = join(f.root, "member");
		mkdirSync(own);
		delete process.env.P2_SYSTEM_TEAM;
		const plain = await f.start();
		const owner = plain.browser();
		const { id } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: f.work }, TEST);
		const chat = await holdIn(owner, Chat, { session: id, conversation: 1 }, "participant");
		const team = await holdIn(owner, Subagents, {}, "reader");
		const child = await hire(chat, team, id, { name: "reader", tools: ["bash"], cwd: own });
		assert.equal(child.location?.cwd, own);
		await f.stop();
		if (index === "cwd") {
			const db = new DatabaseSync(join(f.data, "subagents.sqlite"));
			try {
				const { location, ...fields } = child;
				const row = db
					.prepare("UPDATE children SET value=? WHERE session=?")
					.run(JSON.stringify([{ ...fields, cwd: location?.cwd }]), id);
				assert.equal(row.changes, 1);
			} finally {
				db.close();
			}
		}
		process.env.P2_SYSTEM_TEAM = "local";
		await f.enroll();
		const next = await f.start();
		const gate = (await next.server.host.registry(ServerNatives, TEST)).value!.local!.current();
		assert.ok(gate.kind === "observe" && gate.reasons.includes("local-workspace-uncovered"));
		const viewer = next.browser();
		const main = await holdIn(viewer, Chat, { session: id, conversation: 1 }, "participant");
		const member = await holdIn(viewer, Chat, { session: id, conversation: child.conversationId }, "participant");
		const text = `subagent ${JSON.stringify({ action: "send", name: child.name, message: "bash" })}`;
		await main.send({ requestId: randomUUID(), text }, TEST);
		const view = await until(member.view, (v) => textsOf(v).includes("Echo: bash"));
		const result = view?.entries
			.flatMap((e) => e.model ?? [])
			.find((m) => m.role === "toolResult" && m.toolName === "bash");
		assert.ok(result?.role === "toolResult" && !result.isError);
		assert.ok(result.content.some((part) => part.type === "text" && part.text.trim() === own));
	});

for (const cwd of ["默认目录", "根外目录", "获准目录"])
	test(`共享 Owner stdio MCP 核对实际工作目录：${cwd}`, async (t) => {
		const f = await localFixture(t);
		const config = {
			command: "/bin/sh",
			shared: true,
			cwd: cwd === "默认目录" ? undefined : cwd === "获准目录" ? f.work : f.root,
		};
		writeFileSync(join(f.data, "mcp.json"), JSON.stringify({ mcpServers: { shared: config } }));
		const admission = await openLocalAdmission(f.data, APP, TEST);
		t.after(() => admission.close());
		const gate = admission.current();
		if (cwd === "获准目录") assert.equal(gate.kind, "local");
		else assert.ok(gate.kind === "observe" && gate.reasons.includes("local-workspace-uncovered"));
	});

test("全局资源根不是独立目录时，不启用本机投影", async (t) => {
	const f = await localFixture(t);
	symlinkSync(f.work, join(f.data, "skills"));
	const admission = await openLocalAdmission(f.data, APP, TEST);
	t.after(() => admission.close());
	assert.equal(admission.current().kind, "observe");
});

test("普通会话切换 local 后全局 Skill、模板可展开并跟随更新，不挂载完整数据目录", async (t) => {
	const f = await localFixture(t);
	delete process.env.P2_SYSTEM_TEAM;
	const skill = join(f.data, "skills", "notes");
	mkdirSync(skill, { recursive: true });
	mkdirSync(join(f.data, "prompts"), { recursive: true });
	const source = join(skill, "SKILL.md");
	const template = join(f.data, "prompts", "summary.md");
	writeFileSync(source, "---\nname: notes\ndescription: Notes\n---\nGlobal notes");
	writeFileSync(template, "Summarize $1");
	const plain = await f.start();
	const { id } = await (await holdIn(plain.browser(), Sessions, {}, "owner")).create({ cwd: f.work }, TEST);
	const where = { session: id, conversation: 1 };
	const check = async (instance: Fixture) => {
		const owner = instance.browser();
		const chat = await holdIn(owner, Chat, where, "participant");
		await ask(chat, "bash");
		const prompt = await holdIn(owner, PromptResources, where, "participant");
		assert.match((await prompt.expand({ text: "/skill:notes" }, TEST)).text, /Global notes/);
		assert.equal((await prompt.expand({ text: "/summary abc" }, TEST)).text, "Summarize abc");
		return { chat, prompt };
	};
	await check(plain);
	await f.stop();
	process.env.P2_SYSTEM_TEAM = "local";
	await f.enroll();
	const local = await f.start();
	assert.equal((await local.server.host.registry(ServerNatives, TEST)).value!.local!.current().kind, "local");
	const { chat, prompt } = await check(local);
	assert.match(JSON.stringify((await ask(chat, `read ${JSON.stringify({ path: source })}`)).content), /Global notes/);
	writeFileSync(template, "Revise $1");
	await poll(
		async () => (await prompt.expand({ text: "/summary abc" }, TEST)).text === "Revise abc",
		6000,
		"全局模板热加载",
	);
	await chat.shell(
		{
			command: `test ! -w '${source}' && test ! -w '${template}' && test ! -e '${join(f.data, "owner-key")}'`,
			includeInContext: true,
			requestId: randomUUID(),
		},
		TEST,
	);
	const view = await until(chat.view, (v) => !!v?.entries.some((e) => e.kind === SHELL_ENTRY));
	assert.equal(shellData(view?.entries.find((e) => e.kind === SHELL_ENTRY)?.data)?.exitCode, 0);
});

for (const previous of [true, false])
	test(`${previous ? "普通模式已有" : "local 新增"}附件重启后仍通过历史原路径只读，其他会话不可见`, async (t) => {
		const f = await localFixture(t);
		if (previous) delete process.env.P2_SYSTEM_TEAM;
		const first = await f.start();
		const owner = first.browser();
		const { id } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: f.work }, TEST);
		const where = { session: id, conversation: 1 };
		const chat = await holdIn(owner, Chat, where, "participant");
		await ask(chat, "bash");
		const response = await first.http(`/upload?session=${id}&name=note.txt`, {
			method: "POST",
			headers: { Origin: `http://127.0.0.1:${first.server.port}` },
			body: "attachment-sentinel",
		});
		assert.equal(response.status, 200);
		const file: unknown = JSON.parse(response.body);
		assert.ok(compile(UploadedSchema).check(file));
		await chat.send({ requestId: randomUUID(), text: "note", attachments: [file.id] }, TEST);
		const view = await until(chat.view, (v) => textsOf(v).some((text) => text.includes("<attachments>")));
		const path = textsOf(view)
			.find((text) => text.includes("<attachments>"))
			?.match(/^- (.+) \(note\.txt,/m)?.[1];
		assert.ok(path?.includes(file.id));
		await f.stop();
		process.env.P2_SYSTEM_TEAM = "local";
		if (previous) await f.enroll();
		const next = await f.start();
		assert.equal((await next.server.host.registry(ServerNatives, TEST)).value!.local!.current().kind, "local");
		const viewer = next.browser();
		const live = await holdIn(viewer, Chat, where, "participant");
		const read = `read ${JSON.stringify({ path })}`;
		assert.match(JSON.stringify((await ask(live, read)).content), /attachment-sentinel/);
		await live.shell({ command: `test ! -w '${path}'`, includeInContext: true, requestId: randomUUID() }, TEST);
		const updated = await until(live.view, (v) => !!v?.entries.some((e) => e.kind === SHELL_ENTRY));
		assert.equal(shellData(updated?.entries.find((e) => e.kind === SHELL_ENTRY)?.data)?.exitCode, 0);
		const other = await (await holdIn(viewer, Sessions, {}, "owner")).create({ cwd: f.work }, TEST);
		const different = await holdIn(viewer, Chat, { ...where, session: other.id }, "participant");
		assert.equal((await ask(different, read)).isError, true);
	});

test("已有未覆盖的业务根保留原会话，只读降级", async (t) => {
	const { start, stop, root, enroll } = await localFixture(t);
	delete process.env.P2_SYSTEM_TEAM;
	const first = await start();
	const sessions = await holdIn(first.browser(), Sessions, {}, "owner");
	const { id } = await sessions.create({ cwd: root }, TEST);
	await stop();
	process.env.P2_SYSTEM_TEAM = "local";
	await enroll();
	const f = await start();
	const gate = (await f.server.host.registry(ServerNatives, TEST)).value!.local!.current();
	assert.ok(gate.kind === "observe" && gate.reasons.includes("local-workspace-uncovered"));
	const chat = await holdIn(f.browser(), Chat, { session: id, conversation: 1 }, "participant");
	assert.match(JSON.stringify((await ask(chat, "bash")).content), new RegExp(root));
});
