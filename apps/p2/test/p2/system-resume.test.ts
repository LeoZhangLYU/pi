import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type Conversation, createRegistry, Harness, type SubmissionDraft } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	awaitWithContext,
	type Ctx,
	createHost,
	BACKGROUND_CONTEXT as ctx,
	defineFacet,
	expectVariant,
	INPUT_ENTRY,
	SERVER,
	Server,
	Session,
} from "@p2/app/v1";
import { MainDoc, SessionLockDoc } from "@p2/app/v1/worker";
import { createP2Models } from "../../plugins/models/models.ts";
import { SessionLock, SessionLocked } from "../../plugins/sessions/contract.ts";
import { serveLocks } from "../../plugins/sessions/locks.ts";
import { buildContext } from "../../plugins/system-team/context.ts";
import { CapabilityResult, type Change, RESULT_ENTRY, type ResultEvent } from "../../plugins/system-team/contract.ts";
import { deliver } from "../../plugins/system-team/delivery.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { requestTool } from "../../plugins/system-team/tool.ts";
import { ResultCommits, receive, stopWaiting } from "../../plugins/system-team/wait.ts";
import { openHostStore } from "../../src/runtime/host-dirs.ts";

function source(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "p2-result-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const session = randomUUID();
	const path = join(dir, "capability-requests.sqlite");
	const open = () => new RequestStore(path, { model: () => true, canGrant: () => true, canUse: () => true });
	const db = open();
	const request = { key: 17, conversation: 3, objective: "统计码点", constraints: [], tool: "text_stats" };
	const target = db.prepare(session, request).id;
	db.close();
	const owner = { actor: "owner:local", connection: new AbortController().signal };
	function cancel() {
		const store = open();
		try {
			const control = store.control!;
			const { previewId } = control.preview(owner, { target, expectedRevision: 1, change: { action: "cancel" } });
			control.confirm(owner, { previewId, operationId: randomUUID() });
		} finally {
			store.close();
		}
	}
	return { path, open, target, session, cancel, request };
}

test("投递记录无法落库时终态和管理收据一同回滚", (t) => {
	const f = source(t);
	const db = new DatabaseSync(f.path);
	try {
		db.exec(
			"CREATE TRIGGER failed_delivery BEFORE INSERT ON system_results BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END",
		);
	} finally {
		db.close();
	}
	assert.throws(f.cancel, /outbox unavailable/);
	const check = f.open();
	try {
		const state = check.control!.inspect(f.target);
		assert.equal(state.task?.phase, "waiting");
		assert.deepEqual(state.history, []);
	} finally {
		check.close();
	}
});

test("未确认结果耐重启；过期代次、错误回执和重复确认不能吞掉其他投递", (t) => {
	const f = source(t);
	f.cancel();
	let store = f.open();
	t.after(() => store.close());
	assert.equal(store.control!.inspect(f.target).task?.phase, "cancelled");
	const pending = store.control!.results.pending();
	assert.equal(pending.length, 1, "取消已落库但没有可重投的事件");
	const [first] = pending;
	assert.equal(first.session, f.session);
	assert.deepEqual(first.event, {
		requestId: f.target,
		eventId: first.event.eventId,
		phase: "cancelled",
		conversation: 3,
		continuationId: 17,
	});
	store.close();
	store = f.open();
	const queue = store.control!.results;
	assert.deepEqual(queue.pending(), pending);
	const receipt = { requestId: f.target, eventId: first.event.eventId, generation: 2, state: "received" as const };
	for (const wrong of [{ generation: 1 }, { requestId: randomUUID() }, { eventId: randomUUID() }]) {
		assert.equal(queue.ack(first, { ...receipt, ...wrong }, 2), false);
		assert.deepEqual(queue.pending(), pending);
	}
	assert.equal(queue.ack(first, receipt, 2), true);
	assert.equal(queue.ack(first, receipt, 2), false);
	store.close();
	store = f.open();
	assert.deepEqual(store.control!.results.pending(), []);
	assert.equal(store.control!.inspect(f.target).history.length, 1);
});

