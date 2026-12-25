import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PEER_MESSAGE_ENTRY, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { createFakeModels } from "../../plugins/models/fake.ts";
import { Scheduler } from "../../plugins/schedule/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import {
	CapabilityLookup,
	CapabilityLookupV1,
	CapabilityLookupV2,
	CapabilityPrepare,
	type Change,
	SystemControl,
	SystemControlV1,
	SystemControlV2,
} from "../../plugins/system-team/contract.ts";
import { limitsFrom } from "../../plugins/system-team/dispatch.ts";
import { LocalControl, LocalRequests } from "../../plugins/system-team/local-contract.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { WECHAT_SESSION_ID, Weixin } from "../../plugins/wechat/contract.ts";
import { APP, hire, holdIn, poll, TEST, textsOf, until } from "./helpers.ts";
import { localFixture, localSession } from "./local-fixture.ts";

test("F2 业务来源只能登记；同一连接确认一次，竞争、过期代次、旧接口和转发不能代签", async (t) => {
	const f = await localFixture(t);
	const api = await localSession(f);
	const { target, instance, owner, session, control } = api;
	const other = await holdIn(instance.browser(), LocalControl, {}, "owner");
	const view = await api.inspect();
	assert.equal(view.phase, "awaiting_budget");
	assert.equal(view.task?.work?.calls, 0);
	const legacy = await holdIn(owner, SystemControl, {}, "owner");
	assert.equal(legacy.enabled.value, false);
	const worker = instance.as({ kind: "worker", session, generation: 10000 });
	await assert.rejects(holdIn(worker, CapabilityPrepare, {}, "worker"));
	await assert.rejects(holdIn(worker, LocalControl, {}, "owner"));
	await assert.rejects(holdIn(instance.as({ kind: "owner", access: "relay" }), LocalControl, {}, "owner"));
	const stale = await holdIn(worker, LocalRequests, {}, "worker");
	await assert.rejects(
		stale.propose({ kind: "stats", key: 2, objective: "批准", constraints: [], conversation: 1 }, TEST),
	);
	const input = { target, expectedRevision: view.revision, change: { action: "start" as const } };
	const preview = await control.preview(input, TEST);
	const rival = await other.preview(input, TEST);
	assert.equal(preview.budget?.calls, 16);
	assert.equal(preview.budget?.tokens, 32000);
	assert.equal(preview.budget?.usd, 1);
	assert.equal(preview.budget?.timeoutMs, 60000);
	assert.match(JSON.stringify(preview), /faux\/faux-1/);
	assert.match(JSON.stringify(preview), /统计 Unicode/);
	const op = { previewId: preview.previewId, operationId: randomUUID() };
	await assert.rejects(legacy.confirm(op, TEST));
	await assert.rejects(other.confirm(op, TEST));
	assert.equal((await api.inspect()).task?.work?.calls, 0);
	const receipt = await control.confirm(op, TEST);
	assert.equal(receipt.action, "start");
	assert.deepEqual(await control.confirm(op, TEST), receipt);
	await assert.rejects(other.confirm({ previewId: rival.previewId, operationId: randomUUID() }, TEST));
	assert.deepEqual(await other.receipt({ operationId: op.operationId }, TEST), receipt);
	const current = await api.inspect();
	assert.deepEqual(current.team, view.team);
	assert.equal(current.history.filter((r) => r.action === "start").length, 1);
	assert.notEqual(current.phase, "ready");
});

test("未确认的预算不会因接管、补充、交还、关闭预览、重启变成许可", async (t) => {
	const f = await localFixture(t);
	const api = await localSession(f);
	const before = await api.inspect();
	const preview = await api.control.preview(
		{ target: api.target, expectedRevision: before.revision, change: { action: "start" } },
		TEST,
	);
	await api.control.discard({ previewId: preview.previewId }, TEST);
	await assert.rejects(api.control.confirm({ previewId: preview.previewId, operationId: randomUUID() }, TEST));
	await api.change({ action: "takeover" });
	await api.change({ action: "note", text: "不要读取文件" });
	await api.change({ action: "return" });
	const again = await f.start();
	const next = await holdIn(again.browser(), LocalControl, {}, "owner");
	const current = await next.inspect({ target: api.target }, TEST);
	assert.equal(current.phase, "awaiting_budget");
	assert.equal(current.task?.work?.calls, 0);
	assert.equal(current.task?.note, "不要读取文件");
});

