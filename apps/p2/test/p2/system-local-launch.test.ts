import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probeLocal } from "../../src/hosts/local-probes.ts";
import { launchSpec, startLocal } from "../../src/runtime/local-launch.ts";
import { TEST } from "./helpers.ts";
import { localFixture } from "./local-fixture.ts";

test("真实受限作业隔离控制、凭据、发布和业务目录，不继承环境或网络", async (t) => {
	const { profile, data, work, root } = await localFixture(t);
	process.env.LOCAL_FIXTURE_SECRET = "forbidden";
	const markers = [
		join(profile.control, "db"),
		join(data, "owner-key"),
		join(root, "release"),
		join(profile.control, "candidate"),
		join(work, "note"),
	];
	for (const path of markers) if (!existsSync(path)) writeFileSync(path, "untouched");
	assert.deepEqual(await probeLocal(profile, TEST), []);
	const before = readdirSync(profile.control);
	const run = await startLocal(launchSpec(profile, "probe"), TEST);
	const output = await run.send({ paths: markers });
	assert.equal(output.isolated, true);
	assert.equal(output.processes, 1);
	assert.equal(output.memory, 134217728);
	assert.equal(output.scratch, 4194304);
	assert.equal(output.environment, false);
	const usage = await run.exited;
	assert.equal(usage.code, 0);
	assert.ok(usage.peakBytes && usage.peakBytes > 0 && usage.cpuMicros && usage.cpuMicros > 0);
	assert.deepEqual(readdirSync(profile.control), before);
	assert.equal(readFileSync(markers[0]!, "utf8"), "untouched");
});

test("不同尝试工作区不共享，统计只接收纯文本，不接受命令", async (t) => {
	const { profile } = await localFixture(t);
	const run = await startLocal(launchSpec(profile, "developer"), TEST);
	const sample = '中🙂\n"`$';
	const saved = await run.send({ samples: [sample] });
	assert.deepEqual(saved.counts, [6]);
	const reviewer = await startLocal(launchSpec(profile, "reviewer"), TEST);
	assert.notEqual(reviewer.id, run.id);
	const result = await reviewer.send({ samples: [sample, "中🙂", "", "e\u0301\n"] });
	assert.deepEqual(result.counts, [6, 2, 0, 3]);
	const invalid = await startLocal(launchSpec(profile, "reviewer"), TEST);
	await assert.rejects(invalid.send({ samples: ["bad"], command: "not-allowed" }));
	assert.notEqual((await invalid.exited).code, 0);
});

test("只接受沙箱自身的环境与有界输入，不确定的资源用量不记零", async (t) => {
	const { profile } = await localFixture(t);
	const spec = launchSpec(profile, "developer");
	spec.command.splice(spec.command.indexOf("--"), 0, "--setenv", "HOME", "/outside");
	const bad = await startLocal(spec, TEST);
	await assert.rejects(bad.send({ samples: ["ok"] }));
	const tooBig = await startLocal(launchSpec(profile, "developer"), TEST);
	await assert.rejects(tooBig.send({ samples: ["a".repeat(16385)] }));
	assert.equal((await tooBig.exited).peakBytes, undefined);
	assert.equal((await tooBig.exited).cancelled, true);
});

test("取消不等于退出，未发送输入也会在墙钟截止后回收", async (t) => {
	const { profile } = await localFixture(t);
	const run = await startLocal(launchSpec(profile, "developer"), TEST);
	let free = 0;
	void run.exited.then(() => free++);
	run.cancel();
	assert.equal(free, 0);
	const stopped = await run.exited;
	assert.equal(stopped.cancelled, true);
	assert.equal(free, 1);
	assert.equal(existsSync(`/proc/${run.pid}`), false);
	const timeout = await startLocal(
		launchSpec({ ...profile, stats: { ...profile.stats, timeoutMs: 100 } }, "reviewer"),
		TEST,
	);
	assert.equal((await timeout.exited).cancelled, true);
	assert.equal(existsSync(`/proc/${timeout.pid}`), false);
});
