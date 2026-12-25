import assert from "node:assert/strict";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { RefIn } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Envs } from "../../plugins/envs/contract.ts";
import { Models } from "../../plugins/models/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { evaluateBoundary } from "../../plugins/system-team/policy.ts";
import { Workspace } from "../../plugins/workspace/contract.ts";
import { Hosts, ServerNatives } from "../../src/runtime/server.ts";
import { SHELL_ENTRY, shellData } from "../../src/runtime/shell.ts";
import { isolationConfig, openIsolatedMachine } from "../../src/runtime/system-execution.ts";
import { Browser, browserTests } from "./browser.ts";
import { APP, type Fixture, holdIn, startFixture, TEST, textsOf, until } from "./helpers.ts";

const image = process.env.P2_TEST_SYSTEM_IMAGE;
const real = { skip: !image && "需指定 P2_TEST_SYSTEM_IMAGE 和本机 KVM", timeout: 120_000 };

function setup(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "p2-boundary-"));
	const dataDir = join(root, "control");
	const previous = {
		P2_SYSTEM_TEAM: process.env.P2_SYSTEM_TEAM,
		P2_SYSTEM_IMAGE: process.env.P2_SYSTEM_IMAGE,
		P2_SAMPLE: process.env.P2_SAMPLE,
	};
	process.env.P2_SYSTEM_TEAM = "protected";
	process.env.P2_SAMPLE = "host environment";
	if (image) process.env.P2_SYSTEM_IMAGE = image;
	else delete process.env.P2_SYSTEM_IMAGE;
	let fixture: Fixture | undefined;
	async function stop() {
		await fixture?.close();
		fixture = undefined;
	}
	t.after(async () => {
		await stop();
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	return {
		dataDir,
		root,
		stop,
		async start(options: Parameters<typeof startFixture>[0] = {}) {
			fixture = await startFixture({ dataDir, ...options });
			return fixture;
		},
	};
}

test("开关、开发进程或自定义插件不能代替宿主隔离证据", async (t) => {
	const { start, dataDir } = setup(t);
	assert.equal(evaluateBoundary(undefined).mode, "observe");
	await assert.rejects(start({ dev: true }), /protected.*dev/i);
	await assert.rejects(start({ plugins: ["devices", "models", "mcp"] }), /protected.*plugin/i);
	delete process.env.P2_SYSTEM_IMAGE;
	await assert.rejects(start(), /P2_SYSTEM_IMAGE/);
	process.env.P2_SYSTEM_IMAGE = join(dataDir, "missing");
	await assert.rejects(start(), /image/i);
	assert.ok(!existsSync(join(dataDir, "server")));
});

test("同路径镜像的清单改变或文件校验失败时不再分配角色或恢复", real, async (t) => {
	const { root, start, stop } = setup(t);
	const dir = mkdtempSync(join(root, "image-"));
	const manifest = readFileSync(join(image!, "manifest.json"), "utf8");
	const file = join(dir, "manifest.json");
	writeFileSync(file, manifest);
	for (const name of readdirSync(image!))
		if (name !== "manifest.json") symlinkSync(join(image!, name), join(dir, name));
	process.env.P2_SYSTEM_IMAGE = dir;
	const f = await start();
	const execution = (await f.server.host.registry(ServerNatives, TEST)).value?.execution;
	assert.ok(execution);
	writeFileSync(file, `${manifest}\n`);
	await assert.rejects(execution.open("operator"), /manifest changed/i);
	await stop();
	await assert.rejects(start(), /image changed/i);
	writeFileSync(file, manifest);
	const kernel = join(dir, JSON.parse(manifest).assets.kernel);
	assert.ok(
		readdirSync(dir, { withFileTypes: true }).some(
			(item) => item.isSymbolicLink() && join(dir, item.name) === kernel,
		),
	);
	rmSync(kernel);
	writeFileSync(kernel, "not a kernel", { flag: "wx" });
	await assert.rejects(start(), /checksum/i);
});

test("恢复遗漏隐藏文件的保护目录时拒绝按普通实例启动", real, async (t) => {
	const { root, dataDir, start, stop } = setup(t);
	const fixture = await start();
	const sessions = await holdIn(fixture.browser(), Sessions, {}, "owner");
	await sessions.create({ cwd: "~" }, TEST);
	await stop();
	const restored = join(root, "restored");
	cpSync(dataDir, restored, { recursive: true, filter: (path) => !path.startsWith(`${dataDir}/.`) });
	assert.equal(existsSync(join(restored, ".p2-protected")), false);
	delete process.env.P2_SYSTEM_TEAM;
	await assert.rejects(start({ dataDir: restored }), /protected/i);
	process.env.P2_SYSTEM_TEAM = "observe";
	await assert.rejects(start({ dataDir: restored }), /protected/i);
	process.env.P2_SYSTEM_TEAM = "protected";
	const recovered = await start({ dataDir: restored });
	const restoredSessions = await holdIn(recovered.browser(), Sessions, {}, "owner");
	assert.equal(restoredSessions.sessions.value?.length, 1);
	assert.ok(existsSync(join(restored, ".p2-protected")));
});

test("受保护 Worker 的专用目录超过 Unix 套接字路径上限时仍能启动并隔离会话", real, async (t) => {
	const { root } = setup(t);
	const home = mkdtempSync(join(root, `p2-machine-${"x".repeat(108)}`));
	const machine = await openIsolatedMachine(APP, isolationConfig(image!), "business", { home });
	try {
		assert.equal(evaluateBoundary(await machine.check()).mode, "protected");
		assert.ok(existsSync(join(home, "sessions")));
	} finally {
		machine.close();
	}
});

test("受保护 Worker 异常退出时宿主回收它的临时目录", real, async (t) => {
	const { root, start } = setup(t);
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
	});
	const f = await start();
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: "/workspace", title: "Disposable" }, TEST);
	await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const hosts = f.server.host.hold(Hosts, {}, TEST);
	try {
		const workers = await until(hosts.workers, (values) => Boolean(values?.[session]?.running));
		const pid = workers?.[session]?.pid;
		assert.ok(pid && pid > 1);
		const homes = readdirSync(root).filter((name) => name.startsWith("p2-machine-"));
		assert.equal(homes.length, 1);
		process.kill(pid, "SIGKILL");
		await until(hosts.workers, (values) => !values?.[session]?.running);
		assert.ok(!existsSync(join(root, homes[0]!)));
	} finally {
		hosts.release();
	}
});

