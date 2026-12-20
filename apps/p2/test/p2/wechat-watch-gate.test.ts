// The WeChat answer watch's gate: which rounds read, and when a round consumes its wake. A failed round keeps the
// wake and retries (one transient error must not close the gate until the next WeChat message), a send due a retry
// keeps it open, a stopped worker makes the wake wait for it to run, and a retry that keeps failing gives up until
// the status moves again.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WatchGate } from "../../plugins/wechat/watch-gate.ts";

/** A gate after a baseline round with nothing else pending. */
function baselined(): WatchGate {
	const gate = new WatchGate();
	gate.read(false);
	return gate;
}

describe("the WeChat answer watch's gate", () => {
	it("reads every round before the baseline, whatever woke it", () => {
		const gate = new WatchGate();
		assert.equal(gate.reading(false, false, false, false), true);
		assert.equal(gate.reading(false, false, false, false), true);
	});

	it("after the baseline, reads only while the worker runs and the session status moved", () => {
		const gate = baselined();
		assert.equal(gate.reading(true, false, false, false), false);
		gate.moved();
		// The wake waits for the worker instead of being consumed by a round that could not read.
		assert.equal(gate.reading(true, false, false, false), false);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("keeps the next round reading after a busy one: the settle may land a round late", () => {
		const gate = baselined();
		gate.moved();
		gate.read(true);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("a failed round keeps its wake and the next round retries", () => {
		const gate = baselined();
		gate.moved();
		assert.equal(gate.reading(true, true, false, false), true);
		// The round threw before it could read: the wake must survive it.
		assert.equal(gate.failed(), false);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("gives up after the retry limit until the status moves again", () => {
		const gate = baselined();
		gate.moved();
		for (let round = 1; round < WatchGate.RETRY_LIMIT; round++) {
			assert.equal(gate.reading(true, true, false, false), true);
			assert.equal(gate.failed(), false);
		}
		assert.equal(gate.reading(true, true, false, false), true);
		assert.equal(gate.failed(), true);
		// The status was consumed with the give-up: nothing holds while the session is quiet.
		assert.equal(gate.reading(true, true, false, false), false);
		gate.moved();
		assert.equal(gate.reading(true, true, false, false), true);
	});

	it("a move that lands during the round that gives up is a new wake", () => {
		const gate = baselined();
		gate.moved();
		for (let round = 1; round < WatchGate.RETRY_LIMIT; round++) {
			gate.reading(true, true, false, false);
			gate.failed();
		}
		assert.equal(gate.reading(true, true, false, false), true);
		// The status changes while the failing round still runs: give-up keeps that move as the next wake.
		gate.moved();
		assert.equal(gate.failed(), true);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("a read clears earlier failures", () => {
		const gate = baselined();
		gate.moved();
		for (let round = 1; round < WatchGate.RETRY_LIMIT; round++) {
			gate.reading(true, true, false, false);
			gate.failed();
		}
		gate.read(false);
		gate.moved();
		assert.equal(gate.failed(), false);
	});

	it("a send due a retry keeps the gate open for the next round", () => {
		const gate = baselined();
		gate.moved();
		gate.read(false, true);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false, false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("a move that lands while the worker is stopped waits for it to run", () => {
		const gate = baselined();
		gate.moved();
		assert.equal(gate.reading(true, false, false, false), false);
		gate.idle();
		// The worker stopped under the move: the wake waits instead of being consumed by a round that could not read.
		assert.equal(gate.reading(true, false, false, false), false);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});

	it("a pending send retry waits for the worker", () => {
		const gate = baselined();
		gate.read(false, true);
		gate.idle();
		assert.equal(gate.reading(true, false, false, false), false);
		assert.equal(gate.reading(true, true, false, false), true);
	});

	it("a move that lands while a round is reading waits for the next round", () => {
		const gate = baselined();
		gate.moved();
		assert.equal(gate.reading(true, true, false, false), true);
		// The status changes while the round is still reading: work may have started after the read looked.
		gate.moved();
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), true);
		gate.read(false);
		assert.equal(gate.reading(true, true, false, false), false);
	});
});
