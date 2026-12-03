// The bot session's model heal: the pure decision that moves a stored row onto the owner's default, and when it must
// leave the row alone.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { healModel } from "../../plugins/wechat/server.ts";

type Model = { provider: string; modelId: string };

const model = (provider: string, modelId: string): Model => ({ provider, modelId });
const resolveOnly =
	(...resolvable: Model[]) =>
	(provider: string, modelId: string): boolean =>
		resolvable.some((each) => each.provider === provider && each.modelId === modelId);

const DEFAULT = model("faux", "faux-1");
const LEGACY = model("anthropic", "claude-sonnet-5-5");
const UNKNOWN = model("unknown", "not-signed-in");

describe("the bot session's model heal", () => {
	const cases: readonly {
		readonly name: string;
		readonly existing: Model;
		readonly chosen?: Model;
		readonly resolvable: readonly Model[];
		readonly expected?: Model;
	}[] = [
		{
			name: "an anthropic row stays when the default does not resolve",
			existing: LEGACY,
			chosen: UNKNOWN,
			resolvable: [],
		},
		{
			name: "an anthropic row moves to a resolving default",
			existing: LEGACY,
			chosen: DEFAULT,
			resolvable: [DEFAULT],
			expected: DEFAULT,
		},
		{
			name: "an unresolvable row moves to a resolving default",
			existing: UNKNOWN,
			chosen: DEFAULT,
			resolvable: [DEFAULT],
			expected: DEFAULT,
		},
		{
			name: "a resolvable row stays when the default does not resolve",
			existing: DEFAULT,
			chosen: UNKNOWN,
			resolvable: [DEFAULT],
		},
		{
			name: "the row's own model as default changes nothing",
			existing: DEFAULT,
			chosen: DEFAULT,
			resolvable: [DEFAULT],
		},
		{ name: "no default changes nothing", existing: LEGACY, resolvable: [] },
	];
	for (const testCase of cases)
		it(testCase.name, () => {
			assert.deepEqual(
				healModel(testCase.existing, testCase.chosen, resolveOnly(...testCase.resolvable)),
				testCase.expected,
			);
		});
});