test("来源删除后未执行的准备作废，既有结果不再唤醒或投递", (t) => {
	const f = source(t);
	f.cancel();
	const store = f.open();
	const second = store.prepare(f.session, { ...f.request, key: 18 });
	store.control!.removeMissingSessions(new Set());
	store.close();
	const check = f.open();
	t.after(() => check.close());
	check.control!.removeMissingSessions(new Set([f.session]));
	assert.equal(check.control!.inspect(second.id).task?.phase, "cancelled");
	assert.deepEqual(check.control!.queued(), []);
	assert.deepEqual(check.control!.results.pending(), []);
	assert.equal(check.control!.inspect(f.target).history[0].action, "cancel");
});

async function business(t: TestContext, resumeText: string | undefined = "中🙂é", original = "统计中🙂é") {
	const dir = mkdtempSync(join(tmpdir(), "p2-wait-"));
	const session = randomUUID();
	const store = new RequestStore(":memory:", { model: () => true, canGrant: () => true, canUse: () => true });
	t.after(() => store.close());
	const registry = createRegistry();
	let requestId: string | undefined, continuationId: number | undefined;
	const tool = requestTool(
		async () => {
			throw new Error("unexpected query");
		},
		{
			session,
			request: async (args) => {
				assert.deepEqual(Object.keys(args).sort(), ["constraints", "conversation", "key", "objective", "tool"]);
				continuationId = args.key;
				const summary = store.prepare(session, args);
				requestId = summary.id;
				return summary;
			},
		},
	);
	registry.install({ name: "system-team", tools: [tool] });
	const open = async () => {
		const durable = await Harness.open(
			await openNodeSqliteStorage(join(dir, "business.sqlite")),
			{ registry, models: createP2Models(true) },
			ctx,
		);
		const root = await durable.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: dir } });
		return { durable, root };
	};
	let active = await open();
	t.after(async () => {
		await active.durable.close(ctx);
		rmSync(dir, { recursive: true, force: true });
	});
	const args = { action: "prepare", objective: "统计文本", tool: "text_stats", ...(resumeText ? { resumeText } : {}) };
	const draft: SubmissionDraft = {
		type: "input",
		content: `request_capability ${JSON.stringify(args)}`,
		entry: {
			kind: INPUT_ENTRY,
			data: { author: { kind: "owner", id: "owner", name: "Owner" }, text: original, attachments: [] },
		},
	};
	const answer = await (await active.root.submit(draft, ctx)).wait(ctx);
	await active.root.waitForIdle(ctx);
	assert.equal(answer.status, "done");
	assert.ok(continuationId && requestId);
	const event: ResultEvent = {
		requestId,
		eventId: randomUUID(),
		conversation: active.root.id,
		continuationId,
		phase: "ready",
	};
	const entries = async (root: Conversation = active.root) =>
		(await root.entries({ order: "ascending" }, 50, undefined, ctx)).items.filter((e) => e.kind === RESULT_ENTRY);
	return {
		control: store.control!,
		session,
		event,
		entries,
		get root() {
			return active.root;
		},
		get durable() {
			return active.durable;
		},
		async reopen() {
			await active.durable.close(ctx);
			active = await open();
		},
		submit: (delivery = event, source: string = session) =>
			active.root.commit((tx) => receive(tx, active.root, source, delivery, "resume", ctx), ctx),
	};
}

async function approved(t: TestContext) {
	const f = await business(t);
	const {
		control,
		event: { requestId },
	} = f;
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	for (const role of ["manager", "operator", "developer", "reviewer"] as const) {
		const task = control.inspect(requestId).task!;
		const job = buildContext({ ...task, epoch: task.epoch + 1 }, "faux/faux-1");
		const lease = control.begin(requestId, task.revision, role, "work", job.model);
		const outcomes = {
			manager: { kind: "plan", plan: { operator: "scope", developer: "sample", reviewer: "verify" } },
			operator: { kind: "scope", applicable: true },
			developer: { kind: "sample", sample: "ab", expected: 2 },
			reviewer: { kind: "review", passed: true, tests: 4, digest: job.artifact?.digest ?? "" },
		} as const;
		assert.ok(control.finish(lease, role, { job, outcome: outcomes[role] }));
	}
	const preview = (target: string, change: Change) => {
		const { previewId } = control.preview(actor, {
			target,
			expectedRevision: control.inspect(target).revision,
			change,
		});
		return { previewId, operationId: randomUUID() };
	};
	control.confirm(actor, preview(requestId, { action: "grant_text_stats" }));
	assert.ok(control.verified(control.verifications()[0], 2));
	const [item] = control.results.pending();
	return { ...f, item, actor, preview };
}