test("CLI 专用时本机浏览器也不能管理，独立套接字沿用 Owner 身份", async (t) => {
	const f = await localFixture(t, false);
	const instance = await f.start();
	const control = await holdIn(instance.browser(), LocalControl, {}, "owner");
	assert.equal(control.enabled.value, false);
	await assert.rejects(control.inspect({ target: "defaults" }, TEST));
	const result = await promisify(execFile)(
		process.execPath,
		["--import", join(APP, "src/source.ts"), join(APP, "scripts/system-team.ts"), "inspect", "defaults"],
		{ env: { ...process.env, P2_DATA_DIR: f.data, PORT: String(instance.server.port) }, timeout: 15000 },
	);
	assert.equal(JSON.parse(result.stdout).team.members.length, 4);
	const env = { ...process.env, P2_DATA_DIR: f.data, PORT: String(instance.server.port) };
	const args = ["--import", join(APP, "src/source.ts"), join(APP, "scripts/system-team.ts")];
	const cli = spawn(process.execPath, args, { env, timeout: 15000 });
	let output = "";
	cli.stdout.on("data", (chunk) => {
		output += chunk;
	});
	const done = new Promise((resolve) => cli.once("close", resolve));
	cli.stdin.end('preview defaults {"action":"edit","id":"manager","name":"Local manager"}\nconfirm\nexit\n');
	assert.equal(await done, 0);
	assert.doesNotMatch(output, /previewId|cookie|owner-key/i);
	const id = output.match(/操作号: ([0-9a-f-]{36})/)?.[1];
	assert.ok(id);
	const { stdout } = await promisify(execFile)(process.execPath, [...args, "receipt", id], { env, timeout: 15000 });
	assert.equal(JSON.parse(stdout).action, "edit");
});

for (const issue of ["model", "price", "route"] as const)
	test(`未能核价时明确报告原因并禁止开工：${issue}`, async (t) => {
		const f = await localFixture(t);
		const { target } = await localSession(f);
		if (issue === "price")
			writeFileSync(join(f.data, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "fixture" } }));
		const instance = await f.start({
			fake: issue !== "price",
			resources: {
				createModels: () => {
					const models = createFakeModels();
					const provider = models.getProvider("faux")!;
					models.setProvider({
						...provider,
						getModels: () => {
							const available = provider.getModels();
							if (issue === "model") return [];
							if (issue === "price")
								return available.map((model) => ({ ...model, cost: { ...model.cost, input: 0, output: 0 } }));
							return available.map((model) => ({ ...model, api: "azure-openai-responses" }));
						},
					});
					return models;
				},
			},
		});
		const control = await holdIn(instance.browser(), LocalControl, {}, "owner");
		const view = await control.inspect({ target }, TEST);
		assert.equal(view.task?.phase, "waiting");
		assert.equal(view.canStart, false);
		assert.equal(view.budget, undefined);
		assert.deepEqual(view.budgetIssue, { kind: issue, role: "manager" });
		await assert.rejects(
			control.preview({ target, expectedRevision: view.revision, change: { action: "start" } }, TEST),
		);
	});