test("准入检查遵守调用方的截止时间", real, async (t) => {
	setup(t);
	const signal = AbortSignal.timeout(50);
	await assert.rejects(async () => {
		const machine = await openIsolatedMachine(APP, isolationConfig(image!), "reviewer", { signal });
		machine.close();
	}, /aborted|timeout/i);
});

test("服务器关闭后撤销在用角色，启动探测不能代替在线资格", real, async (t) => {
	const { root, start, stop } = setup(t);
	writeFileSync(join(root, "existing"), "existing");
	await assert.rejects(start({ dataDir: root }), /empty data directory/);
	const f = await start();
	const execution = (await f.server.host.registry(ServerNatives, TEST)).value?.execution;
	assert.ok(execution);
	const reviewer = await execution.open("reviewer");
	const home = join("/tmp", `p2-machine-${reviewer.at("/workspace").id.slice("p2-vm:".length)}`);
	assert.ok(existsSync(join(home, "sessions")), "Gondolin 使用本执行器专用的会话目录");
	assert.equal(evaluateBoundary(await reviewer.check()).mode, "protected");
	const opening = execution.open("operator");
	let cancelled = false;
	const ended = assert.rejects(opening, /stopped|abort|closed/i).then(() => {
		cancelled = true;
	});
	await stop();
	const cancelledBeforeClose = cancelled;
	await ended;
	assert.ok(cancelledBeforeClose, "服务器关闭前应撤销未完成的启动");
	assert.equal(existsSync(home), false);
	await assert.rejects(reviewer.check(), /isolat/i);
	await assert.rejects(execution.open("operator"), /stopped/i);
	assert.equal(evaluateBoundary(execution.admission).mode, "observe");
});

