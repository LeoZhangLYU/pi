// A server boot with a stored WeChat login: the bot's answer watch binds its session while the host's plugins
// activate, possibly before the sessions plugin's worker-init contribution is there. The worker must start (the start
// waits for the contribution) — a refused start is kept for the session's address until an owner's retry.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Chat } from "../../plugins/chat/contract.ts";
import { CatalogDb } from "../../plugins/sessions/catalog.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { type P2Server, startServer } from "../../src/hosts/server.ts";
import type { Host } from "../../src/runtime/chord.ts";
import { clientHost, holdIn, localOwner, until } from "./helpers.ts";

const WECHAT_SESSION_ID = "e7c1a9b2-3d4f-4a5b-8c6d-7e8f9a0b1c2d";

describe("wechat login at server boot (fake provider)", () => {
	let root: string;
	let server: P2Server;
	let owner: Host;

	before(async () => {
		root = mkdtempSync(join(tmpdir(), "p2-wechat-boot-"));
		const dataDir = join(root, "data");
		const workspace = join(root, "workspace");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(workspace, { recursive: true });
		writeFileSync(
			join(dataDir, "settings.json"),
			JSON.stringify({ defaultModel: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }),
		);
		// The bot's session row and login both exist when the server starts, as after a restart.
		const db = new CatalogDb(dataDir);
		db.create({
			id: WECHAT_SESSION_ID,
			cwd: workspace,
			title: "微信",
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: "off",
		});
		db.close();
		writeFileSync(
			join(dataDir, "wechat-account.json"),
			JSON.stringify({
				botToken: "token",
				botId: "bot",
				userId: "owner-1",
				baseUrl: "http://127.0.0.1:9",
				savedAt: Date.now(),
			}),
		);
		server = await startServer({ dataDir, port: 0, fake: true, web: false });
		owner = clientHost(await localOwner(server));
	});
	after(async () => {
		await server?.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("starts the bot session's worker from the boot-time answer watch", async () => {
		const status = await holdIn(owner, SessionStatus, {}, "reader");
		await until(status.statuses, (statuses) => statuses[WECHAT_SESSION_ID]?.running === true);
		assert.equal(status.statuses.value[WECHAT_SESSION_ID]?.error, undefined);
		// A browser opener reaches the same worker, not a failed address.
		await holdIn(owner, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
	});
});
