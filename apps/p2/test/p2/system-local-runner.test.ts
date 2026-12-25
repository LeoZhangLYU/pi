import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs, { existsSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type { RunKey, SystemJob } from "@p2/app/v1";
import { createFakeModels } from "../../plugins/models/fake.ts";
import { CapabilityLookup } from "../../plugins/system-team/contract.ts";
import { LocalControl } from "../../plugins/system-team/local-contract.ts";
import { openLocalAdmission } from "../../src/hosts/local-admission.ts";
import { localRunner } from "../../src/hosts/local-runner.ts";
import { snapshotDigest } from "../../src/hosts/system-runner.ts";
import { APP, holdIn, poll, TEST } from "./helpers.ts";
import { localFixture, localSession } from "./local-fixture.ts";

function record(root: string) {
	const file = join(root, "requests.jsonl");
	process.env.P2_FAKE_REQUESTS = file;
	return () =>
		(existsSync(file) ? readFileSync(file, "utf8") : "")
			.split("\n")
			.filter((line) => line.includes("P2_SYSTEM_TEAM_ROLE="));
}

test("拒绝迟到代次和自审先于模型计费；模型声称通过也不能改变错误样例的实测结果", async (t) => {
	const f = await localFixture(t);
	const admission = await openLocalAdmission(f.data, APP, TEST);
	t.after(() => admission.close());
	const models = createFakeModels();
	const run = localRunner({ admission, profile: f.profile, models, mayStart: () => true });
	const key: RunKey = {
		epoch: f.profile.epoch,
		requestId: crypto.randomUUID(),
		step: "reviewer",
		generation: 3,
		attempt: 3,
		memberId: "reviewer",
	};
	const snapshot = {
		taskId: key.requestId,
		projectId: crypto.randomUUID(),
		conversation: 1,
		version: 1,
		memberId: "reviewer",
		attempt: 2,
		sample: "A🙂",
		expected: 3,
	};
	const job: SystemJob = {
		taskId: key.requestId,
		projectId: snapshot.projectId,
		conversation: 1,
		version: 1,
		role: "reviewer",
		memberId: key.memberId,
		epoch: 3,
		attempt: 3,
		policyRevision: 1,
		checkpointRef: 1,
		tools: ["read"],
		system: "P2_SYSTEM_TEAM_ROLE=reviewer.",
		input: "{}",
		model: "faux/faux-1",
		artifact: { ...snapshot, digest: snapshotDigest(snapshot) },
	};
	let count = 0;
	const meter = {
		reserve: () => {
			count++;
		},
		record: () => {},
	};
	await assert.rejects(run({ ...key, generation: 2 }, job, meter, TEST));
	await assert.rejects(run(key, job, meter, TEST), /复核对象/);
	assert.equal(count, 0);
	const artifact = { ...snapshot, memberId: "developer" };
	const digest = snapshotDigest(artifact);
	const result = await run(key, { ...job, artifact: { ...artifact, digest } }, meter, TEST);
	assert.deepEqual(result.outcome, { kind: "review", passed: false, digest, tests: 4 });
	assert.equal(count, 1);
	const approved = models.getModel("faux", "faux-1")!;
	let resolutions = 0;
	models.getAuth = async () => ({
		auth: { baseUrl: ++resolutions === 1 ? approved.baseUrl : "https://changed.invalid/v1" },
	});
	const review = (attempt: number) =>
		run({ ...key, attempt }, { ...job, attempt, artifact: { ...artifact, digest } }, meter, TEST);
	await review(4);
	assert.equal(resolutions, 1, "实际发送不得重新选择认证路由");
	await assert.rejects(review(5), /目的地/);
	assert.equal(resolutions, 2);
	assert.equal(count, 2, "认证后地址与许可不一致不得预扣模型额度");
});

for (const group of ["/", "/service/worker"])
	test(`可见 cgroup 根级内存不足或不可核对时禁止派工：${group}`, async (t) => {
		const f = await localFixture(t);
		const admission = await openLocalAdmission(f.data, APP, TEST);
		t.after(() => admission.close());
		const run = localRunner({ admission, profile: f.profile, models: createFakeModels(), mayStart: () => true });
		const key = {
			epoch: f.profile.epoch,
			requestId: crypto.randomUUID(),
			step: "manager",
			generation: 1,
			attempt: 1,
			memberId: "manager",
		};
		const job: SystemJob = {
			taskId: key.requestId,
			role: "manager",
			memberId: key.memberId,
			epoch: 1,
			attempt: 1,
			projectId: crypto.randomUUID(),
			version: 1,
			conversation: 1,
			policyRevision: 1,
			checkpointRef: 1,
			tools: [],
			system: "P2_SYSTEM_TEAM_ROLE=manager.",
			input: "{}",
			model: "faux/faux-1",
		};
		let calls = 0;
		const meter = {
			reserve: () => {
				calls++;
			},
			record: () => {},
		};
		let maximum = "536870912";
		const read = fs.readFileSync;
		const mock = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, encoding: BufferEncoding) => {
			if (path === "/proc/self/cgroup") return `0::${group}`;
			if (path === "/proc/meminfo") return "MemAvailable: 8388608 kB";
			if (path === "/sys/fs/cgroup/memory.max") return maximum;
			if (path === "/sys/fs/cgroup/memory.current") return "520000000";
			if (String(path).startsWith("/sys/fs/cgroup/service/") && String(path).endsWith("/memory.max")) return "max";
			return read(path, encoding);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(run(key, job, meter, TEST), /内存/);
			maximum = "未知";
			await assert.rejects(run(key, job, meter, TEST), /内存/);
			assert.equal(calls, 0);
			maximum = "1073741824";
			assert.equal((await run(key, job, meter, TEST)).outcome.kind, "plan");
			assert.equal(calls, 1);
		} finally {
			mock.mock.restore();
			syncBuiltinESMExports();
		}
	});