test("保护模式在网页创建的会话使用虚拟工作区", { ...real, skip: real.skip || !browserTests }, async (t) => {
	const { start } = setup(t);
	const f = await start({ web: true });
	await f
		.browser()
		.hold(Models, {}, TEST)
		.setDefault({ provider: "faux", modelId: "faux-1", thinkingLevel: "off" }, TEST);
	const browser = await Browser.start();
	try {
		await browser.signIn(f.owner);
		await browser.open(`http://127.0.0.1:${f.server.port}/`);
		await browser.wait(`document.querySelector('.composer textarea') && !document.querySelector('.offline')`);
		await browser.click(".composer textarea");
		await browser.call("Input.insertText", { text: "bash" });
		await browser.click("button[aria-label=Send]");
		await browser.wait(
			`location.pathname.startsWith('/s/') && document.querySelector('.messages')?.textContent.includes('Echo: bash')`,
		);
		await browser.wait(`document.querySelector('.title-cwd')?.textContent.includes('/workspace')`);
	} finally {
		await browser.close();
	}
});

test("保护实例不提供宿主目录和 SSH 环境操作", real, async (t) => {
	const { start, dataDir } = setup(t);
	const f = await start();
	const envs = await holdIn(f.browser(), Envs, {}, "owner");
	await assert.rejects(envs.listDirectory({ path: dataDir }, TEST), /protected/i);
	await assert.rejects(envs.warm(TEST), /protected/i);
});

test("业务、开发和复核分别使用独立内核与工作区，失联后不重连或回退", real, async (t) => {
	const { root } = setup(t);
	const sample = join(root, "private.txt");
	writeFileSync(sample, "control sample", { mode: 0o600 });
	const boots = new Set<string>();
	for (const role of ["business", "developer", "reviewer", "operator", "manager"] as const) {
		const machine = await openIsolatedMachine(APP, isolationConfig(image!), role);
		t.after(() => machine.close());
		const env = machine.at("/workspace");
		const evidence = await machine.check();
		assert.equal(evaluateBoundary(evidence).mode, "protected");
		for (const field of [
			"independentKernel",
			"privateWorkspace",
			"hostFilesDenied",
			"toolsRestricted",
			"online",
		] as const) {
			assert.equal(evaluateBoundary({ ...evidence, [field]: false }).mode, "observe");
		}
		const boot = await env.readTextFile("/proc/sys/kernel/random/boot_id", TEST);
		assert.ok(boot.ok);
		assert.notEqual(boot.value, readFileSync("/proc/sys/kernel/random/boot_id", "utf8"));
		assert.ok(!boots.has(boot.value));
		boots.add(boot.value);
		assert.equal((await env.readTextFile(sample, TEST)).ok, false);
		const denied = await env.exec(["/bin/sh", "-c", 'printf changed > "$1"', "probe", sample], { timeout: 5 }, TEST);
		assert.ok(denied.ok && denied.value.exitCode !== 0);
		assert.equal((await env.writeFile(sample, "guest copy", TEST)).ok, true);
		const copy = await env.readTextFile(sample, TEST);
		assert.ok(copy.ok && copy.value === "guest copy");
		assert.equal((await env.readTextFile("work.txt", TEST)).ok, false);
		assert.equal((await env.writeFile("work.txt", role, TEST)).ok, role === "business" || role === "developer");
		const probe = await env.exec(
			'test "$(id -u)" = 65534 && test "$(ls /sys/class/net)" = lo && test -z "$P2_SAMPLE" && test ! -r /dev/vda && test ! -e /dev/kvm && test -w /tmp',
			{ timeout: 5 },
			TEST,
		);
		assert.ok(probe.ok && probe.value.exitCode === 0);
		assert.equal(readFileSync(sample, "utf8"), "control sample");
		env.connection.close();
		await assert.rejects(machine.check(), /isolat/i);
		assert.equal((await env.writeFile(sample, "fallback", TEST)).ok, false);
		assert.equal(readFileSync(sample, "utf8"), "control sample");
		machine.close();
	}
});

