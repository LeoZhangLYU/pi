// The Team panel's task count: the work given out, though the registry keeps only the newest ended delegations.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { delegationsGivenOut } from "../../plugins/subagents/contract.ts";

describe("the team's task count", () => {
	it("counts the work given out, not the rows kept", () => {
		assert.equal(delegationsGivenOut([]), 0);
		// The registry keeps the newest 100 ended delegations: rows 45..144 are those of 144 given out.
		const kept = Array.from({ length: 100 }, (_, index) => ({ id: 45 + index }));
		assert.equal(delegationsGivenOut(kept), 144);
		// Open delegations beyond the kept ended ones count too (the newest row is always kept).
		assert.equal(delegationsGivenOut([{ id: 9 }, { id: 7 }]), 9);
	});
});
