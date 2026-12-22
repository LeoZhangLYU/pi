import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { installLocal, readIndex } from "../../src/hosts/external-plugins.ts";
import { APP } from "./helpers.ts";

function lab(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "p2-dev-plugin-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const data = join(root, "live-data");
	const source = join(root, "sample-counter");
	const cli = (...args: string[]) =>
		spawnSync(process.execPath, ["--import", join(APP, "src/source.ts"), join(APP, "scripts/plugins.ts"), ...args], {
			env: { ...process.env, P2_DATA_DIR: data },
			encoding: "utf8",
			timeout: 60000,
		});
	return { data, source, cli };
}

test("脚手架拒绝覆盖，静态验证不执行入口，可信试运行不改现有数据目录", (t) => {
	const { data, source, cli } = lab(t);
	const created = cli("create", source);
	assert.equal(created.status, 0, created.stderr);
	const file = join(source, "worker.ts");
	const original = readFileSync(file, "utf8");
	assert.notEqual(cli("create", source).status, 0);
	assert.equal(readFileSync(file, "utf8"), original);
	const marker = join(source, "started");
	writeFileSync(
		file,
		`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'loaded');\n${original}`,
	);
	const check = cli("validate", source);
	assert.equal(check.status, 0, check.stderr);
	assert.match(check.stdout, /sample-counter/);
	assert.notEqual(cli("smoke", source).status, 0);
	assert.ok(!existsSync(marker));
	const result = cli("smoke", source, "--trust");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(marker, "utf8"), "loaded");
	assert.ok(!existsSync(data));
	writeFileSync(file, "invalid #");
	assert.notEqual(cli("validate", source).status, 0);
	assert.ok(!existsSync(data));
});

for (const problem of ["目录缺失", "清单损坏", "构建失败"]) {
	test(`静态验证${problem}时不显示私有路径或源码`, (t) => {
		const { source, cli } = lab(t);
		if (problem !== "目录缺失") {
			assert.equal(cli("create", source).status, 0);
			writeFileSync(join(source, problem === "清单损坏" ? "package.json" : "worker.ts"), "private_sample #");
		}
		const result = cli("validate", source);
		assert.equal(result.status, 1);
		assert.ok(result.stderr.trim());
		assert.doesNotMatch(result.stdout + result.stderr, /p2-dev-plugin-|p2-trial-|private_sample/);
	});
}

test("2048 项的插件可验证、安装和诊断，多一项时拒绝", async (t) => {
	const { source, data, cli } = lab(t);
	assert.equal(cli("create", source).status, 0);
	for (let i = 0; i < 2046; i++) writeFileSync(join(source, `file-${i}`), "");
	assert.equal(cli("validate", source).status, 0);
	await installLocal(data, source);
	assert.equal(cli("doctor").status, 0);
	writeFileSync(join(source, "extra"), "");
	assert.equal(cli("validate", source).status, 1);
	await assert.rejects(installLocal(data, source), /2048/);
});

test("诊断检测已安装版本被改写，不改清单、不显示私有路径和源码", async (t) => {
	const { data, cli } = lab(t);
	await installLocal(data, join(APP, "examples/word-count"));
	const index = await readIndex(data);
	const digest = index.plugins[0]!.versions[0]!.digest;
	const good = cli("doctor");
	assert.equal(good.status, 0, good.stderr);
	assert.match(good.stdout, /word-count@1.0.0 OK/);
	writeFileSync(join(data, "plugins", digest, "package", "worker.ts"), "private-source");
	const bad = cli("doctor");
	assert.equal(bad.status, 1);
	assert.match(bad.stdout, /word-count@1.0.0 integrity/);
	assert.ok(!bad.stdout.includes(data) && !bad.stderr.includes(data));
	assert.doesNotMatch(bad.stdout + bad.stderr, /private-source/);
	assert.deepEqual(await readIndex(data), index);
});