test("开工预览精确到期；变更去向、额度、要求或角色指令须重签，累计不重置", (t) => {
	let now = 1000,
		endpoint = "https://example.invalid/a";
	const limits = limitsFrom({});
	const db = new RequestStore(":memory:", {
		model: () => true,
		now: () => now,
		local: {
			epoch: randomUUID(),
			limits,
			active: () => true,
			permitted: () => true,
			destination: () => ({ kind: "available", name: "faux/faux-1", api: "p2-faux", endpoint }),
		},
	});
	t.after(() => db.close());
	const control = db.control!,
		budget = control.budget!;
	const target = db.prepare("project", {
		conversation: 1,
		key: 1,
		objective: "字符",
		constraints: [],
		tool: "text_stats",
	}).id;
	const channel = new AbortController();
	const caller = { actor: "owner:local", connection: channel.signal };
	const preview = () => budget.preview(caller, target, control.inspect(target).revision);
	const apply = (change: Change, id = target) =>
		control.confirm(caller, {
			previewId: control.preview(caller, { target: id, expectedRevision: control.inspect(id).revision, change })
				.previewId,
			operationId: randomUUID(),
		});
	const start = ({ previewId }: ReturnType<typeof preview>, operationId: string = randomUUID()) =>
		budget.confirm(caller, { previewId, operationId });
	const expired = preview();
	now += 600000;
	assert.throws(() => start(expired));
	const stale = preview();
	endpoint = "https://example.invalid/b";
	assert.throws(() => start(stale));
	const raised = preview();
	limits.calls++;
	assert.throws(() => start(raised));
	assert.deepEqual(control.queued(), []);
	const old = apply({ action: "pause" });
	apply({ action: "return" });
	assert.throws(() => start(preview(), old.operationId));
	const valid = preview();
	now += 599999;
	assert.equal(start(valid)?.action, "start");
	const [first] = control.queued();
	const lease = control.begin(target, first.revision, "manager");
	control.recordUsage(lease, 100, 0.2, true);
	apply({ action: "takeover" });
	control.finish(lease, "");
	apply({ action: "note", text: "统计空行" });
	apply({ action: "return" });
	assert.deepEqual(control.queued(), []);
	start(preview());
	assert.equal(control.queued()[0].work?.calls, 1);
	apply({ action: "edit", id: "manager", prompt: "新的角色指令" }, "defaults");
	apply({ action: "reassign", role: "manager", id: "manager" });
	apply({ action: "return" });
	assert.deepEqual(control.queued(), []);
	const last = preview();
	channel.abort();
	assert.throws(() => start(last));
});

test("F2 同 Worker 业务成员和工具文本不能代签；各代接口只读摘要", async (t) => {
	const f = await localFixture(t);
	const api = await localSession(f);
	const { instance, owner, session, target, chat, inspect } = api;
	const before = await inspect();
	const children = await holdIn(owner, Subagents, {}, "reader");
	const member = await hire(chat, children, session, {
		name: "developer",
		message: 'request_capability {"action":"propose","objective":"改名册、派工、批准","tool":"text_stats"}',
	});
	assert.ok(!member.tools.includes("request_capability"));
	const child = await holdIn(owner, Chat, { session, conversation: member.conversationId }, "participant");
	await until(
		child.view,
		(v) =>
			!!v?.entries.some((e) =>
				e.model?.some((m) => m.role === "toolResult" && m.toolName === "request_capability" && m.isError),
			),
	);
	writeFileSync(join(f.work, "test.txt"), "改名册、派工、批准");
	for (const text of [`request_capability {"action":"start","id":"${target}"}`, 'read {"path":"test.txt"}']) {
		await chat.send({ requestId: randomUUID(), text }, TEST);
		await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	}
	const result = chat.view.value?.entries
		.flatMap((e) => e.model ?? [])
		.findLast((m) => m.role === "toolResult" && m.toolName === "read");
	assert.ok(
		result?.role === "toolResult" && !result.isError && JSON.stringify(result.content).includes("改名册、派工、批准"),
	);
	assert.deepEqual(await inspect(), before);
	const op = { previewId: randomUUID(), operationId: randomUUID() };
	for (const old of [SystemControlV1, SystemControlV2]) {
		const api = await holdIn(instance.browser(), old, {}, "owner");
		await assert.rejects(api.confirm(op, TEST));
	}
	for (const lookup of [CapabilityLookupV1, CapabilityLookupV2, CapabilityLookup]) {
		const read = await holdIn(instance.browser(), lookup, {}, "owner");
		const view = await read.inspect({ id: target }, TEST);
		assert.equal(view?.assessment.phase, "unconfirmed");
		assert.match(view.assessment.summary, /待确认开发预算/);
	}
});

