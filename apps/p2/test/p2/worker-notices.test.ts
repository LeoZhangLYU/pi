import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkerNotice, runFailedLine, singleLine } from "../../src/runtime/report-log.ts";

test("a failed-run report is one log line with its reason and a bounded, single-line error", () => {
	const line = runFailedLine({
		reason: "model_error",
		error: new Error("400 upstream error:\n  The content[].thinking ...\n(request_id: 7228c8e3)"),
	});
	assert.equal(
		line,
		"p2 worker: durable run failed: model_error: 400 upstream error: The content[].thinking ... (request_id: 7228c8e3)",
	);
	assert(!line.includes("\n"));
	const long = runFailedLine({ reason: "no_model", error: "x".repeat(1000) });
	assert.equal(long.length, "p2 worker: durable run failed: no_model: ".length + 500);
	assert(long.endsWith("…"));
});

test("singleLine uses a non-Error value's text and trims spacing", () => {
	assert.equal(singleLine("a\nb\r\nc"), "a b c");
	assert.equal(singleLine(new Error("  spaced  ")), "spaced");
});

test("a failed-run notice is kept when its error mentions aborted:; other worker notices keep the aborted: filter", () => {
	assert.equal(
		isWorkerNotice("p2 worker: durable run failed: model_error: upstream request aborted: socket hang up"),
		true,
	);
	assert.equal(isWorkerNotice("p2 worker: durable run failed: no_model: No model is configured"), true);
	assert.equal(isWorkerNotice("p2 worker: something failed: aborted: by user"), false);
	assert.equal(isWorkerNotice("p2 worker: start of env failed: no docker"), true);
	assert.equal(isWorkerNotice("durable: task_error: boom"), false);
});