test("领取后失信，排空通知未到时也不能用排队前的许可续算", async (t) => {
	const { control, item, root, entries } = await approved(t);
	const { session, event } = item;
	const gate = Promise.withResolvers<void>();
	const blocked = root.commit(() => gate.promise, ctx);
	const lost = new AbortController();
	const commits = new ResultCommits();
	const queued = commits.deliver(
		root,
		session,
		event,
		async () => (lost.signal.aborted ? "retry" : control.delivery(session, event, 2)),
		ctx,
	);
	await Promise.resolve();
	assert.ok(control.results.inFlight(event.requestId));
	lost.abort();
	gate.resolve();
	await blocked;
	assert.equal(await queued, "retry");
	assert.deepEqual(await entries(), []);
	assert.deepEqual(control.results.pending(), [item]);
});

test("领取后失信：已排队的业务事务不得续算或确认签收", async (t) => {
	const { control, item, root, entries } = await approved(t);
	const { session, event } = item;
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const blocked = root.commit(() => {
		started.resolve();
		return gate.promise;
	}, ctx);
	const commits = new ResultCommits();
	let checks = 0;
	const checked = Promise.withResolvers<void>();
	const queued = commits.deliver(
		root,
		session,
		event,
		async () => {
			checks++;
			if (checks === 1) {
				checked.resolve();
				return control.delivery(session, event, 2);
			}
			return "retry";
		},
		ctx,
	);
	await Promise.all([started.promise, checked.promise]);
	assert.ok(control.results.inFlight(event.requestId));
	const draining = control.results.drainAll((issued) => commits.drain(issued.event, ctx));
	assert.equal(control.delivery(session, event, 2), "retry");
	gate.resolve();
	await Promise.all([blocked, assert.rejects(queued, { name: "AbortError" }), draining]);
	assert.equal(checks, 1);
	assert.deepEqual(await entries(), []);
	assert.deepEqual(control.results.pending(), [item]);
});

for (const lost of [true, false])
	test(`投递引用存活期间保持后台启动，${lost ? "失信后迟到回执不能确认" : "正常回执可以签收"}`, async (t) => {
		const { control, item } = await approved(t);
		const { session } = item;
		const host = createHost({ address: Session({ id: session }), principal: SERVER, onError: console.error });
		t.after(() => host.close(ctx));
		let background = false;
		let resumed = false;
		let trusted = true;
		const report = await host.load(
			[
				{
					name: "results",
					facet: defineFacet((facet) => {
						facet.serve(CapabilityResult, () => ({
							variant: "server",
							members: {
								deliver: async ({ requestId, eventId }) => {
									resumed = !background;
									trusted = !lost;
									return { requestId, eventId, generation: 2, state: "received" as const };
								},
								drain: async (key) => ({ ...key, generation: 2 }),
							},
						}));
					}),
				},
			],
			ctx,
		);
		assert.deepEqual(report.failed, []);
		await host.root(async (call) => {
			await deliver(
				control.results,
				(id, event) => (trusted ? control.delivery(id, event) : "retry"),
				() => 2,
				async <T>(_session: string, open: (scope: Ctx) => Promise<T>) => {
					background = true;
					try {
						return await host.root(open, call);
					} finally {
						background = false;
					}
				},
				call,
			);
			assert.deepEqual(control.results.pending(), lost ? [item] : []);
			assert.equal(resumed, false, "后台引用存活期间已丢失启动原因");
			assert.equal(background, false);
		}, ctx);
	});

