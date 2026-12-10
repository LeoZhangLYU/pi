// The Weixin receive loop and a server close: the scope's end aborts an in-flight getupdates long poll, so the close
// does not wait for the backend to answer (a hung poll once held the close past its deadline, making every stop a
// FAILURE). The fake fetch behaves like a real one: it ends when its signal aborts.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, whenLive } from "@p2/app/v1";
import { Weixin } from "../../plugins/wechat/contract.ts";
import { startFixture } from "./helpers.ts";

const json = (value: unknown): Response =>
	new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("the Weixin receive loop and server close", () => {
	it(
		"ends an in-flight getupdates poll with the scope instead of waiting for the backend",
		{ timeout: 90_000 },
		async () => {
			const fixture = await startFixture({});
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
			const originalFetch = globalThis.fetch;
			let polls = 0;
			let pollSignal: AbortSignal | undefined;
			let release: (() => void) | undefined;
			globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/ilink/bot/getupdates")) {
					polls++;
					pollSignal = init?.signal ?? undefined;
					// A long poll the backend keeps open until its signal aborts, as a real fetch does.
					return new Promise<Response>((_resolve, reject) => {
						const end = () => reject(new DOMException("aborted", "AbortError"));
						release = end;
						if (pollSignal?.aborted) end();
						else pollSignal?.addEventListener("abort", end, { once: true });
					});
				}
				if (url.endsWith("/ilink/bot/sendmessage")) return Promise.resolve(json({ ret: 0 }));
				return Promise.reject(new Error(`unexpected fetch ${url}`));
			}) as typeof fetch;
			try {
				await whenLive(fixture.server.host.hold(Weixin, {}, BACKGROUND_CONTEXT));
				for (let i = 0; i < 100 && polls === 0; i++) await sleep(50);
				assert.ok(polls > 0, "the receive loop should be in a getupdates poll");
				const started = Date.now();
				const closing = fixture.close();
				const outcome = await Promise.race([closing.then(() => "closed"), sleep(6_000).then(() => "hung")]);
				assert.equal(outcome, "closed", "the close waited for the poll instead of ending it");
				// Below the host's 5 s closeTimeout: a close that only finished by the drain's timeout would fail here
				// (and on the signal assertion below, since nothing else aborts the poll's signal).
				assert.ok(Date.now() - started < 4_000, `the close took ${Date.now() - started} ms`);
				assert.equal(pollSignal?.aborted, true, "the close ends the poll's signal");
			} finally {
				release?.();
				globalThis.fetch = originalFetch;
				await fixture.close().catch(() => {});
			}
		},
	);
});
