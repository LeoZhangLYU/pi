// The Weixin bot's answer watch (fake provider): a completed answer in the bot session's main conversation reaches
// Weixin without an inbound message of its own — a scheduled task's result, say — and each answer goes out once.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Held, type Host, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { ModelConfig } from "../../plugins/models/contract.ts";
import { Scheduler } from "../../plugins/schedule/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { Weixin } from "../../plugins/wechat/contract.ts";
import { type Fixture, hire, holdIn, poll, startFixture, until } from "./helpers.ts";

/** The bot's fixed session ID (plugins/wechat/server.ts's `WECHAT_SESSION_ID`, not exported). */
const WECHAT_SESSION_ID = "e7c1a9b2-3d4f-4a5b-8c6d-7e8f9a0b1c2d";

/** A JSON response as the fake backend sends it. */
const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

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
	/** How many inbound messages the fake backend delivered (one, so the task's answer has no message of its own). */
	let inbound = 0;
	const originalFetch = globalThis.fetch;

	before(async () => {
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
		await until(models.summary, (value) => value?.defaultModel?.provider === "faux");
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
							]
						: [];
				inbound += msgs.length;
				return json({ ret: 0, get_updates_buf: "buf", msgs });
			}
			if (url.endsWith("/ilink/bot/sendmessage")) {
				const body = JSON.parse(String(init?.body)) as {
					msg: { item_list: { text_item: { text: string } }[] };
				};
				sent.push(body.msg.item_list[0]!.text_item.text);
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
		await fixture?.close();
	});

	it("forwards the inbound answer and a scheduled task's answer, each exactly once", async () => {
		// The fake provider's model is the cheapest priced one, so curation runs and the forwarded text is its echo of
		// the curation prompt: the answer still carries "hello" from the inbound message.
		await poll(() => sent.some((text) => text.includes("hello")), 60_000, "the inbound answer forwarded");

		// A manager the fired task can be handed to.
		await hire(chat, children, WECHAT_SESSION_ID, {
			name: "lead",
			role: "manager",
			duty: "splits the work",
		});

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

		// No further Weixin message arrived: only the watch loop can have brought this answer out. The fake model's
		// final answer echoes the manager's report ("say hi"), not the task's own `[定时任务]` turn: that turn is still
		// running when the report arrives, so it is never the latest completed answer the broker returns.
		await poll(() => sent.some((text) => text.includes("say hi")), 120_000, "the task's answer forwarded");
		assert.equal(inbound, 1);

		// Across several watch rounds the same answer is not posted again.
		const count = sent.length;
		await sleep(4_000);
		assert.equal(sent.filter((text) => text.includes("say hi")).length, 1);
		assert.equal(sent.length, count);
	});
});
