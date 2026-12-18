import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { WECHAT_SESSION_ID, Weixin } from "../../plugins/wechat/contract.ts";
import { WechatStore } from "../../plugins/wechat/store.ts";
import { type P2Server, startServer } from "../../src/hosts/server.ts";
import { clientHost, holdIn, localOwner, poll, textsOf, until } from "./helpers.ts";

test(
	"a restart retries pending answers, catches up on unread ones and never replays acknowledged answers",
	{ timeout: 60_000 },
	async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "p2-wx-restart-"));
		const fetchBefore = globalThis.fetch;
		const model = { provider: "faux", modelId: "faux-1" };
		const delivered: string[] = [];
		const attempts: { id: string; context?: string }[] = [];
		let offline = true;
		let expired = false;
		let server: P2Server | undefined;
		const start = () => startServer({ dataDir, fake: true, port: 0, web: false });
		try {
			await writeFile(join(dataDir, "settings.json"), JSON.stringify({ defaultModel: model, thinkingLevel: "off" }));
			const store = await WechatStore.open(dataDir);
			await store.save({
				botId: "bot",
				userId: "owner",
				baseUrl: "http://weixin.test",
				botToken: "test",
				savedAt: 1,
			});
			await store.saveContext("first");
			globalThis.fetch = async (input, init) => {
				if (server && String(input).startsWith(`http://127.0.0.1:${server.port}/`)) return fetchBefore(input, init);
				if (String(input).endsWith("/ilink/bot/getupdates")) {
					await sleep(150);
					return Response.json({ ret: expired ? -14 : 0, msgs: [] });
				}
				assert.ok(String(input).endsWith("/ilink/bot/sendmessage"));
				const { msg } = JSON.parse(String(init?.body)) as {
					msg: { client_id: string; context_token?: string; item_list: { text_item: { text: string } }[] };
				};
				const text = msg.item_list[0]!.text_item.text;
				if (text === "Echo: pending") {
					attempts.push({ id: msg.client_id, context: msg.context_token });
					if (offline) return new Response(null, { status: 503 });
				}
				delivered.push(text);
				return Response.json({ ret: 0 });
			};
			server = await start();
			const bot = server.host.hold(Weixin, {}, BACKGROUND_CONTEXT);
			await whenLive(bot);
			const owner = clientHost(await localOwner(server));
			const sessions = await holdIn(owner, Sessions, {}, "owner");
			await sessions.create({ id: WECHAT_SESSION_ID, cwd: tmpdir(), model }, BACKGROUND_CONTEXT);
			const chat = await holdIn(owner, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
			const send = async (text: string) => {
				await chat.send({ text, requestId: text }, BACKGROUND_CONTEXT);
				await until(chat.view, (view) => textsOf(view).includes(`Echo: ${text}`));
			};
			await send("acknowledged");
			await poll(() => delivered.includes("Echo: acknowledged"), 10_000, "first answer without a second wake");
			await send("pending");
			await poll(() => attempts.length > 0, 10_000, "the initial failed send");
			assert.deepEqual(delivered, ["Echo: acknowledged"]);
			expired = true;
			await until(bot.bot, (state) => state.error === "token-expired");
			await send("unread");
			await owner.close(BACKGROUND_CONTEXT);
			await server.close();
			await store.saveContext("second");
			expired = false;
			offline = false;
			server = await start();
			await whenLive(server.host.hold(Weixin, {}, BACKGROUND_CONTEXT));
			await poll(() => delivered.length >= 3, 10_000, "pending and unread answers after restart");
			await sleep(1800);
			assert.deepEqual(delivered.toSorted(), ["Echo: acknowledged", "Echo: pending", "Echo: unread"]);
			assert.equal(new Set(attempts.map((attempt) => attempt.id)).size, 1);
			assert.ok(attempts.every((attempt) => attempt.context === "first"));
		} finally {
			await server?.close();
			globalThis.fetch = fetchBefore;
			await rm(dataDir, { recursive: true, force: true });
		}
	},
);
