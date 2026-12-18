import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationHandle, SettledSubmissionRecord, Submission } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@p2/app/v1";
import { failureText, Reporter, Settle, settledOrWithdrawn, settleFailure } from "../../plugins/subagents/tools.ts";

for (const task of [Reporter, Settle]) {
	test(`${task.definition.name}: a claim committed before admission wins over an older snapshot`, async () => {
		const report = { intent: "answered", text: "done", answer: 42 };
		const member = { conversationId: 2, tools: [] };
		const sent: string[] = [];
		const tx = {
			doc: async () => ({ agents: { bob: { ...member, claimed: ["42:1"] } }, items: [] }),
		};
		const runtime = {
			snapshot: async () => ({ agents: { bob: member } }),
			conversation: async () => ({
				id: 1,
				submit: async (first: { requestId?: string }, second: { requestId: string }) => {
					sent.push(first.requestId ?? second.requestId);
				},
			}),
			commit: async (change: (current: typeof tx) => Promise<unknown>) => change(tx),
		};
		const checkpoint = {
			phase: "report",
			report,
			reports: [
				{ ...report, parent: 1 },
				{ ...report, parent: 1, answer: 43 },
			],
		};
		const run = task.definition.phases.report;
		const record = {
			id: 7,
			input: { name: "bob", manager: "bob", conversationId: 2, parent: 1 },
			state: { checkpoint },
		};
		// 两个阶段只读检查点和会话标识，测试运行时只实现投递用到的操作。
		type Direct = Parameters<typeof Reporter.definition.phases.report>;
		type Batch = Parameters<typeof Settle.definition.phases.report>;
		await run(
			record as unknown as Direct[0] & Batch[0],
			runtime as unknown as Direct[1] & Batch[1],
			BACKGROUND_CONTEXT,
		);
		assert.deepEqual(sent, task === Settle ? ["team-settle:7:1:1"] : []);
	});
}

type Status = "queued" | "placed";

/** A submission and its subagent conversation, driven by the test. */
function fixture(initial: Status, idle: boolean) {
	let status: Status = initial;
	let settle: (record: SettledSubmissionRecord) => void = () => {};
	const settled = new Promise<SettledSubmissionRecord>((resolve) => {
		settle = resolve;
	});
	let becomeIdle: () => void = () => {};
	let idleNow = idle;
	const aborts: string[] = [];
	const submission = {
		id: 7,
		wait: () => settled,
		status: async () => ({ status }),
		abort: async () => {
			if (status !== "queued") return "already_placed";
			aborts.push("aborted");
			return "aborted";
		},
	} as unknown as Submission;
	const subagent = {
		id: 3,
		waitForIdle: () =>
			idleNow
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						becomeIdle = () => {
							idleNow = true;
							resolve();
						};
					}),
	} as unknown as ConversationHandle;
	return {
		submission,
		subagent,
		aborts,
		setStatus: (next: Status) => {
			status = next;
		},
		settle: (record: SettledSubmissionRecord) => settle(record),
		idle: () => becomeIdle(),
	};
}

const context: Context = BACKGROUND_CONTEXT;
const answered = { status: "answered" } as unknown as SettledSubmissionRecord;

test("subagent reporter: an answer settles the wait", async () => {
	const f = fixture("placed", false);
	const result = settledOrWithdrawn(f.submission, f.subagent, async () => {}, context);
	f.settle(answered);
	assert.equal(await result, answered);
	assert.deepEqual(f.aborts, []);
});

test("subagent reporter: a message still queued once the subagent is idle is withdrawn, not awaited forever", async () => {
	// The subagent's run failed with this message queued behind it: Durable leaves it queued and nothing places it.
	const f = fixture("queued", false);
	const result = settledOrWithdrawn(f.submission, f.subagent, async () => {}, context);
	f.idle();
	assert.equal(await result, undefined);
	assert.deepEqual(f.aborts, ["aborted"]);
});

test("subagent reporter: a message placed meanwhile is awaited, not withdrawn", async () => {
	const f = fixture("queued", true);
	// The pause lets an admission in flight place the message.
	const result = settledOrWithdrawn(
		f.submission,
		f.subagent,
		async () => {
			f.setStatus("placed");
		},
		context,
	);
	setTimeout(() => f.settle(answered), 10);
	assert.equal(await result, answered);
	assert.deepEqual(f.aborts, []);
});

test("subagent failure text prefers a trimmed, bounded detail and falls back to the reason", () => {
	assert.equal(failureText("model_error", " 400 Invalid request \n"), "400 Invalid request");
	assert.equal(failureText("no_model", "Model faux/gone is not available"), "Model faux/gone is not available");
	assert.equal(failureText("model_error", "   "), "model_error");
	assert.equal(failureText("model_error", undefined), "model_error");
	assert.equal(failureText("model_error", null), "model_error");
	assert.equal(failureText("interrupted", { reason: "restart_limit" }), '{"reason":"restart_limit"}');
	const bounded = failureText("model_error", { message: "x".repeat(500) });
	assert.equal(bounded.length, 200);
	assert(bounded.startsWith('{"message":"xxx'));
	assert(bounded.endsWith("…"));
	assert(!bounded.includes("[object Object]"));
});

test("manager settle failures read the run failure detail before the last reply", () => {
	const errorReply = { stopReason: "error", errorMessage: "last error" } as unknown as AssistantMessage;
	const blankError = { stopReason: "error", errorMessage: undefined } as unknown as AssistantMessage;
	const stopReply = { stopReason: "stop" } as unknown as AssistantMessage;
	assert.equal(settleFailure(false, { reason: "model_error", detail: "400 upstream" }, stopReply), "400 upstream");
	assert.equal(
		settleFailure(false, { reason: "no_model", detail: "Model faux/gone is not available" }, stopReply),
		"Model faux/gone is not available",
	);
	assert.equal(settleFailure(false, { reason: "model_error" }, errorReply), "model_error");
	assert.equal(settleFailure(false, undefined, errorReply), "last error");
	assert.equal(settleFailure(false, undefined, blankError), "its last run failed");
	assert.equal(settleFailure(false, undefined, stopReply), undefined);
	assert.equal(
		settleFailure(true, { reason: "model_error", detail: "400 upstream" }, stopReply),
		"its previous run failed before this message was delivered; send it again (400 upstream)",
	);
	assert.equal(
		settleFailure(true, undefined, stopReply),
		"its previous run failed before this message was delivered; send it again",
	);
});
