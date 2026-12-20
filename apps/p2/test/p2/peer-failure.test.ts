import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunFailure } from "@earendil-works/pi-durable";
import { peerRunFailure } from "../../plugins/conversations/worker.ts";

const failure = (reason: RunFailure["reason"], detail?: string, taskId = 7): RunFailure => ({
	taskId: taskId as RunFailure["taskId"],
	inputs: [],
	reason,
	...(detail === undefined ? {} : { detail }),
});

test("a peer hears of failed runs, not stops or resets, with the detail or else the reason", () => {
	assert.equal(peerRunFailure(undefined), undefined);
	assert.equal(peerRunFailure(failure("aborted")), undefined);
	assert.equal(peerRunFailure(failure("reset")), undefined);
	assert.deepEqual(peerRunFailure(failure("model_error", " 400 upstream ", 7)), {
		reason: "model_error",
		text: "400 upstream",
		taskId: 7,
	});
	assert.deepEqual(peerRunFailure(failure("no_model", "Model faux/gone is not available", 8)), {
		reason: "no_model",
		text: "Model faux/gone is not available",
		taskId: 8,
	});
	assert.deepEqual(peerRunFailure(failure("no_model", "   ", 9)), {
		reason: "no_model",
		text: "no_model",
		taskId: 9,
	});
	assert.deepEqual(peerRunFailure(failure("interrupted", undefined, 10)), {
		reason: "interrupted",
		text: "interrupted",
		taskId: 10,
	});
});
