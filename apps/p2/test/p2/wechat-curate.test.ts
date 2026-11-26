import assert from "node:assert/strict";
import { test } from "node:test";
import { group, MAX_LEN, MERGE_WINDOW_MS, makeCurator, pickCheapest } from "../../plugins/wechat/curate.ts";

const msg = (id: number, text: string, at: number) => ({
	seq: id,
	messageId: id,
	fromUserId: "me",
	text,
	messageType: 1,
	at,
});

test("blank messages are dropped before any model call", () => {
	assert.deepEqual(group([msg(1, "   ", 0), msg(2, "", 0)], 0), []);
});

test("messages within the merge window join into one batch", () => {
	const batches = group([msg(1, "查一下", 0), msg(2, "明天的天气", 1000)], 1500);
	assert.equal(batches.length, 1);
	assert.equal(batches[0]?.text, "查一下\n明天的天气");
	assert.deepEqual(batches[0]?.messageIds, [1, 2]);
});

test("a gap longer than the window starts a new batch", () => {
	const batches = group([msg(1, "a", 0), msg(2, "b", MERGE_WINDOW_MS + 1)], MERGE_WINDOW_MS + 1);
	assert.equal(batches.length, 2);
	assert.equal(batches[1]?.text, "b");
});

test("a trailing partial window is flushed rather than held", () => {
	const batches = group([msg(1, "a", 0)], MERGE_WINDOW_MS + 1);
	assert.equal(batches.length, 1);
});

test("over-long text is truncated before the model sees it", () => {
	const long = "x".repeat(MAX_LEN + 100);
	const batches = group([msg(1, long, 0)], 0);
	assert.equal(batches[0]?.text.length, MAX_LEN);
	assert(batches[0]?.text.endsWith("…（已截断）"));
});

test("the newest message's context token is kept for the reply", () => {
	const batches = group(
		[
			{ ...msg(1, "a", 0), contextToken: "old" },
			{ ...msg(2, "b", 100), contextToken: "new" },
		],
		200,
	);
	assert.equal(batches[0]?.contextToken, "new");
});

test("pickCheapest prefers the lowest combined price, then input price", () => {
	const models = [
		{ provider: "a", modelId: "big", inputPrice: 3, outputPrice: 15 },
		{ provider: "b", modelId: "small", inputPrice: 0.5, outputPrice: 2 },
		{ provider: "c", modelId: "free", inputPrice: 0, outputPrice: 0 },
		{ provider: "d", modelId: "noprice" },
	];
	assert.equal(pickCheapest(models)?.modelId, "free");
	assert.equal(pickCheapest(models.filter((m) => m.modelId !== "free"))?.modelId, "small");
	assert.equal(pickCheapest([models[3]!]), undefined);
});

const stubModel = (reply: string | Error, delayMs = 0) => ({
	async complete() {
		if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
		if (reply instanceof Error) throw reply;
		return reply;
	},
});

test("the curator returns the model's tidied text", async () => {
	const curator = makeCurator(stubModel("明天会下雨，记得带伞。"));
	assert.equal(await curator.tidy("明天\n会下雨\n带伞", new AbortController().signal), "明天会下雨，记得带伞。");
});

test("a model failure falls back to the raw text", async () => {
	const curator = makeCurator(stubModel(new Error("provider down")));
	assert.equal(await curator.tidy("原文", new AbortController().signal), "原文");
});

test("an empty model reply falls back to the raw text", async () => {
	const curator = makeCurator(stubModel("   "));
	assert.equal(await curator.tidy("原文", new AbortController().signal), "原文");
});

test("a timeout falls back to the raw text", async () => {
	const curator = makeCurator(stubModel("late", 200), 20);
	assert.equal(await curator.tidy("原文", new AbortController().signal), "原文");
});