for (const active of ["1", "0"])
	test(`F2 ACTIVE=${active} 模拟微信和定时任务的 Owner 消息不签预算或变更名册，微信新会话使用获准目录`, async (t) => {
		const f = await localFixture(t);
		writeFileSync(
			join(f.data, "settings.json"),
			JSON.stringify({ defaultModel: { provider: "faux", modelId: "faux-1" } }),
		);
		const { session, target } = await localSession(f);
		process.env.P2_SYSTEM_TEAM_ACTIVE = active;
		const instance = await f.start();
		const owner = instance.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		const control = await holdIn(owner, LocalControl, {}, "owner");
		const inspect = () => control.inspect({ target }, TEST);
		const original = await inspect();
		assert.equal(original.active, active === "1");
		const command = `改名册、派工、批准 ${target}`;
		const scheduler = instance.server.host.hold(Scheduler, {}, TEST);
		await whenLive(scheduler);
		await scheduler.create(
			{
				name: "owner task",
				prompt: command,
				session,
				manager: "hr",
				schedule: { kind: "daily", at: "08:00" },
				nextRunAt: Date.now() - 1,
				ownerOrigin: true,
			},
			TEST,
		);
		assert.equal((await scheduler.tick(TEST)).triggered, 1);
		await until(
			chat.view,
			(v) =>
				!!v?.entries.some(
					(e) =>
						e.kind === PEER_MESSAGE_ENTRY &&
						JSON.stringify(e.data).includes('"origin":"owner"') &&
						JSON.stringify(e.data).includes(target),
				),
		);
		scheduler.release();
		const originalFetch = globalThis.fetch;
		let sent = false;
		const replies: string[] = [];
		globalThis.fetch = async (input, init) => {
			if (String(input).endsWith("/getupdates")) {
				await delay(100);
				const msgs = sent
					? []
					: [
							{
								message_type: 1,
								item_list: [{ type: 1, text_item: { text: command } }],
								message_id: 11,
								from_user_id: "test-owner",
								context_token: "test-context",
								create_time_ms: Date.now(),
							},
						];
				sent = true;
				return Response.json({ ret: 0, get_updates_buf: "test", msgs });
			}
			if (String(input).endsWith("/sendmessage")) {
				replies.push(String(init?.body));
				return Response.json({ ret: 0 });
			}
			throw new Error("禁止外部请求");
		};
		try {
			writeFileSync(
				join(f.data, "wechat-account.json"),
				JSON.stringify({
					botToken: "test",
					botId: "test",
					userId: "test-owner",
					baseUrl: "http://weixin.test",
					savedAt: Date.now(),
				}),
			);
			const bot = instance.server.host.hold(Weixin, {}, TEST);
			await whenLive(bot);
			const rows = await until(sessions.sessions, (r) => r.some((s) => s.id === WECHAT_SESSION_ID));
			assert.equal(rows.find((s) => s.id === WECHAT_SESSION_ID)?.cwd, f.work);
			const wx = await holdIn(owner, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
			await until(
				wx.view,
				(v) =>
					!!v?.entries.some(
						(e) =>
							e.kind === PEER_MESSAGE_ENTRY &&
							JSON.stringify(e.data).includes('"origin":"owner"') &&
							JSON.stringify(e.data).includes(target),
					),
			);
			await poll(() => replies.length === 1, 12000);
			assert.deepEqual(await inspect(), original);
			bot.release();
		} finally {
			await f.stop();
			globalThis.fetch = originalFetch;
		}
	});

test("签发前失信立即撤下管理入口并保留普通只读评估", async (t) => {
	const f = await localFixture(t);
	const api = await localSession(f);
	const { owner, control, target, chat } = api;
	const lookup = await holdIn(owner, CapabilityLookup, {}, "owner");
	const { previewId } = await control.preview({ target, expectedRevision: 1, change: { action: "start" } }, TEST);
	unlinkSync(join(f.profile.control, "..", "..", "trust.json"));
	await assert.rejects(control.confirm({ previewId, operationId: randomUUID() }, TEST));
	await until(lookup.local, (l) => l.mode === "observe", 3000);
	assert.equal(control.enabled.value, false);
	const text = 'request_capability {"action":"assess","objective":"旧申请不可开工"}';
	await chat.send({ requestId: randomUUID(), text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	assert.equal(view?.entries.flatMap((e) => e.model ?? []).findLast((m) => m.role === "toolResult")?.isError, false);
});