for (const revoke of [true, false])
	test(`${revoke ? "撤销许可" : "收窄成员权限"}与已获准但仍在排队的业务提交交错，不按旧许可统计`, async (t) => {
		const { control, item, actor, preview, root, entries } = await approved(t);
		const { event, session } = item;
		const input = revoke
			? preview(event.requestId, { action: "revoke_text_stats" })
			: preview("defaults", { action: "edit", id: "reviewer", tools: [] });
		const commits = new ResultCommits();
		const gate = Promise.withResolvers<void>();
		const blocked = root.commit(() => gate.promise, ctx);
		const queued = commits.deliver(
			root,
			session,
			event,
			async () => {
				const permission = control.delivery(session, event, 2);
				assert.equal(permission, "resume");
				return permission;
			},
			ctx,
		);
		await Promise.resolve();
		const stopped = assert.rejects(queued, { name: "AbortError" });
		assert.equal(control.allowed(session, 1), true);
		const applying = control.confirm(actor, input, (issued) => commits.drain(issued.event, ctx));
		const allowedDuringDrain = control.allowed(session, 1);
		try {
			assert.equal(control.receipt(actor, input.operationId), null, "业务事务还没退出就发出了撤权回执");
			assert.equal(control.delivery(session, event, 2), "retry");
		} finally {
			gate.resolve();
		}
		await Promise.all([blocked, stopped, applying]);
		assert.equal(allowedDuringDrain, false, "排空期间仍允许声明和调用统计");
		assert.ok(control.receipt(actor, input.operationId));
		assert.equal(control.allowed(session, 1), false);
		assert.deepEqual(await entries(), [], "撤权成功后旧统计仍然落账");
	});

test("锁定会话须拦住已核准但还在传输的续算，解锁后才能重新领取", { timeout: 10000 }, async (t) => {
	const { control, item, root, entries } = await approved(t);
	const { event, session } = item;
	const dir = mkdtempSync(join(tmpdir(), "p2-lock-result-"));
	const store = await openHostStore(dir, { outbox: false }, ctx);
	const host = createHost({ address: Server(), principal: SERVER, store, onError: console.error });
	t.after(async () => {
		await host.close(ctx);
		await store.close(ctx);
		rmSync(dir, { recursive: true, force: true });
	});
	const commits = new ResultCommits();
	const report = await host.load(
		[
			{ name: "locks", facet: defineFacet(serveLocks) },
			{
				name: "results",
				facet: defineFacet((_host, self) => {
					self.contribute(SessionLocked, {
						results: (id, call) =>
							control.results.drainSession(id, (issued) => commits.drain(issued.event, call)),
					});
				}),
			},
		],
		ctx,
	);
	assert.deepEqual(report.failed, []);
	const held = Promise.withResolvers<void>();
	const pending = commits
		.deliver(
			root,
			session,
			event,
			async (context) => {
				const permission = control.delivery(session, event, 2);
				assert.equal(permission, "resume");
				await awaitWithContext(held.promise, context);
				return permission;
			},
			ctx,
		)
		.catch((error: unknown) => {
			if (!(error instanceof Error && error.name === "AbortError")) throw error;
		});
	await host.root(
		async (call) => {
			const locks = expectVariant(await call.get(SessionLock, {}), "owner");
			await locks.set(
				{ session, lock: { mcp: [], projectMcp: false, instructions: false, capabilities: [] } },
				call,
			);
			held.resolve();
			await pending;
			assert.deepEqual(await entries(), [], "锁定后仍按旧资格统计");
			await locks.set({ session, lock: null }, call);
		},
		ctx,
		{ principal: { kind: "owner", access: "local" } },
	);
	await commits.deliver(root, session, event, async () => control.delivery(session, event, 2), ctx);
	assert.deepEqual(
		(await entries()).map((e) => e.data),
		[{ requestId: event.requestId, phase: "ready", count: 4 }],
	);
});

test("撤权核对断线不报告成功，迟到回执需核对原操作且不会重算", async (t) => {
	const { control, item, root, actor, preview, entries } = await approved(t);
	const { event, session } = item;
	const commits = new ResultCommits();
	const check = async () => control.delivery(session, event, 2);
	const input = preview(event.requestId, { action: "revoke_text_stats" });
	await commits.deliver(root, session, event, check, ctx);
	await assert.rejects(
		async () =>
			control.confirm(actor, input, async () => {
				throw new Error("disconnected");
			}),
		/disconnected/,
	);
	assert.equal(control.receipt(actor, input.operationId), null);
	assert.throws(() => control.confirm(actor, input));
	await commits.deliver(root, session, event, check, ctx);
	const confirmed = await control.confirm(actor, input, (issued) => commits.drain(issued.event, ctx));
	assert.deepEqual(control.receipt(actor, input.operationId), confirmed);
	assert.equal(control.delivery(session, event, 2), "retry");
	assert.equal(control.results.ack(item, { ...event, state: "received", generation: 2 }, 2), false);
	assert.equal(control.results.pending()[0].event.phase, "revoked");
	assert.deepEqual(
		(await entries()).map((e) => e.data),
		[{ requestId: event.requestId, phase: "ready", count: 4 }],
	);
});

