import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { createFakeModels } from "../../plugins/models/fake.ts";
import { buildContext, initialWork, transition } from "../../plugins/system-team/context.ts";
import type { Task } from "../../plugins/system-team/contract.ts";
import { assigned, initialTeam } from "../../plugins/system-team/roster.ts";
import { prepareProtection } from "../../src/hosts/protected.ts";
import { attemptDirectory, clearSystemContexts, runSystemJob } from "../../src/hosts/system-runner.ts";
import { APP } from "./helpers.ts";

function setup() {
	const task: Task = {
		id: crypto.randomUUID(),
		epoch: 2,
		revision: 2,
		teamRevision: 1,
		phase: "waiting",
		control: "auto",
		note: "owner constraint",
		checkpoint: "",
		slots: assigned(initialTeam()),
		work: initialWork(crypto.randomUUID(), {
			objective: "Unicode count",
			constraints: ["no network"],
			conversation: 1,
		}),
	};

	return { task };
}

test("工作上下文只接收当前角色、原始约束和已冻结产物；预算不足不截断约束", () => {
	const { task } = setup();
	const work = task.work!;
	task.slots.find((m) => m.role === "developer")!.prompt = "private developer text";
	const plan = { operator: "verify", developer: "developer-only hint", reviewer: "check" };
	work.plan = plan;
	work.next = "developer";
	const snapshot = transition(task, { kind: "sample", sample: "A🐈", expected: 2 }, 3).work!.artifacts[0];
	work.next = "reviewer";
	work.artifacts.push(snapshot);
	work.current = snapshot.digest;
	const assignment = buildContext(task, "faux/faux-1");
	assert.equal(assignment.memberId, "reviewer");
	assert.deepEqual(assignment.tools, ["read"]);
	const body = JSON.stringify(assignment);
	assert.match(body, /owner constraint/);
	assert.match(body, /no network/);
	assert.match(body, /A🐈/);
	assert.doesNotMatch(body, /private developer text|developer-only hint/);
	assert.throws(() => buildContext(task, "faux/faux-1", 20));
	work.artifacts[0] = { ...snapshot, conversation: 2 };
	assert.throws(() => buildContext(task, "faux/faux-1"));
	work.artifacts[0] = { ...snapshot, sample: "altered" };
	assert.throws(() => buildContext(task, "faux/faux-1"));
	work.artifacts[0] = snapshot;
	work.next = "manager";
	const manager = buildContext(task, "faux/faux-1");
	assert.doesNotMatch(JSON.stringify(manager), /A🐈|private developer text/);
	assert.deepEqual(manager.tools, []);
	const other = setup();
	other.task.id = task.id;
	assert.notEqual(
		attemptDirectory("root", manager),
		attemptDirectory("root", buildContext(other.task, "faux/faux-1")),
	);
});

test("独立复核必须匹配开发快照，拒绝未验证或来自别的任务的结论", () => {
	const { task } = setup();
	task.work!.next = "reviewer";
	const result = transition(task, { kind: "review", digest: "a".repeat(64), passed: true, tests: 4 }, 2);
	assert.equal(result.phase, "paused");
	assert.equal(result.work?.reason, "invalid");
	assert.equal(result.work?.current, undefined);
});

test(
	"独立虚拟机中开发与复核实际读写、复测 Unicode；Durable 记录分区、断线停止、清理不删产物",
	{ skip: !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 120000 },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "p2-system-context-"));
		const old = process.env.P2_SYSTEM_TEAM,
			image = process.env.P2_SYSTEM_IMAGE;
		process.env.P2_SYSTEM_TEAM = "protected";
		process.env.P2_SYSTEM_IMAGE = process.env.P2_TEST_SYSTEM_IMAGE;
		t.after(() => {
			if (old === undefined) delete process.env.P2_SYSTEM_TEAM;
			else process.env.P2_SYSTEM_TEAM = old;
			if (!image) delete process.env.P2_SYSTEM_IMAGE;
			else process.env.P2_SYSTEM_IMAGE = image;
			rmSync(dir, { recursive: true, force: true });
		});
		const execution = await prepareProtection(APP, dir, false, { dataDir: dir, port: 0, fake: true });
		assert.ok(execution);
		t.after(() => execution.close());
		const models = createFakeModels();
		const { task } = setup();
		const jobs = new Set<string>();
		const machines = new Set<string>();
		let calls = 0;
		for (const role of ["manager", "operator", "developer", "reviewer"] as const) {
			assert.equal(task.work!.next, role);
			const a = buildContext(task, "faux/faux-1");
			const path = attemptDirectory(dir, a);
			jobs.add(path);
			const result = await runSystemJob(
				{ dataDir: dir, execution, models },
				a,
				{
					reserve: () => {
						calls++;
					},
					record: () => {},
				},
				BACKGROUND_CONTEXT,
			);
			assert.ok(readdirSync(path).includes("context.sqlite"));
			machines.add(result.machine);
			Object.assign(task, transition(task, result.outcome, a.attempt));
			task.epoch++;
		}
		assert.equal(calls, 4);
		assert.equal(jobs.size, 4);
		assert.equal(machines.size, 4);
		assert.equal(task.phase, "awaiting_owner");
		assert.equal(task.work?.artifacts[0].expected, 2);
		assert.equal(task.work?.review?.digest, task.work?.current);
		const work = task.work!;
		work.next = "developer";
		const wrong = transition(task, { kind: "sample", sample: "A😀", expected: 3 }, task.epoch++);
		const replacement = fauxProvider({ provider: "second", api: "second-faux", models: [{ id: "verifier" }] });
		replacement.setResponses([fauxAssistantMessage('{"kind":"review","passed":true}')]);
		models.setProvider(replacement.provider);
		wrong.slots.find((m) => m.role === "reviewer")!.model = "second/verifier";
		assert.throws(() => buildContext(wrong, "faux/faux-1"));
		const check = buildContext(wrong, "second/verifier");
		assert.ok(!jobs.has(attemptDirectory(dir, check)));
		const retest = await runSystemJob(
			{ dataDir: dir, execution, models },
			check,
			{
				reserve: () => {
					calls++;
				},
				record: () => {},
			},
			BACKGROUND_CONTEXT,
		);
		assert.ok(!machines.has(retest.machine));
		assert.ok(readdirSync(attemptDirectory(dir, check)).includes("context.sqlite"));
		assert.equal(replacement.getPendingResponseCount(), 0);
		assert.deepEqual(retest.outcome, { kind: "review", passed: false, digest: wrong.work!.current, tests: 4 });
		assert.equal(transition(wrong, retest.outcome, check.attempt).work!.next, "manager");
		task.epoch++;
		work.next = "manager";
		const a = buildContext(task, "faux/faux-1");
		const disconnected = {
			...execution,
			async open(role: Parameters<typeof execution.open>[0]) {
				const vm = await execution.open(role);
				vm.close();
				return vm;
			},
		};
		await assert.rejects(
			runSystemJob(
				{ dataDir: dir, execution: disconnected, models },
				a,
				{
					reserve: () => {
						calls++;
					},
					record: () => {},
				},
				BACKGROUND_CONTEXT,
			),
		);
		assert.equal(calls, 5);
		clearSystemContexts(dir, work.projectId, task.id);
		for (const path of jobs) assert.throws(() => readdirSync(path));
		assert.equal(work.artifacts.length, 1);
	},
);
