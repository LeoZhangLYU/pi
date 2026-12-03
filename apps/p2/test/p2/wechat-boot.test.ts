// A server boot with a stored WeChat login: the bot's answer watch binds its session while the host's plugins
// activate, possibly before the sessions plugin's worker-init contribution is there. The worker must start (the start
// waits for the contribution) — a refused start is kept for the session's address until an owner's retry. A row with a
// model this machine cannot run is moved to the owner's default first, never started as it is.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Chat } from "../../plugins/chat/contract.ts";
import { CatalogDb } from "../../plugins/sessions/catalog.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { type P2Server, startServer } from "../../src/hosts/server.ts";
import type { Host } from "../../src/runtime/chord.ts";
import { clientHost, holdIn, localOwner, until } from "./helpers.ts";

const WECHAT_SESSION_ID = "e7c1a9b2-3d4f-4a5b-8c6d-7e8f9a0b1c2d";

type Boot = { root: string; server: P2Server; owner: Host };

/**
 * Boots a server whose data directory already holds the bot's session row (with `model`), a stored login, and
 * `defaultModel` as the owner's setting.
 */
async function bootWithRow(
	model: { provider: string; modelId: string },
	defaultModel: { provider: string; modelId: string } = { provider: "faux", modelId: "faux-1" },
): Promise<Boot> {
	const root = mkdtempSync(join(tmpdir(), "p2-wechat-boot-"));
	const dataDir = join(root, "data");
	const workspace = join(root, "workspace");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ defaultModel, thinkingLevel: "off" }));
	const db = new CatalogDb(dataDir);
	db.create({ id: WECHAT_SESSION_ID, cwd: workspace, title: "微信", model, thinkingLevel: "off" });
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
	const server = await startServer({ dataDir, port: 0, fake: true, web: false });
	const owner = clientHost(await localOwner(server));
	return { root, server, owner };
}

async function closeBoot(boot: Boot | undefined): Promise<void> {
	if (!boot) return;
	await boot.server.close();
	rmSync(boot.root, { recursive: true, force: true });
}

describe("wechat login at server boot (fake provider)", () => {
	let boot: Boot;

	before(async () => {
		boot = await bootWithRow({ provider: "faux", modelId: "faux-1" });
	});
	after(async () => {
		await closeBoot(boot);
	});

	it("starts the bot session's worker from the boot-time answer watch", async () => {
		const status = await holdIn(boot.owner, SessionStatus, {}, "reader");
		await until(status.statuses, (statuses) => statuses[WECHAT_SESSION_ID]?.running === true);
		assert.equal(status.statuses.value[WECHAT_SESSION_ID]?.error, undefined);
		// A browser opener reaches the same worker, not a failed address.
		await holdIn(boot.owner, Chat, { session: WECHAT_SESSION_ID, conversation: 1 }, "participant");
	});

	it("moves a row this machine cannot run to the owner's default before starting it", async () => {
		const legacy = await bootWithRow({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
		try {
			const status = await holdIn(legacy.owner, SessionStatus, {}, "reader");
			await until(status.statuses, (statuses) => statuses[WECHAT_SESSION_ID]?.running === true);
			assert.equal(status.statuses.value[WECHAT_SESSION_ID]?.error, undefined);
			const sessions = await holdIn(legacy.owner, Sessions, {}, "owner");
			const row = sessions.sessions.value.find((session) => session.id === WECHAT_SESSION_ID);
			assert.deepEqual(row?.model, { provider: "faux", modelId: "faux-1" });
		} finally {
			await closeBoot(legacy);
		}
	});

	it("binds on the row's own resolvable model instead of an unresolvable default", async () => {
		const boot = await bootWithRow(
			{ provider: "faux", modelId: "faux-1" },
			{ provider: "unknown", modelId: "not-signed-in" },
		);
		try {
			const status = await holdIn(boot.owner, SessionStatus, {}, "reader");
			await until(status.statuses, (statuses) => statuses[WECHAT_SESSION_ID]?.running === true);
			assert.equal(status.statuses.value[WECHAT_SESSION_ID]?.error, undefined);
			// The heal must not move a runnable row onto the owner's unresolvable default.
			const sessions = await holdIn(boot.owner, Sessions, {}, "owner");
			const row = sessions.sessions.value.find((session) => session.id === WECHAT_SESSION_ID);
			assert.deepEqual(row?.model, { provider: "faux", modelId: "faux-1" });
		} finally {
			await closeBoot(boot);
		}
	});

	it("stays unbound when neither the row nor the owner's default resolves", async () => {
		const boot = await bootWithRow(
			{ provider: "anthropic", modelId: "claude-sonnet-5-5" },
			{ provider: "unknown", modelId: "not-signed-in" },
		);
		try {
			const status = await holdIn(boot.owner, SessionStatus, {}, "reader");
			await until(status.statuses, (statuses) => statuses !== undefined);
			// No watch round may start (and fail) the session's address: 3 s is several rounds of the 1.5 s watch.
			await sleep(3_000);
			assert.equal(status.statuses.value[WECHAT_SESSION_ID], undefined);
		} finally {
			await closeBoot(boot);
		}
	});
});
