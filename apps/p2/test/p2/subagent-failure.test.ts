// A subagent whose run fails by the model reports the failure's detail, not just its reason: the main agent hears
// `[failed] <detail>` once the member's run ended `model_error`.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { AGENT_MESSAGE_ENTRY, type AgentMessage, Subagents } from "../../plugins/subagents/contract.ts";
import { type Fixture, hire, holdIn, startFixture, until } from "./helpers.ts";

const failedReports = (view: ConversationView | null | undefined): AgentMessage[] =>
	(view?.entries ?? [])
		.filter((entry) => entry.kind === AGENT_MESSAGE_ENTRY)
		.map((entry) => entry.data as AgentMessage)
		.filter((message) => message.intent === "failed" && message.from.name === "failer");

describe("subagent failure reports (fake provider)", () => {
	let fixture: Fixture;
	before(async () => {
		fixture = await startFixture();
	});
	after(async () => {
		await fixture?.close();
	});

	it("reports the model error's detail to the main conversation", async () => {
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const agents = await holdIn(owner, Subagents, {}, "reader");
		const session = await sessions.create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT);
		const chat = await holdIn(owner, Chat, { session: session.id, conversation: 1 }, "participant");
		await hire(chat, agents, session.id, { name: "failer" });
		await chat.send(
			{
				text: `subagent ${JSON.stringify({ action: "send", name: "failer", message: "model-error" })}`,
				requestId: "failer-model-error",
			},
			BACKGROUND_CONTEXT,
		);
		const view = await until(chat.view, (value) => failedReports(value).length === 1, 60_000);
		assert.equal(failedReports(view)[0]?.text, "fixture model error");
	});
});
