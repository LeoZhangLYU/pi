// p2's settings.json carries the durable retention values: how long an idle conversation's active context and an
// unused document stay in a worker's memory. Both take effect at each Durable decision, without a restart.

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateSettings } from "../../src/runtime/settings.ts";

test("settings.json accepts the context and document retention values", () => {
	assert.deepEqual(validateSettings({ contextRetentionMs: 60_000, documentRetentionMs: 0 }), {
		contextRetentionMs: 60_000,
		documentRetentionMs: 0,
	});
	assert.throws(() => validateSettings({ contextRetentionMs: -1 }), /Invalid settings/);
	assert.throws(() => validateSettings({ documentRetentionMs: 1.5 }), /Invalid settings/);
});
