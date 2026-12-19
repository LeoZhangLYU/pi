import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, createSession, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { MessageTrace } from "../../plugins/trace/contract.ts";
import traceWorker, { readTrace } from "../../plugins/trace/worker.ts";
import { WechatDelivery } from "../../plugins/wechat/contract.ts";
import { Session } from "../../src/runtime/chord.ts";
import { expectChord, holdIn, startFixture, testHost, textsOf, until } from "./helpers.ts";

test("从输入和回答定位同一轮，只返回该轮的工具和模型元数据", { timeout: 30_000 }, async (t) => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	await writeFile(join(fixture.workspace, "fixture.txt"), "hidden-tool-content");
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace }, ctx);
	const where = { session: session.id, conversation: session.main };
	const chat = await holdIn(owner, Chat, where, "participant");
	const failed = await chat.send({ text: "model-error", requestId: "hidden-first" }, ctx);
	const earlier = await until(chat.view, (view) =>
		JSON.stringify(view?.docs["pi.live"] ?? {}).includes("model_error"),
	);
	const first = earlier?.entries.find((entry) => entry.model?.[0]?.role === "user");
	assert.ok(first);
	const sent = await chat.send({ text: "steps", requestId: "hidden-second" }, ctx);
	const view = await until(chat.view, (next) => textsOf(next).some((text) => text.includes("Echo: steps")));
	const input = view?.entries.findLast((entry) => entry.model?.[0]?.role === "user");
	const answer = view?.entries.findLast((entry) => entry.model?.[0]?.role === "assistant");
	assert.ok(input && answer);
	const trace = await holdIn(owner, MessageTrace, where, "owner");
	const result = await trace.lookup({ entry: input.id }, ctx);
	assert.ok(result);
	assert.equal(result.status, "done");
	assert.equal(result.answer, answer.id);
	assert.equal(result.inputs[0]?.submission, sent.submissionId);
	assert.deepEqual(
		result.events.map((e) => (e.kind === "tool" ? e.name : e.stop)),
		["toolUse", "read", "toolUse", "read", "stop"],
	);
	assert.deepEqual(await trace.lookup({ entry: answer.id }, ctx), result);
	assert.doesNotMatch(JSON.stringify(result), /hidden|fixture.txt|Planning the steps|Echo:|Looking at/);
	const error = await trace.lookup({ entry: first.id }, ctx);
	assert.equal(error?.status, "unanswered");
	assert.equal(error?.inputs[0]?.submission, failed.submissionId);
	assert.equal(error?.reason, "model_error");
	assert.equal(error?.answer, undefined);
	assert.deepEqual(
		error?.events.map((e) => e.kind === "model" && e.stop),
		["error"],
	);
	assert.doesNotMatch(JSON.stringify(error), /fixture model error|hidden/);
	const other = await holdIn(owner, MessageTrace, { ...where, conversation: 9999 }, "owner");
	assert.equal(await other.lookup({ entry: input.id }, ctx), null);
	const worker = fixture.as({ kind: "worker", session: session.id, generation: 1 });
	await expectChord(whenLive(worker.hold(WechatDelivery, {}, ctx)), "forbidden");
});

