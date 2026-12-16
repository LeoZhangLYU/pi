// The Weixin bot forwards a failed run of its session's main conversation to the owner: once per failed task, with
// its reason and detail (`PeerConversation.answer.failure`), never twice across watch rounds.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Held, type Host, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { ModelConfig } from "../../plugins/models/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { WECHAT_SESSION_ID, Weixin } from "../../plugins/wechat/contract.ts";
import { type Fixture, holdIn, poll, startFixture, until } from "./helpers.ts";

/** A JSON response as the fake backend sends it. */
const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("wechat run failure forwarding (fake provider)", () => {
	let fixture: Fixture;
	let server: Host;
	let app: Host;
	let bot: Held<typeof Weixin>;
	let sessions: RefIn<typeof Sessions, "owner">;
	let chat: RefIn<typeof Chat, "participant">;
	/** The texts the bot posted to Weixin (`sendmessage`). */
	const sent: string[] = [];
	/** How many polls the fake backend answered; the first carries the owner's message. */
	let polls = 0;
	const originalFetch = globalThis.fetch;

	before(async () => {
		fixture = await startFixture();
		server = fixture.server.host;
		app = fixture.browser();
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
	});
	after(async () => {
		globalThis.fetch = originalFetch;
		await fixture?.close();
	});

	it("forwards a failed run to Weixin once per failed task", { timeout: 90_000 }, async () => {
		// The inbound message creates the bot session and its baseline; its answer is forwarded first.
		await poll(
			() => sent.some((text) => text.startsWith("Echo: Echo: Rewrite the user's WeChat message")),
			60_000,
			"the inbound answer forwarded",
		);
		await until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
		// A run whose model request fails: the watch sends the failure with its reason and detail.
		await chat.send({ text: "model-error", requestId: "model-error-1" }, BACKGROUND_CONTEXT);
		await poll(
			() => sent.some((text) => text === "运行失败（model_error）：fixture model error"),
			60_000,
			"the run failure forwarded",
		);
		// Across several watch rounds the same failed task is not sent again.
		const failures = () => sent.filter((text) => text.startsWith("运行失败（model_error）")).length;
		await sleep(4_000);
		assert.equal(failures(), 1);
		// A later failed run is a new task and goes out too, still once.
		await chat.send({ text: "model-error", requestId: "model-error-2" }, BACKGROUND_CONTEXT);
		await poll(() => failures() === 2, 60_000, "the second run failure forwarded");
		await sleep(4_000);
		assert.equal(failures(), 2);
	});
});
