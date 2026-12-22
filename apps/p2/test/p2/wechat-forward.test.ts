// The Weixin bot's answer watch (fake provider): a completed answer in the bot session's main conversation reaches
// Weixin without an inbound message of its own — a scheduled task's result, say — and each answer goes out once.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Held, type Host, PEER_MESSAGE_ENTRY, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { ModelConfig } from "../../plugins/models/contract.ts";
import { Scheduler } from "../../plugins/schedule/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { CapabilityLookup } from "../../plugins/system-team/contract.ts";
import { MessageTrace } from "../../plugins/trace/contract.ts";
import { WECHAT_SESSION_ID, WechatDelivery, Weixin } from "../../plugins/wechat/contract.ts";
import { type Fixture, hire, holdIn, poll, startFixture, textsOf, until } from "./helpers.ts";

/** A JSON response as the fake backend sends it. */
const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/** Whether the conversation has no run going. */
const idle = (view: ConversationView | null | undefined): boolean =>
	(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run === undefined;

/** The system sections in effect: the latest value of each, replayed from `pi.system` entries. */
function sections(view: ConversationView | null | undefined): Record<string, string> {
	const result: Record<string, string> = {};
	for (const entry of view?.entries ?? []) {
		for (const message of entry.model ?? []) {
			if (message.role !== "system" || !("sections" in message)) continue;
			for (const [key, value] of Object.entries(
				(message as { sections?: Record<string, string | null> }).sections ?? {},
			)) {
				if (value === null) delete result[key];
				else result[key] = value;
			}
		}
	}
	return result;
}

describe("wechat answer forwarding (fake provider)", () => {
	let fixture: Fixture;
	let server: Host;
	let app: Host;
	let bot: Held<typeof Weixin>;
	let sessions: RefIn<typeof Sessions, "owner">;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;
	/** The texts the bot posted to Weixin (`sendmessage`). */
	const sent: string[] = [];
	/** The conversation tokens those sends carried. */
	const contexts: (string | undefined)[] = [];
	/** How many messages the signed-in owner sent (one, so the task's answer has no message of its own). */
	let inbound = 0;
	const originalFetch = globalThis.fetch;
	const previous = process.env.P2_SYSTEM_TEAM;
	let confirmation: string | undefined;

	before(async () => {
		process.env.P2_SYSTEM_TEAM = "observe";
		fixture = await startFixture();
		server = fixture.server.host;
		app = fixture.browser();
		// The bot session takes the owner's default model; with none it falls back to a model this machine cannot run.
		// Point the default at the fake provider before the bot creates the session.
		await writeFile(
			join(fixture.dataDir, "settings.json"),
			JSON.stringify({ defaultModel: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }),
		);
		const models = server.hold(ModelConfig, {}, BACKGROUND_CONTEXT);
		await whenLive(models);
		await until(models.snapshot, (value) => value?.settings?.defaultModel?.provider === "faux");
		models.release();

		await writeFile(
			join(fixture.dataDir, "wechat-account.json"),
			JSON.stringify({
				botToken: "token",
				botId: "bot",
				userId: "owner-1",
				baseUrl: "http://weixin.test",
				savedAt: Date.now(),
			}),
		);
		let polls = 0;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/ilink/bot/getupdates")) {
				await sleep(250);
				polls++;
				const msgs =
					polls === 1
						? [
								{
									message_type: 1,
									item_list: [{ type: 1, text_item: { text: "hello" } }],
									message_id: 11,
									from_user_id: "owner-1",
									context_token: "ctx-1",
									create_time_ms: Date.now(),
								},
								// A stranger: the bot serves its signed-in owner only, so this must neither reach the agent
								// nor replace the reply context with the stranger's conversation.
								{
									message_type: 1,
									item_list: [{ type: 1, text_item: { text: "stranger secret" } }],
									message_id: 12,
									from_user_id: "stranger-2",
									context_token: "ctx-evil",
									create_time_ms: Date.now(),
								},
								// A message naming no sender at all: it matches no owner, though it would match an empty id.
								{
									message_type: 1,
									item_list: [{ type: 1, text_item: { text: "anonymous instruction" } }],
									message_id: 13,
									create_time_ms: Date.now(),
								},
							]
						: [];
				if (confirmation) {
					msgs.push({
						message_type: 1,
						item_list: [{ type: 1, text_item: { text: confirmation } }],
						message_id: 14,
						from_user_id: "owner-1",
						context_token: "ctx-2",
						create_time_ms: Date.now(),
					});
					confirmation = undefined;
				}
				inbound += msgs.filter((msg) => msg.from_user_id === "owner-1").length;
				return json({ ret: 0, get_updates_buf: "buf", msgs });
			}
			if (url.endsWith("/ilink/bot/sendmessage")) {
				const body = JSON.parse(String(init?.body)) as {
					msg: { item_list: { text_item: { text: string } }[]; context_token?: string };
				};
				sent.push(body.msg.item_list[0]!.text_item.text);
				contexts.push(body.msg.context_token);
				return json({ ret: 0 });
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;

		bot = server.hold(Weixin, {}, BACKGROUND_CONTEXT);
		await whenLive(bot);
		sessions = await holdIn(app, Sessions, {}, "owner");
		await until(sessions.sessions, (rows) => rows?.some((row) => row.id === WECHAT_SESSION_ID) === true);
		chat = await holdIn(app, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
		children = await holdIn(app, Subagents, {}, "reader");
	});
	after(async () => {
		globalThis.fetch = originalFetch;
		if (previous === undefined) delete process.env.P2_SYSTEM_TEAM;
		else process.env.P2_SYSTEM_TEAM = previous;
		await fixture?.close();
	});

	it("forwards the inbound answer and a scheduled task's answer, each exactly once", async () => {
		// The fake provider's model is the cheapest priced one, so curation runs: the answer is the echo of the
		// curation prompt, which still carries "hello" from the inbound message.
		await poll(
			() => sent.some((text) => text.startsWith("Echo: Echo: Rewrite the user's WeChat message")),
			60_000,
			"the inbound answer forwarded",
		);

		// The bot session's main agent is told its answers go to the owner's WeChat; no other session gets that section.
		const told = await until(chat.view, (value) => Boolean(sections(value)["wechat-bot"]));
		assert.match(sections(told)["wechat-bot"] ?? "", /owner's WeChat/);

		// The stranger's message was neither forwarded into the bot's conversation nor used as the reply context, and
		// neither was the message that named no sender.
		const view = await until(chat.view, (value) => Boolean(value));
		assert.ok(!textsOf(view).some((text) => text.includes("stranger secret")));
		assert.ok(!textsOf(view).some((text) => text.includes("anonymous instruction")));
		assert.ok(sent.every((text) => !text.includes("stranger secret")));
		assert.ok(sent.every((text) => !text.includes("anonymous instruction")));
		assert.ok(contexts.length > 0 && contexts.every((token) => token === "ctx-1"), JSON.stringify(contexts));

		// The owner's message reached the conversation as the owner's turn: the tools it may call (`origin: "owner"`,
		// the schedule tool among them) work for it.
		const forwarded = (view?.entries ?? []).find((entry) => entry.kind === PEER_MESSAGE_ENTRY);
		assert.equal((forwarded?.data as { origin?: string } | undefined)?.origin, "owner");
		assert.ok(forwarded);
		const trace = await holdIn(app, MessageTrace, { session: WECHAT_SESSION_ID, conversation: 1 }, "owner");
		const result = await trace.lookup({ entry: forwarded.id }, BACKGROUND_CONTEXT);
		assert.equal(result?.inputs[0]?.source, "wechat");
		assert.ok(result?.answer);
		const delivery = await holdIn(app, WechatDelivery, {}, "owner");
		const entry = result.answer;
		await poll(
			async () => (await delivery.lookup({ entry }, BACKGROUND_CONTEXT)).status === "accepted",
			10_000,
			"微信接口回执落盘",
		);
		const receipt = await delivery.lookup({ entry }, BACKGROUND_CONTEXT);
		assert.equal(receipt.status, "accepted");
		assert.doesNotMatch(JSON.stringify([result, receipt]), /hello|ctx-1|owner-1|wx-11/);

		// A manager the fired task can be handed to. Its report starts a follow-up turn, so the run is still going
		// when that answer completes: only the cursor drains it to Weixin.
		await hire(chat, children, WECHAT_SESSION_ID, {
			name: "lead",
			role: "manager",
			duty: "splits the work",
		});
		await poll(
			() => sent.some((text) => text.includes("Echo: [answered, no reply needed] Echo: staff")),
			60_000,
			"the hire answer forwarded",
		);

		const scheduler = server.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		const task = await scheduler.create(
			{
				name: "wechat-e2e",
				prompt: "say hi",
				session: WECHAT_SESSION_ID,
				manager: "lead",
				schedule: { kind: "interval", everyMinutes: 1 },
				nextRunAt: Date.now() - 1,
			},
			BACKGROUND_CONTEXT,
		);
		await scheduler.tick(BACKGROUND_CONTEXT);
		// The scheduler rescans every 15 s: an enabled interval task would run again on the next minute while the test
		// waits for the answer.
		await scheduler.update({ id: task.id, enabled: false }, BACKGROUND_CONTEXT);

		// No further Weixin message arrived: only the watch loop can have brought these answers out. The task's own
		// turn and the manager's report are both completed answers, sent while the run continues.
		await poll(
			() => sent.some((text) => text.startsWith("Echo: [定时任务]")),
			120_000,
			"the task's answer forwarded",
		);
		await poll(
			() => sent.some((text) => text.startsWith("Echo: [answered, no reply needed] Echo: say hi")),
			120_000,
			"the task's report forwarded",
		);
		assert.equal(inbound, 1);

		// The guide is the main conversation's only: the manager hired in the bot session, a team member, is not told.
		const lead = children.children.value![WECHAT_SESSION_ID]?.find((each) => each.name === "lead");
		assert.ok(lead);
		const leadChat = await holdIn(
			app,
			Chat,
			{ session: WECHAT_SESSION_ID, conversation: lead.conversationId },
			"participant",
		);
		const leadView = await until(leadChat.view, (value) => Boolean(sections(value).app));
		assert.equal(sections(leadView)["wechat-bot"], undefined);

		// Across several watch rounds no answer is posted again.
		await until(chat.view, idle, 30_000);
		const count = sent.length;
		await sleep(4_000);
		assert.equal(sent.filter((text) => text.startsWith("Echo: Echo: Rewrite the user's WeChat message")).length, 1);
		assert.equal(sent.filter((text) => text.includes("Echo: [answered, no reply needed] Echo: staff")).length, 1);
		assert.equal(sent.filter((text) => text.startsWith("Echo: [定时任务]")).length, 1);
		assert.equal(sent.length, count);
	});

	it("同一轮补充消息不清除申请摘要，下一轮仍转发普通回答", async () => {
		await poll(() => sent.some((text) => text.includes("Rewrite the user's WeChat message")), 60_000, "首次转发结束");
		await until(chat.view, idle);
		const offset = sent.length;
		const request = await chat.send(
			{
				text: 'request_capability {"action":"assess","objective":"private document OCR"}',
				requestId: "steered-request",
			},
			BACKGROUND_CONTEXT,
		);
		const extra = "补充：private document OCR 仅本地使用";
		const steering = await chat.send(
			{ text: extra, requestId: "steered-extra", whenBusy: "steer" },
			BACKGROUND_CONTEXT,
		);
		const view = await until(chat.view, (v) => idle(v) && textsOf(v).includes(`Echo: ${extra}`));
		const answer = view?.entries.findLast((e) => e.model?.[0]?.role === "assistant");
		assert.ok(answer);
		const trace = await holdIn(app, MessageTrace, { session: WECHAT_SESSION_ID, conversation: 1 }, "owner");
		const run = await trace.lookup({ entry: answer.id }, BACKGROUND_CONTEXT);
		assert.deepEqual(
			run?.inputs.map((input) => input.submission),
			[request.submissionId, steering.submissionId],
		);
		const result = view?.entries.flatMap((entry) => entry.model ?? []).findLast((m) => m.role === "toolResult");
		assert.ok(result?.role === "toolResult" && result.toolName === "request_capability" && !result.isError);
		const summary = result.content[0];
		assert.ok(summary?.type === "text");
		await chat.send({ text: "normal follow-up", requestId: "normal-after-steer" }, BACKGROUND_CONTEXT);
		await poll(() => sent.includes("Echo: normal follow-up"), 60_000, "收到独立轮次的回答");
		assert.deepEqual(sent.slice(offset), [summary.text, "Echo: normal follow-up"]);
	});

	it("中止申请轮次后，下一轮回答不被未完成的申请摘要替代", async () => {
		await poll(() => sent.some((text) => text.includes("Rewrite the user's WeChat message")), 60_000, "首次转发结束");
		await until(chat.view, idle);
		const offset = sent.length;
		const start = chat.view.value?.entries.at(-1)?.id ?? 0;
		await chat.send(
			{
				text: 'request_capability {"action":"assess","objective":"interrupted request"}',
				requestId: "interrupted-request",
			},
			BACKGROUND_CONTEXT,
		);
		await chat.send(
			{ text: "slow confidential", requestId: "stop-before-answer", whenBusy: "steer" },
			BACKGROUND_CONTEXT,
		);
		await until(
			chat.view,
			(v) =>
				!idle(v) &&
				textsOf(v).includes("slow confidential") &&
				!!v?.entries.some(
					(e) =>
						e.id > start &&
						e.model?.some((m) => m.role === "toolResult" && m.toolName === "request_capability" && !m.isError),
				),
		);
		await chat.stop(BACKGROUND_CONTEXT);
		await chat.send({ text: "after stop", requestId: "normal-after-stop" }, BACKGROUND_CONTEXT);
		await poll(() => sent.length > offset, 60_000, "中止后的独立回答");
		assert.deepEqual(sent.slice(offset), ["Echo: after stop"]);
	});

	it("排队的重置切断申请轮次，不替换重置后第一条回答", async () => {
		await poll(() => sent.some((text) => text.includes("Rewrite the user's WeChat message")), 60_000, "首次转发结束");
		await until(chat.view, idle);
		const offset = sent.length;
		const start = chat.view.value?.entries.at(-1)?.id ?? 0;
		await chat.send(
			{ text: 'request_capability {"action":"assess","objective":"reset request"}', requestId: "reset-request" },
			BACKGROUND_CONTEXT,
		);
		await chat.reset({}, BACKGROUND_CONTEXT);
		await chat.send({ text: "after reset", requestId: "normal-after-reset" }, BACKGROUND_CONTEXT);
		const view = await until(chat.view, (v) => idle(v) && textsOf(v).includes("Echo: after reset"));
		const entries = view?.entries.filter((entry) => entry.id > start) ?? [];
		const result = entries.find((entry) =>
			entry.model?.some((m) => m.role === "toolResult" && m.toolName === "request_capability"),
		);
		const reset = entries.find((entry) => entry.kind === "pi.reset");
		assert.ok(result && reset?.byTaskId && result.id < reset.id);
		await poll(() => sent.length > offset, 60_000, "重置后的回答");
		assert.deepEqual(sent.slice(offset), ["Echo: after reset"]);
	});

	it("微信上的同意只是一条消息，不批准申请或返回需求详情", async () => {
		await until(chat.view, idle);
		const offset = sent.length;
		const text =
			'request_capability {"action":"assess","objective":"offline OCR","constraints":["local processing"]}';
		await chat.send({ text, requestId: "assessment" }, BACKGROUND_CONTEXT);
		const view = await until(chat.view, (v) => idle(v) && textsOf(v).includes(`Echo: ${text}`));
		const result = view?.entries
			.flatMap((entry) => entry.model ?? [])
			.findLast((m) => m.role === "toolResult" && m.toolName === "request_capability");
		assert.ok(result?.role === "toolResult" && !result.isError);
		const summary = JSON.stringify(result.content);
		assert.doesNotMatch(summary, /offline OCR|local processing/);
		const id = summary.match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		const lookup = await holdIn(app, CapabilityLookup, {}, "owner");
		const before = await lookup.inspect({ id, session: WECHAT_SESSION_ID }, BACKGROUND_CONTEXT);
		assert.equal(before?.assessment.phase, "unconfirmed");
		const first = result.content[0];
		assert.ok(first?.type === "text");
		await poll(() => sent.length > offset, 60_000, "收到申请摘要");
		assert.deepEqual(sent.slice(offset), [first.text]);
		confirmation = `同意 ${id}`;
		await poll(() => sent.some((message) => message.includes(`同意 ${id}`)), 60_000, "收到模拟微信回复");
		assert.ok(sent.slice(offset).every((message) => !/offline OCR|local processing/.test(message)));
		assert.deepEqual(await lookup.inspect({ id }, BACKGROUND_CONTEXT), before);
	});
});
