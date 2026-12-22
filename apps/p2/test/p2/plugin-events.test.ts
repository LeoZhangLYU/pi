import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as sdk from "@p2/app/v1/worker";
import type { SubagentState } from "../../plugins/subagents/contract.worker.ts";
import { endDelegation, openDelegation } from "../../plugins/subagents/team.ts";

const fields = { from: "main", to: "runner", parent: ROOT_CONVERSATION_ID, text: "private task" };

test("委派按完成顺序发布，重入不重复，不含正文", () => {
	const state: SubagentState = { agents: {}, reporters: {} };
	openDelegation(state, fields, 1);
	openDelegation(state, fields, 2);
	endDelegation(state, 2, "failed", 3, "secret");
	endDelegation(state, 2, "done", 4);
	endDelegation(state, 1, "done", 3);
	assert.deepEqual(state.completions, [
		{ seq: 1, id: 2, member: "runner", status: "failed", at: 3 },
		{ seq: 2, id: 1, member: "runner", status: "done", at: 3 },
	]);
});

test("异步处理失败时游标和缺口不前移，重试仍能收到事件", async () => {
	const cursor = { through: 0, missed: 0 };
	const events: sdk.TeamCompletion[] = [{ seq: 3, id: 2, member: "runner", status: "done", at: 1 }];
	const failure = Promise.withResolvers<void>();
	const pending = sdk.consumeTeamEvents(cursor, events, () => failure.promise);
	const rejected = assert.rejects(failure.promise, /retry/);
	failure.reject(new Error("retry"));
	await rejected;
	await assert.rejects(Promise.resolve(pending), /retry/);
	assert.deepEqual(cursor, { through: 0, missed: 0 });
	const received: number[] = [];
	await sdk.consumeTeamEvents(cursor, events, async (event) => {
		received.push(event.id);
	});
	assert.deepEqual(received, [2]);
	assert.deepEqual(cursor, { through: 3, missed: 2 });
});

test("持久订阅报告缺口，失败批次可重试，过期的重放不会回退游标", async () => {
	const state: SubagentState = { agents: {}, reporters: {} };
	for (let id = 1; id <= 260; id++) {
		openDelegation(state, fields, id);
		endDelegation(state, id, "stopped", id);
	}
	const events = state.completions ?? [];
	assert.equal(events.length, 256);
	const cursor = { through: 2, missed: 0 };
	await assert.rejects(
		sdk.consumeTeamEvents(cursor, events, () => {
			throw new Error("retry");
		}),
		/retry/,
	);
	assert.equal(cursor.through, 2);
	const received: number[] = [];
	await sdk.consumeTeamEvents(cursor, events, (event) => {
		received.push(event.id);
	});
	await sdk.consumeTeamEvents(cursor, events.slice(0, 2), () => assert.fail());
	assert.deepEqual(cursor, { through: 260, missed: 2 });
	assert.equal(received.length, 256);
	assert.equal(received[0], 5);
});