test("业务等待点、写入后事务中断、签收丢失分别重启，重投仅提交一次且没有模型输入", async (t) => {
	const f = await business(t);
	const before = (await f.root.context(ctx)).messages;
	await f.reopen();
	await assert.rejects(
		f.root.commit(async (tx) => {
			assert.equal(await receive(tx, f.root, f.session, f.event, "resume", ctx), "received");
			throw new Error("before commit");
		}, ctx),
		/before commit/,
	);
	await f.reopen();
	assert.deepEqual(await f.entries(), []);
	assert.equal(await f.submit(), "received");
	assert.equal((await f.durable.inspect(ctx)).scheduling, "paused", "仅回传结果不能开启业务调度");
	const result = await f.entries();
	assert.deepEqual(
		result.map((e) => e.data),
		[{ requestId: f.event.requestId, phase: "ready", count: 4 }],
	);
	await f.reopen();
	for (const id of [f.event.eventId, randomUUID()])
		assert.equal(await f.submit({ ...f.event, eventId: id }), "received");
	assert.deepEqual(await f.entries(), result);
	assert.deepEqual((await f.root.context(ctx)).messages, before);
	const submissions = await f.root.commit((tx) => tx.scanSubmissions({ conversationId: f.root.id }, 20), ctx);
	assert.deepEqual(submissions.items.map((s) => s.type).sort(), ["input", "write"]);
});

for (const change of ["新消息", "重置", "停止", "无等待要求", "原文不匹配", "已撤销"] as const)
	test(`业务${change}后重启，旧结果只显示状态，不自动统计`, async (t) => {
		const f = await business(t, change === "无等待要求" ? "" : change === "原文不匹配" ? "模型猜测" : undefined);
		if (change === "新消息") await (await f.root.submit({ type: "input", content: "改成其他任务" }, ctx)).wait(ctx);
		if (change === "重置") await f.root.reset(undefined, ctx);
		if (change === "停止") await stopWaiting(f.durable, f.root.id, ctx);
		if (change === "已撤销") await f.submit({ ...f.event, phase: "revoked", eventId: randomUUID() });
		await f.reopen();
		await f.submit();
		await f.submit();
		assert.deepEqual(
			(await f.entries()).map((e) => e.data),
			[{ requestId: f.event.requestId, phase: change === "已撤销" ? "revoked" : "ready" }],
		);
	});

test("资格不齐时新请求与原来受影响的任务都返回原因", (t) => {
	const f = source(t);
	const store = f.open();
	t.after(() => store.close());
	const control = store.control!;
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const { previewId } = control.preview(actor, {
		target: "defaults",
		expectedRevision: 1,
		change: { action: "edit", id: "developer", tools: ["read"] },
	});
	control.confirm(actor, { previewId, operationId: randomUUID() });
	const second = store.prepare(f.session, { ...f.request, key: 18 });
	const pending = control.results.pending();
	assert.equal(pending.find((d) => d.event.requestId === second.id)?.event.reason, "permissions");
	assert.equal(pending.find((d) => d.event.requestId === f.target)?.event.reason, "permissions");
});

test("执行中收窄权限，要等旧执行停止才投递原因；主动暂停不算执行失败", (t) => {
	const f = source(t);
	const store = f.open();
	t.after(() => store.close());
	const control = store.control!;
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	const lease = control.begin(f.target, 1, "manager");
	const pause = control.preview(actor, { target: f.target, expectedRevision: 2, change: { action: "pause" } });
	control.confirm(actor, { previewId: pause.previewId, operationId: randomUUID() });
	assert.equal(control.finish(lease, "late"), false);
	assert.deepEqual(control.results.pending(), []);
	const id = store.prepare(f.session, { ...f.request, key: 18 }).id;
	const active = control.begin(id, 1, "manager");
	const restrict = control.preview(actor, {
		target: "defaults",
		expectedRevision: 1,
		change: { action: "edit", id: "reviewer", tools: [] },
	});
	control.confirm(actor, { previewId: restrict.previewId, operationId: randomUUID() });
	assert.equal(control.results.outstanding(id), false);
	assert.equal(control.finish(active, "late"), false);
	const item = control.results.pending().find((d) => d.event.requestId === id);
	assert.equal(item?.event.reason, "permissions");
	assert.equal(control.delivery(f.session, item!.event), "notify");
});