async function ask(chat: RefIn<typeof Chat, "participant">, text: string, requestId: string) {
	await chat.send({ text, requestId }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`), 30_000);
	const result = view?.entries
		.flatMap((entry) => entry.model ?? [])
		.findLast((m): m is ToolResultMessage => m.role === "toolResult");
	assert.ok(result);
	return result;
}

test("同一路径的两个在线会话不共享文件，工作区面板只读到本会话的写入", real, async (t) => {
	const { start } = setup(t);
	const f = await start();
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const first = await sessions.create({ cwd: "~", title: "One" }, TEST);
	const second = await sessions.create({ cwd: "/workspace", title: "Two" }, TEST);
	const firstLocation = { session: first.id, conversation: first.main };
	const secondLocation = { session: second.id, conversation: second.main };
	const chat = await holdIn(owner, Chat, firstLocation, "participant");
	assert.equal((await ask(chat, "write", "write")).isError, false);
	const firstWorkspace = await holdIn(owner, Workspace, firstLocation, "reader");
	const secondWorkspace = await holdIn(owner, Workspace, secondLocation, "reader");
	const list = await secondWorkspace.query({ kind: "list", path: "" }, TEST);
	assert.ok(list.kind === "list" && !list.entries.some((item) => item.name === "created.txt"));
	const file = await firstWorkspace.query({ kind: "file", path: "created.txt" }, TEST);
	assert.ok(file.kind === "file" && file.text === "before\n");
});

test("保护模式的真实对话不接触宿主，重启不能降级为本机模式", real, async (t) => {
	const { dataDir, start, stop } = setup(t);
	const f = await start();
	for (const name of ["dev-tools", "mcp", "terminals", "ports", "locations", "powershell", "web-search"])
		assert.ok(!f.server.plugins.includes(name), name);
	await assert.rejects(f.server.reload(["coding-tools"]), /protected/i);
	const sample = join(dataDir, "private.txt");
	writeFileSync(sample, "private host sample", { mode: 0o600 });
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	assert.equal(sessions.defaultCwd.value, "/workspace");
	const { id: session, main } = await sessions.create({ cwd: "/workspace", title: "Isolated" }, TEST);
	await assert.rejects(sessions.relocate({ id: session, cwd: f.workspace, env: null }, TEST));
	await assert.rejects(sessions.create({ cwd: f.workspace, env: "other" }, TEST));
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const read = `read ${JSON.stringify({ path: sample })}`;
	const denied = await ask(chat, read, "denied");
	assert.equal(denied.isError, true);
	assert.doesNotMatch(JSON.stringify(denied.content), /private host sample/);
	const write = await ask(chat, "write", "write");
	assert.equal(write.isError, false, JSON.stringify(write.content));
	const saved = await ask(chat, 'read {"path":"created.txt"}', "check");
	assert.match(JSON.stringify(saved.content), /before/);
	const shell = await ask(chat, "bash", "shell");
	assert.match(JSON.stringify(shell.content), /\/workspace/);
	await chat.shell(
		{
			command: 'pwd && id -u && test -z "$P2_SAMPLE" && test -f created.txt',
			includeInContext: true,
			requestId: "user-shell",
		},
		TEST,
	);
	const view = await until(chat.view, (v) => v?.entries.some((entry) => entry.kind === SHELL_ENTRY) === true);
	const result = shellData(view?.entries.find((entry) => entry.kind === SHELL_ENTRY)?.data);
	assert.equal(result?.exitCode, 0);
	assert.equal(result?.output.trim(), "/workspace\n65534");
	const terminal = await ask(chat, 'terminal {"command":"list-windows"}', "terminal");
	assert.match(JSON.stringify(terminal.content), /not available/);
	const assessment = await ask(
		chat,
		'request_capability {"action":"assess","objective":"Read","tool":"read"}',
		"assessment",
	);
	assert.match(JSON.stringify(assessment.content), /\[available\]/);
	assert.equal(readFileSync(sample, "utf8"), "private host sample");
	await stop();
	process.env.P2_SYSTEM_TEAM = "observe";
	await assert.rejects(start(), /protected/i);
	process.env.P2_SYSTEM_TEAM = "protected";
	const restarted = await start();
	const resumed = await holdIn(restarted.browser(), Chat, { session, conversation: main }, "participant");
	const missing = await ask(resumed, 'read {"path":"created.txt","limit":1}', "temporary");
	assert.equal(missing.isError, true);
	const again = await ask(resumed, `read ${JSON.stringify({ path: sample, limit: 1 })}`, "after");
	assert.equal(again.isError, true);
	assert.doesNotMatch(JSON.stringify(again.content), /private host sample/);
});
