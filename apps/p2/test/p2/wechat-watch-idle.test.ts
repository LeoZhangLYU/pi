// The Weixin bot's answer watch holds the bot session's worker only while it has foreground work (or while a just
// admitted message awaits its answer): one that stopped while idle is left stopped instead of being started again by
// every watch round. wechat-forward.test.ts covers the answer drain itself.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Held, whenLive } from "@p2/app/v1";
import { Weixin } from "../../plugins/wechat/contract.ts";
import { Hosts } from "../../src/runtime/server.ts";
import { type Fixture, startFixture, until } from "./helpers.ts";

/** The bot's fixed session ID (plugins/wechat/server.ts's `WECHAT_SESSION_ID`, not exported). */
const WECHAT_SESSION_ID = "e7c1a9b2-3d4f-4a5b-8c6d-7e8f9a0b1c2d";

/** A JSON response as the fake backend sends it. */
const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("wechat answer watch and an idle worker", () => {
	let fixture: Fixture;
	let hosts: Held<typeof Hosts>;
	const originalFetch = globalThis.fetch;
	/** How many polls the fake backend answered; the first carries the owner's message. */
	let polls = 0;

	before(async () => {
		// A short idle timeout keeps the test quick: the worker stops as soon as its references are gone.
		fixture = await startFixture({ idleMs: 300 });
		await writeFile(
			join(fixture.dataDir, "settings.json"),
			JSON.stringify({ defaultModel: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }),
		);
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
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/ilink/bot/getupdates")) {
				await sleep(100);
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
			if (url.endsWith("/ilink/bot/sendmessage")) return json({ ret: 0 });
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;
		hosts = fixture.server.host.hold(Hosts, {}, BACKGROUND_CONTEXT);
		// Activating the bot resumes the stored account and starts the receive loop with its answer watch.
		await whenLive(fixture.server.host.hold(Weixin, {}, BACKGROUND_CONTEXT));
	});
	after(async () => {
		globalThis.fetch = originalFetch;
		await fixture?.close();
	});

	it("leaves a stopped worker stopped instead of starting it again every round", { timeout: 90_000 }, async () => {
		// The owner's message starts the worker through the forward path; the watch holds it only while it has
		// foreground work (or awaits that message's answer), so once the answer was out and the run settled, the
		// worker idles out. Were it holding every round, as a bare `answer` poll does, the worker would never stop.
		await until(hosts.workers, (workers) => workers?.[WECHAT_SESSION_ID]?.running === true, 30_000);
		const stopped = await until(hosts.workers, (workers) => workers?.[WECHAT_SESSION_ID]?.running === false, 30_000);
		assert.ok(
			(stopped[WECHAT_SESSION_ID]?.generation ?? 0) >= 1,
			"the message round should have started the worker once",
		);
		// Several watch rounds pass (they run every 1.5 s): none may start the worker again.
		for (let sample = 0; sample < 16; sample++) {
			await sleep(250);
			assert.equal(
				hosts.workers.value[WECHAT_SESSION_ID]?.running ?? false,
				false,
				`the watch started the idle worker again after ${sample} samples`,
			);
		}
	});
});