test("重试恢复的 400 不算整轮失败，排队输入共享回答但不继承前一轮的重试", async (t) => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry: createRegistry(),
			settings: { retry: { baseDelayMs: 1 }, followUpMode: "all" },
		},
		ctx,
	);
	t.after(() => harness.close(ctx));
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const signal = new AbortController().signal;
	const recovered = fauxAssistantMessage("hidden-recovered");
	recovered.diagnostics = [
		{ type: "thinking_replay_fallback", timestamp: 1 },
		{ type: "hidden-detail", timestamp: 2 },
	];
	faux.setResponses([
		fauxAssistantMessage([], {
			stopReason: "error",
			errorMessage:
				"400 The `content[].thinking` in the thinking mode must be passed back to the API. hidden-identifier",
		}),
		recovered,
		fauxAssistantMessage("hidden-next"),
	]);
	const first = await root.submit({ type: "input", content: "hidden-input" }, ctx);
	const second = await root.submit({ type: "input", content: "second", whenBusy: "followUp" }, ctx);
	const third = await root.submit({ type: "input", content: "third", whenBusy: "followUp" }, ctx);
	const placed = await first.status(ctx);
	assert.ok(placed.entry);
	const initial = await harness.commit((tx) => readTrace(tx, "test", root.id, placed.entry!, signal), ctx);
	assert.equal(initial?.status, "placed");
	assert.equal(initial.inputs.length, 1);
	harness.resume();
	const one = await first.wait(ctx);
	const two = await second.wait(ctx);
	const three = await third.wait(ctx);
	assert.ok(one.answer && two.answer && three.entry);
	const trace = await harness.commit((tx) => readTrace(tx, "test", root.id, one.answer!, signal), ctx);
	assert.equal(trace?.status, "done");
	assert.deepEqual(
		trace.events.map((e) => e.kind === "model" && [e.stop, e.http, e.problem, e.retry, e.fallback]),
		[
			["error", 400, "thinking_400", 0, false],
			["stop", undefined, undefined, 1, true],
		],
	);
	assert.doesNotMatch(JSON.stringify(trace), /hidden/);
	const branch = await harness.commit(
		(tx) => tx.forkConversation(root.id, one.answer!, { ownership: { kind: "ownerless" } }),
		ctx,
	);
	assert.deepEqual(await harness.commit((tx) => readTrace(tx, "test", branch.id, one.answer!, signal), ctx), trace);
	assert.equal(await harness.commit((tx) => readTrace(tx, "test", branch.id, two.answer!, signal), ctx), null);
	const beforeAnswer = await harness.commit(
		(tx) => tx.forkConversation(root.id, placed.entry!, { ownership: { kind: "ownerless" } }),
		ctx,
	);
	assert.equal(await harness.commit((tx) => readTrace(tx, "test", beforeAnswer.id, placed.entry!, signal), ctx), null);
	const shared = await harness.commit((tx) => readTrace(tx, "test", root.id, three.entry!, signal), ctx);
	assert.equal(shared?.answer, two.answer);
	assert.deepEqual(
		shared.inputs.map((input) => input.submission),
		[second.id, third.id],
	);
	assert.deepEqual(
		shared.events.map((e) => e.kind === "model" && e.retry),
		[0],
	);
	assert.deepEqual(await harness.commit((tx) => readTrace(tx, "test", root.id, two.answer!, signal), ctx), shared);
});

test("后续调度器留下的无任务中断条目不属于前一轮失败", async (t) => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
	t.after(() => harness.close(ctx));
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "Invalid request" })]);
	harness.resume();
	const failed = await (await root.submit({ type: "input", content: "first" }, ctx)).wait(ctx);
	assert.ok(failed.entry);
	await harness.commit(
		(tx) =>
			tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [fauxAssistantMessage("later", { stopReason: "aborted" })],
			}),
		ctx,
	);
	const trace = await harness.commit(
		(tx) => readTrace(tx, "test", root.id, failed.entry!, new AbortController().signal),
		ctx,
	);
	assert.deepEqual(
		trace?.events.map((event) => event.kind === "model" && event.stop),
		["error"],
	);
});

test("旧失败缺少结束任务时不猜测后续回答，也不跨分支归因", async (t) => {
	const store = createSession(new MemoryStorage());
	t.after(() => store.close(ctx));
	const signal = new AbortController().signal;
	const options = { ownership: { kind: "ownerless" } } as const;
	const { id } = await store.commit((tx) => tx.createConversation(options), ctx);
	const entry = await store.commit(async (tx) => {
		const input = await tx.appendEntry(id, {
			kind: "pi.user",
			model: [{ role: "user", content: "hidden", timestamp: 10 }],
		});
		await tx.createSubmission({
			conversationId: id,
			type: "input",
			entry: input.id,
			status: "unanswered",
			reason: "model_error",
			detail: "Text-only follow-up failed: hidden",
		});
		await tx.appendEntry(id, { kind: "pi.assistant", model: [fauxAssistantMessage("later")] });
		return input.id;
	}, ctx);
	const fork = await store.commit((tx) => tx.forkConversation(id, entry, options), ctx);
	assert.equal(await store.commit((tx) => readTrace(tx, "test", fork.id, entry, signal), ctx), null);
	const trace = await store.commit((tx) => readTrace(tx, "test", id, entry, signal), ctx);
	assert.equal(trace?.status, "unanswered");
	assert.equal(trace.partial, true);
	assert.deepEqual(trace.events, []);
	assert.equal(trace.problem, "finalize_failed");
	assert.doesNotMatch(JSON.stringify(trace), /hidden|later/);
});

test("非所有者不能读取会话追踪", async (t) => {
	const fixture = await testHost({ address: Session({ id: "sample" }), kind: "worker", facets: [traceWorker] });
	t.after(() => fixture.close());
	const client = fixture.client({ kind: "server" });
	await expectChord(whenLive(client.hold(MessageTrace, { session: "sample", conversation: 1 }, ctx)), "forbidden");
});