test("一次预算四次受限角色调用，独立尝试和四例复核完成，不自动授权", async (t) => {
	const f = await localFixture(t);
	const requests = record(f.root);
	const personal = "本地正文不应送给系统角色";
	const api = await localSession(f, { resumeText: personal });
	const { change, inspect, target, session } = api;
	const base = join(f.profile.control, "system-runs", session, target);
	assert.equal(existsSync(base), false);
	assert.deepEqual(requests(), []);
	const jobs: ChildProcess[] = [];
	function observe(event: unknown) {
		if (!event || typeof event !== "object" || !("process" in event) || !(event.process instanceof ChildProcess))
			return;
		const child = event.process;
		child.once("spawn", () => {
			if (child.spawnargs.includes("/job.py")) jobs.push(child);
		});
	}
	subscribe("child_process", observe);
	t.after(() => {
		unsubscribe("child_process", observe);
	});
	await change({ action: "start" });
	await poll(
		async () => ["paused", "awaiting_owner"].includes((await inspect()).phase ?? ""),
		7000,
		"受限统计任务完成",
	);
	const { task } = await inspect();
	assert.equal(task?.phase, "awaiting_owner", task?.work?.reason);
	const work = task.work!;
	assert.deepEqual(
		requests().map((r) => r.match(/P2_SYSTEM_TEAM_ROLE=(\w+)/)?.[1]),
		["manager", "operator", "developer", "reviewer"],
	);
	assert.ok(requests().every((r) => !r.includes(personal) && !r.includes("operationId")));
	assert.deepEqual(
		jobs.map((child) => child.spawnargs.at(-1)),
		["developer", "reviewer"],
	);
	for (const child of jobs) {
		assert.equal(child.exitCode, 0);
		assert.ok(child.pid && !existsSync(`/proc/${child.pid}`));
	}
	assert.equal(work.calls, 4);
	assert.ok(work.tokens > 0);
	assert.equal(work.artifacts[0].expected, 2);
	assert.equal(work.review?.tests, 4);
	assert.equal(work.review?.passed, true);
	assert.equal(work.review.digest, work.current);
	assert.notEqual(work.review.memberId, work.artifacts[0].memberId);
	const paths = work.history.map((h) => join(base, h.memberId, String(h.attempt)));
	assert.equal(new Set(paths).size, 4);
	assert.equal(new Set(work.history.map((h) => h.machine)).size, 4);
	for (const [i, h] of work.history.entries()) {
		assert.equal(h.state, "completed");
		assert.match(h.machine ?? "", /^local:/);
		assert.deepEqual(readdirSync(paths[i]), ["context.sqlite"]);
	}
	assert.equal(api.sessions.sessions.value.length, 1);
	await change({ action: "clear" });
	assert.equal(existsSync(base), false);
	assert.deepEqual((await inspect()).task?.work?.review, work.review);
});

test("收窄复核权限阻止首笔请求，不能凭旧预览开工", async (t) => {
	const f = await localFixture(t);
	const requests = record(f.root);
	const api = await localSession(f);
	const { previewId } = await api.control.preview(
		{ target: api.target, change: { action: "start" }, expectedRevision: 1 },
		TEST,
	);
	await api.change({ action: "edit", id: "reviewer", tools: [] }, "defaults");
	await assert.rejects(api.control.confirm({ previewId, operationId: crypto.randomUUID() }, TEST));
	await assert.rejects(api.change({ action: "start" }));
	assert.deepEqual(requests(), []);
	assert.equal((await api.inspect()).task?.work?.calls, 0);
});

test("角色调用额度耗尽时在下一次派发前暂停，重启不能重复获得预算", async (t) => {
	const f = await localFixture(t);
	const requests = record(f.root);
	process.env.P2_SYSTEM_MAX_CALLS = "1";
	const api = await localSession(f);
	await api.change({ action: "start" });
	await poll(async () => (await api.inspect()).phase === "paused", 4000, "预算阻塞");
	const work = (await api.inspect()).task!.work!;
	assert.equal(work.reason, "budget");
	assert.equal(work.calls, 1);
	assert.equal(requests().length, 1);
	const instance = await f.start();
	const owner = instance.browser();
	const control = await holdIn(owner, LocalControl, {}, "owner");
	const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
	await poll(
		async () => (await lookup.inspect({ id: api.target }, TEST))?.progress?.pending === false,
		8000,
		"预算暂停通知签收",
	);
	const next = await control.inspect({ target: api.target }, TEST);
	assert.deepEqual(next.task?.work, work);
	assert.equal(next.canStart, false);
	assert.equal(requests().length, 1);
});
