import assert from "node:assert/strict";
import { test } from "node:test";
import { poll } from "./helpers.ts";

test("系统校时不提前结束轮询，模拟日期冻结时仍有真实超时", { timeout: 5000 }, async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	await poll(() => {
		if (Date.now() > 0) return true;
		t.mock.timers.setTime(60_000);
		return false;
	}, 1000);
	await assert.rejects(
		poll(() => false, 25, "fixture"),
		/timed out waiting for fixture/,
	);
});
