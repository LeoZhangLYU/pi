import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { whenLive } from "@p2/app/v1";
import { CapabilityLookup, CapabilityPrepare, SystemControl } from "../../plugins/system-team/contract.ts";
import { connectTerminalHost, terminalCompatible } from "../../plugins/terminals/detached.ts";
import { encodeFrame } from "../../plugins/terminals/protocol.ts";
import { enrollLocal, localRoot, openLocalAdmission, readLocalProfile } from "../../src/hosts/local-admission.ts";
import { takeProcessLock } from "../../src/runtime/process-lock.ts";
import { APP, expectChord, holdIn, startFixture, TEST } from "./helpers.ts";

function layout(t: TestContext) {
	const base = mkdtempSync(join(tmpdir(), "p2-admission-"));
	const data = join(base, "data"),
		work = join(base, "work");
	mkdirSync(data, { mode: 0o700 });
	mkdirSync(work);
	writeFileSync(join(data, "owner-key"), "e".repeat(64), { mode: 0o600 });
	writeFileSync(join(data, "owner-cookie-version"), "signed-v1\n");
	const env = process.env;
	process.env = { ...env, P2_SYSTEM_TEAM: "local" };
	t.after(() => {
		process.env = env;
		rmSync(base, { recursive: true, force: true });
	});
	const enroll = async () => {
		const seal = await enrollLocal(data, APP, { roots: [work], web: true });
		process.env.P2_SYSTEM_LOCAL_SEAL = seal;
		return seal;
	};
	return { data, work, enroll, profile: () => readLocalProfile(data, APP) };
}

test("local 缺可信记录只提供评估，不修改已有会话或创建控制区", async (t) => {
	const { data } = layout(t);
	const old = join(data, "existing-file");
	writeFileSync(old, "unchanged");
	const f = await startFixture({ dataDir: data });
	t.after(() => f.close());
	const owner = f.browser();
	const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
	assert.equal(lookup.visible.value, true);
	assert.equal((await holdIn(owner, SystemControl, {}, "owner")).enabled.value, false);
	await expectChord(
		whenLive(f.as({ kind: "worker", session: "s", generation: 1 }).hold(CapabilityPrepare, {}, TEST)),
		"forbidden",
	);
	assert.equal(existsSync(localRoot(data)), false);
	assert.equal(readFileSync(old, "utf8"), "unchanged");
});

test("离线建立信任才有代次，正常重启和停发不换代，退出后同一份记录无效", async (t) => {
	const { data, enroll, profile } = layout(t);
	const release = await takeProcessLock(`p2:server:${data}`, 1000);
	try {
		await assert.rejects(enroll, /held/);
	} finally {
		await release();
	}
	const seal = await enroll();
	const first = profile();
	assert.ok(first);
	process.env.P2_SYSTEM_TEAM_ACTIVE = "0";
	assert.equal(profile()?.epoch, first.epoch);
	delete process.env.P2_SYSTEM_TEAM;
	const off = await openLocalAdmission(data, APP, TEST);
	assert.equal((await off.check()).kind, "off");
	await off.close();
	process.env.P2_SYSTEM_TEAM = "local";
	assert.equal(profile(), undefined);
	assert.notEqual(await enroll(), seal);
	assert.notEqual(profile()?.epoch, first.epoch);
	process.env.P2_SYSTEM_LOCAL_SEAL = seal;
	assert.equal(profile(), undefined);
});

test("F1 控制区失信、替换或记录缺失后修复权限不能恢复旧许可", async (t) => {
	const { data, enroll, profile } = layout(t);
	await enroll();
	const dir = localRoot(data);
	assert.ok(profile());
	chmodSync(dir, 0o755);
	const failed = await openLocalAdmission(data, APP, TEST);
	assert.equal((await failed.check()).kind, "observe");
	chmodSync(dir, 0o700);
	await failed.close();
	assert.equal(profile(), undefined);
	await enroll();
	const path = join(dir, "trust.json");
	const content = readFileSync(path);
	renameSync(path, join(dir, "old.json"));
	assert.equal(profile(), undefined);
	writeFileSync(path, content, { mode: 0o600 });
	assert.equal(profile(), undefined);
});

for (const file of ["local-business.ts", "local-launch.ts"])
	test(`同一业务配置但更新 ${file} 后，旧终端握手与准入同时失效`, async (t) => {
		const { data, work } = layout(t);
		const app = resolve(data, "../release/apps/p2");
		mkdirSync(join(app, "src/runtime"), { recursive: true });
		for (const path of ["package.json", "scripts", "plugins", "src/hosts", "src/runtime/logs.ts"])
			symlinkSync(join(APP, path), join(app, path));
		for (const name of ["local-business.ts", "local-launch.ts"])
			copyFileSync(join(APP, "src/runtime", name), join(app, "src/runtime", name));
		process.env.P2_SYSTEM_LOCAL_SEAL = await enrollLocal(data, app, { roots: [work], web: false });
		const profile = readLocalProfile(data, app);
		assert.ok(profile);
		const socket = await connectTerminalHost(data, APP, profile.business);
		socket.resume();
		try {
			assert.equal(await terminalCompatible(data, app, profile.business), true);
			writeFileSync(join(app, "src/runtime", file), "export const revision = 2;\n");
			assert.deepEqual(
				{
					terminal: await terminalCompatible(data, app, profile.business),
					admitted: !!readLocalProfile(data, app),
				},
				{ terminal: false, admitted: false },
			);
		} finally {
			socket.write(encodeFrame({ type: "shutdown" }));
			await new Promise((resolve) => socket.once("close", resolve));
		}
	});

test("F1 启动时收紧数据目录权限不恢复旧信任", async (t) => {
	const { data, enroll, profile } = layout(t);
	await enroll();
	chmodSync(data, 0o755);
	const f = await startFixture({ dataDir: data });
	t.after(() => f.close());
	const lookup = await holdIn(f.browser(), CapabilityLookup, {}, "owner");
	assert.equal(lookup.local.value.mode, "observe");
	assert.equal(profile(), undefined);
});

test("不允许业务根包含控制区、发布区或数据区，保护目录不能转换", async (t) => {
	const { data, enroll } = layout(t);
	await assert.rejects(enrollLocal(data, APP, { roots: [data], web: false }), /业务/);
	await assert.rejects(enrollLocal(data, APP, { roots: [APP], web: false }), /业务/);
	for (const name of ["p2-protected.json", ".p2-protected"]) {
		const marker = join(data, name);
		writeFileSync(marker, "test");
		await assert.rejects(enroll, /Protected/);
		await assert.rejects(startFixture({ dataDir: data }), /Protected/);
		rmSync(marker);
	}
});
