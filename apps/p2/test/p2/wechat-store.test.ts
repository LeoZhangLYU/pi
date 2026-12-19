import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WechatStore } from "../../plugins/wechat/store.ts";

test("account and cursor round-trip with 0600 permissions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	try {
		const store = await WechatStore.open(dir);
		assert.equal(await store.read(), undefined);
		assert.equal(await store.readBuf(), "");
		const account = { botToken: "t", botId: "b", userId: "u", baseUrl: "https://api", savedAt: 1 };
		await store.save(account);
		assert.deepEqual(await store.read(), account);
		assert.equal(await stat(join(dir, "wechat-account.json")).then((s) => s.mode & 0o777), 0o600);
		await store.saveBuf("cur");
		assert.equal(await store.readBuf(), "cur");
		assert.equal(await store.readContext(), undefined);
		await store.saveContext("ctx");
		assert.equal(await store.readContext(), "ctx");
		// Each save keeps the field the other one wrote.
		assert.equal(await store.readBuf(), "cur");
		await store.saveBuf("next");
		assert.equal(await store.readContext(), "ctx");
		await store.clear();
		assert.equal(await store.read(), undefined);
		assert.equal(await store.readBuf(), "");
		assert.equal(await store.readContext(), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("private answer outbox survives reopening but never crosses account, session or logout boundaries", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = await WechatStore.open(dir);
	const account = { botId: "bot", userId: "owner", baseUrl: "https://api", botToken: "test-key", savedAt: 1 };
	await store.save(account);
	const outbox = {
		botId: "bot",
		userId: "owner",
		createdAt: 42,
		after: 17,
		pending: [{ entryId: 16, text: "report", clientId: "retry-id", context: "ctx", attempts: 5, nextAt: 123 }],
	};
	await store.saveOutbox(outbox);
	const reopened = await WechatStore.open(dir);
	assert.equal((await stat(join(dir, "wechat-outbox.json"))).mode & 0o777, 0o600);
	assert.deepEqual(await reopened.readOutbox(account, 42), outbox);
	assert.equal(await reopened.readOutbox({ ...account, userId: "other" }, 42), undefined);
	assert.equal(await reopened.readOutbox({ ...account, botId: "other" }, 42), undefined);
	assert.equal(await reopened.readOutbox(account, 43), undefined);
	await reopened.saveContext("first");
	await reopened.save({ ...account, botToken: "renewed", savedAt: 2 });
	assert.deepEqual(await reopened.readOutbox(account, 42), outbox);
	await reopened.save({ ...account, userId: "other" });
	assert.equal(await reopened.readContext(), undefined);
	assert.equal(await reopened.readOutbox(account, 42), undefined);
	await reopened.save(account);
	await Promise.all([reopened.saveOutbox(outbox), reopened.clear()]);
	assert.equal(await reopened.readOutbox(account, 42), undefined);
});

test("微信确认记录与业务队列分离，不跨账号、会话重建或登出", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = await WechatStore.open(dir);
	const account = { botId: "bot", userId: "owner", baseUrl: "https://api", botToken: "test-key", savedAt: 1 };
	const scope = { ...account, createdAt: 1 };
	await store.save(account);
	const receipt = { entryId: 15, acceptedAt: 48, attempts: 2 };
	await store.recordReceipt(scope, receipt);
	assert.deepEqual(await store.readReceipts(scope), [receipt]);
	assert.deepEqual(await store.readReceipts({ ...scope, createdAt: 2 }), []);
	assert.deepEqual(await store.readReceipts({ ...scope, botId: "different" }), []);
	assert.deepEqual(await store.readReceipts({ ...scope, userId: "different" }), []);
	await store.save({ ...account, userId: "other" });
	assert.deepEqual(await store.readReceipts(scope), []);
	await store.save(account);
	await Promise.all([store.recordReceipt(scope, receipt), store.clear()]);
	assert.deepEqual(await store.readReceipts(scope), []);
});

test("回执路径不可写时仍能登录、登出", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = await WechatStore.open(dir);
	await mkdir(join(dir, "wechat-receipts.json"));
	const account = { botId: "bot", userId: "owner", baseUrl: "https://api", botToken: "test-key", savedAt: 1 };
	await store.save(account);
	assert.deepEqual(await store.read(), account);
	await store.clear();
	assert.equal(await store.read(), undefined);
});

test("a damaged outbox cannot be silently replaced by a new baseline", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = await WechatStore.open(dir);
	await writeFile(join(dir, "wechat-outbox.json"), '{"pending":false}');
	await assert.rejects(store.readOutbox({ botId: "bot", userId: "owner" }, 42), /outbox/);
});

test("clear queues behind an in-flight cursor write", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	try {
		const store = await WechatStore.open(dir);
		const account = { botToken: "t", botId: "b", userId: "u", baseUrl: "https://api", savedAt: 1 };
		await store.save(account);
		await store.saveContext("ctx");
		// A large write makes the clear overlap a read-modify-write if the cursor writes are not serialized.
		const writing = store.saveBuf("x".repeat(4_000_000));
		const clearing = store.clear();
		await Promise.all([writing, clearing]);
		assert.equal(await store.read(), undefined);
		assert.equal(await store.readBuf(), "");
		assert.equal(await store.readContext(), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt account file reads as undefined instead of throwing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	try {
		const store = await WechatStore.open(dir);
		await writeFile(join(dir, "wechat-account.json"), "{not json");
		assert.equal(await store.read(), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an account with an empty userId is not trusted", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-wx-"));
	try {
		const store = await WechatStore.open(dir);
		// Such an id would make the receive loop's owner filter match updates that name no sender.
		await writeFile(
			join(dir, "wechat-account.json"),
			JSON.stringify({ botToken: "t", botId: "b", userId: "", baseUrl: "https://api", savedAt: 1 }),
		);
		assert.equal(await store.read(), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
