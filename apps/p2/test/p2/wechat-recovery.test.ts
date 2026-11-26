import assert from "node:assert/strict";
import { test } from "node:test";
import { nextPollDelay } from "../../plugins/wechat/curate.ts";

test("a lost token ends polling instead of backing off", () => {
	// -14: the login must be redone; retrying forever would just fail silently.
	assert.deepEqual(nextPollDelay({ ok: false, code: -14, message: "" }, 1000), { stop: true });
});

test("other failures back off exponentially up to a minute", () => {
	assert.deepEqual(nextPollDelay({ ok: false, code: 500, message: "HTTP 500" }, 1000), {
		stop: false,
		delayMs: 1000,
		next: 2000,
	});
	assert.deepEqual(nextPollDelay({ ok: false, code: -1, message: "net" }, 60_000), {
		stop: false,
		delayMs: 60_000,
		next: 60_000,
	});
});

test("a long-poll timeout is no failure and polls again at once", () => {
	// getUpdates reports a timed-out or aborted poll as an empty result, but a raw timeout arrives as a failure.
	assert.deepEqual(nextPollDelay({ ok: false, code: -1, message: "The operation was aborted" }, 4000), {
		stop: false,
		delayMs: 4000,
		next: 8000,
	});
	assert.deepEqual(nextPollDelay({ ok: true, value: { updates: [], buf: "" } }, 4000), {
		stop: false,
		delayMs: 0,
		next: 1000,
	});
});
