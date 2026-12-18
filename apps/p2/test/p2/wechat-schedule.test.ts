// The Weixin bot's answer watch (fake provider) with no inbound WeChat message at all: the bot's session exists and a
// scheduled task runs in it. The task's answer completes with nothing sent by the owner, and only the watch loop
// brings it out. wechat-forward.test.ts covers an inbound message's answer; this is the pure scheduled-task path. The
// transient-error regression itself (a failed round must keep its wake) is pinned by wechat-watch-gate.test.ts: a
// deterministic failing read cannot be injected here without a test-only seam in the plugin.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Held, type Host, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { ModelConfig } from "../../plugins/models/contract.ts";
import { Scheduler } from "../../plugins/schedule/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { WECHAT_SESSION_ID, Weixin } from "../../plugins/wechat/contract.ts";
import { type Fixture, hire, holdIn, poll, startFixture, until } from "./helpers.ts";

/** A JSON response as the fake backend sends it. */
const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("wechat scheduled-task answer forwarding without inbound (fake provider)", () => {
	let fixture: Fixture;
	let server: Host;
	let app: Host;
	let bot: Held<typeof Weixin>;
	let sessions: RefIn<typeof Sessions, "owner">;
	let chat: RefIn<typeof Chat, "participant">;
	/** The texts the bot posted to Weixin (`sendmessage`). */
	const sent: string[] = [];
	const attempts: { id: string; at: number }[] = [];
	const inFlight = Promise.withResolvers<AbortSignal>();
	const late = Promise.withResolvers<Response>();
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
				return json({ ret: 0, get_updates_buf: "buf", msgs: [] });
			}
			if (url.endsWith("/ilink/bot/sendmessage")) {
				const body = JSON.parse(String(init?.body)) as {
					msg: { client_id: string; item_list: { text_item: { text: string } }[] };
				};
				const text = body.msg.item_list[0]!.text_item.text;
				if (text === "Echo: logout") {
					assert.ok(init?.signal);
					inFlight.resolve(init.signal);
					return late.promise;
				}
				if (text === "Echo: weather") {
					attempts.push({ id: body.msg.client_id, at: Date.now() });
					if (attempts.length <= 5) return new Response(null, { status: 503 });
				}
				sent.push(text);
				return json({ ret: 0 });
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;

		// The bot's session exists before the watch starts: created the way an earlier inbound message would have.
		sessions = await holdIn(app, Sessions, {}, "owner");
		await sessions.create(
			{
				id: WECHAT_SESSION_ID,
				cwd: fixture.workspace,
				title: "微信",
				model: { provider: "faux", modelId: "faux-1" },
				thinkingLevel: "off",
			},
			BACKGROUND_CONTEXT,
		);
		bot = server.hold(Weixin, {}, BACKGROUND_CONTEXT);
		await whenLive(bot);
		chat = await holdIn(app, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
	});

	after(async () => {
		globalThis.fetch = originalFetch;
		await fixture?.close();
	});

	it("forwards a scheduled task's answer with no inbound message", { timeout: 150_000 }, async () => {
		const children = await holdIn(app, Subagents, {}, "reader");
		// A manager the fired task is handed to: its report is a second completed answer while the run continues.
		await hire(chat, children, WECHAT_SESSION_ID, {
			name: "lead",
			role: "manager",
			duty: "splits the work",
		});
		const scheduler = server.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		const task = await scheduler.create(
			{
				name: "wechat-schedule",
				prompt: "say hi",
				session: WECHAT_SESSION_ID,
				manager: "lead",
				schedule: { kind: "interval", everyMinutes: 1 },
				nextRunAt: Date.now() - 1,
			},
			BACKGROUND_CONTEXT,
		);
		await scheduler.tick(BACKGROUND_CONTEXT);
		await scheduler.update({ id: task.id, enabled: false }, BACKGROUND_CONTEXT);

		// No WeChat message ever arrived: only the answer watch can bring the task's answers out.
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
		// Across several watch rounds no answer is posted again.
		await until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
		const count = sent.length;
		await sleep(4_000);
		assert.equal(sent.filter((text) => text.startsWith("Echo: [定时任务]")).length, 1);
		assert.equal(sent.length, count);
	});

	it(
		"retries past five failures with the same client ID without blocking newer answers",
		{ timeout: 40_000 },
		async () => {
			const start = sent.length;
			await chat.send({ text: "weather", requestId: "weather" }, BACKGROUND_CONTEXT);
			await poll(() => attempts.length > 0, 10_000, "first failed send");
			await chat.send({ text: "later", requestId: "later" }, BACKGROUND_CONTEXT);
			await poll(() => sent.includes("Echo: later"), 12_000, "later answer");
			await poll(() => sent.includes("Echo: weather"), 15_000, "weather report retry");
			await sleep(1800);
			assert.deepEqual(sent.slice(start), ["Echo: later", "Echo: weather"]);
			assert.equal(attempts.length, 6);
			assert.equal(new Set(attempts.map(({ id }) => id)).size, 1);
			assert.ok(attempts[5]!.at - attempts[4]!.at >= 2900);
		},
	);

	it("aborts a pending send and cannot restore the outbox after logout", { timeout: 20_000 }, async () => {
		await chat.send({ text: "logout", requestId: "logout" }, BACKGROUND_CONTEXT);
		const signal = await inFlight.promise;
		const path = join(fixture.dataDir, "wechat-outbox.json");
		assert.match(await readFile(path, "utf8"), /Echo: logout/);
		await bot.logout(BACKGROUND_CONTEXT);
		assert.equal(signal.aborted, true);
		late.resolve(new Response(null, { status: 503 }));
		await sleep(1800);
		assert.equal(JSON.parse(await readFile(path, "utf8")), null);
		assert.equal(bot.bot.value.status, "signed-out");
		assert.equal(bot.bot.value.error, undefined);
	});
});