for (const restarting of [false, true])
	test(`主动暂停后${restarting ? "停机中重启再" : ""}改派和交还，不应发布自动阻塞或用掉等待点`, (t) => {
		const f = source(t);
		let store = f.open();
		t.after(() => store.close());
		const actor = { actor: "owner:local", connection: new AbortController().signal };
		const change = (change: Change) => {
			const control = store.control!;
			const { previewId } = control.preview(actor, {
				target: f.target,
				expectedRevision: control.inspect(f.target).revision,
				change,
			});
			control.confirm(actor, { previewId, operationId: randomUUID() });
		};
		const lease = store.control!.begin(f.target, 1, "manager");
		change({ action: "pause" });
		if (restarting) {
			store.close();
			store = f.open();
		} else assert.equal(store.control!.finish(lease, "late"), false);
		assert.deepEqual(store.control!.results.pending(), []);
		assert.equal(store.control!.inspect(f.target).task?.work?.history[0].state, "interrupted");
		change({ action: "reassign", role: "reviewer", id: "reviewer" });
		assert.deepEqual(store.control!.results.pending(), []);
		change({ action: "return" });
		assert.equal(store.control!.inspect(f.target).task?.phase, "waiting");
	});

test("自动准备受阻返回原因，接管和交还不会再投递过时阻塞结果", (t) => {
	const f = source(t);
	const store = f.open();
	const control = store.control!;
	control.pauseQueued(control.queued()[0], "budget");
	store.close();
	const after = f.open();
	t.after(() => after.close());
	const next = after.control!;
	const [item] = next.results.pending();
	assert.ok(item, "用户不知道为什么不能完成");
	assert.equal(item.event.phase, "paused");
	assert.equal(item.event.reason, "budget");
	assert.equal(next.delivery(f.session, item.event), "notify");
	const actor = { actor: "owner:local", connection: new AbortController().signal };
	for (const action of ["takeover", "return"] as const) {
		const { previewId } = next.preview(actor, {
			target: f.target,
			expectedRevision: next.inspect(f.target).revision,
			change: { action },
		});
		next.confirm(actor, { previewId, operationId: randomUUID() });
		assert.deepEqual(next.results.pending(), []);
		assert.equal(next.delivery(f.session, item.event), "retry");
	}
});

test("已启用后权限收窄仍要告知，重新授权只更新状态，不重复业务计算", async (t) => {
	const f = await business(t);
	const paused = { ...f.event, phase: "paused", reason: "permissions", eventId: randomUUID() } as const;
	const reapproved = { ...f.event, eventId: randomUUID() };
	await f.submit();
	await f.submit(paused);
	await f.reopen();
	await f.submit(reapproved);
	await f.submit(paused);
	await f.submit(reapproved);
	const { requestId } = f.event;
	assert.deepEqual(
		(await f.entries()).map((e) => e.data),
		[
			{ requestId, phase: "ready", count: 4 },
			{ requestId, phase: "paused", reason: "permissions" },
			{ requestId, phase: "ready" },
		],
	);
});

test("同一事件不能改为另一种终态重复写入", async (t) => {
	const f = await business(t);
	await f.submit();
	await f.submit({ ...f.event, phase: "revoked" });
	assert.equal((await f.entries()).length, 1);
});

test("错误来源、任务、分支、锁定不会续算或跨分支写入", async (t) => {
	const f = await business(t);
	assert.equal(await f.submit(f.event, randomUUID()), "retry");
	assert.equal(await f.submit({ ...f.event, continuationId: f.event.continuationId + 1 }), "retry");
	const other = await f.durable.createConversation({ ownership: { kind: "ownerless" } }, ctx);
	await f.root.commit(async (tx) => {
		const main = await tx.doc(MainDoc);
		main.conversation = other.id;
		main.branches.push({ conversation: other.id, label: null });
	}, ctx);
	assert.equal(await f.submit(), "inactive");
	assert.deepEqual(await f.entries(other), []);
	await f.root.commit(async (tx) => {
		(await tx.doc(MainDoc)).conversation = f.root.id;
		(await tx.doc(SessionLockDoc)).lock = { mcp: [], projectMcp: false, instructions: false, capabilities: [] };
	}, ctx);
	assert.equal(await f.submit(), "retry");
	assert.deepEqual(await f.entries(), []);
});
