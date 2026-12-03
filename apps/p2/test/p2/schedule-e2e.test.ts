// The scheduled-task chain end to end (fake provider): the main agent creates a task with its `schedule` tool, the
// scheduler fires it at a real minute boundary, the main agent hands it to the manager it names, the manager delegates
// to its executor, and the manager's report comes back to the main conversation (the WeChat bot's final answer).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Held, type Host, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { type ScheduledTask, Scheduler } from "../../plugins/schedule/contract.ts";
import { type Session, Sessions } from "../../plugins/sessions/contract.ts";
import { AGENT_MESSAGE_ENTRY, type AgentMessage, Subagents } from "../../plugins/subagents/contract.ts";
import { type Fixture, hire, holdIn, startFixture, textsOf, until } from "./helpers.ts";

const agentMessages = (view: ConversationView | null | undefined): AgentMessage[] =>
	(view?.entries ?? [])
		.filter((entry) => entry.kind === AGENT_MESSAGE_ENTRY)
		.map((entry) => entry.data as AgentMessage);

/** Whether the conversation has no run going. */
const idle = (view: ConversationView | null | undefined): boolean =>
	(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run === undefined;

describe("scheduled task end to end (fake provider)", () => {
	let fixture: Fixture;
	let server: Host;
	let app: Host;
	let scheduler: Held<typeof Scheduler>;
	let session: Session;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;

	before(async () => {
		fixture = await startFixture();
		server = fixture.server.host;
		app = fixture.browser();
		scheduler = server.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		const sessions = await holdIn(app, Sessions, {}, "owner");
		session = await sessions.create(
			{
				cwd: fixture.workspace,
				title: "Scheduled end to end",
				model: { provider: "faux", modelId: "faux-1" },
				thinkingLevel: "off",
			},
			BACKGROUND_CONTEXT,
		);
		chat = await holdIn(app, Chat, { session: session.id, conversation: 1 }, "participant");
		children = await holdIn(app, Subagents, {}, "reader");
	});
	after(async () => {
		await fixture?.close();
	});

	it("creates with the schedule tool and reports the delegated work back to the main conversation", async () => {
		await hire(chat, children, session.id, { name: "lead", role: "manager", duty: "splits the work" });
		const exec = await hire(chat, children, session.id, { name: "exec-1", manager: "lead", tools: ["bash"] });

		// The fake provider answers the `schedule <json>` prompt with the matching tool call: a one-minute interval task.
		await until(chat.view, idle);
		await chat.send(
			{
				text: `schedule ${JSON.stringify({
					action: "create",
					name: "e2e report",
					prompt: `delegate ${JSON.stringify({ action: "send", name: "exec-1", message: "do the thing" })}`,
					manager: "lead",
					every: "interval",
					everyMinutes: 1,
				})}`,
				requestId: "e2e-schedule-create",
			},
			BACKGROUND_CONTEXT,
		);

		// The tool's write lands in the server's task store.
		let task: ScheduledTask | undefined;
		for (let waited = 0; task === undefined && waited < 30_000; waited += 100) {
			task = (await scheduler.list(BACKGROUND_CONTEXT)).find((each) => each.name === "e2e report");
			if (task === undefined) await sleep(100);
		}
		assert.ok(task, "the schedule tool did not create the task");
		// The fake provider drives the tool in an owner-started turn: the task carries that authority for its fires.
		assert.equal(task.ownerOrigin, true);
		await until(chat.view, idle);

		// A real minute boundary: the background scan may fire first, so the tick's count is not asserted.
		while (Date.now() < task.nextRunAt) await sleep(Math.min(1_000, task.nextRunAt - Date.now()));
		await scheduler.tick(BACKGROUND_CONTEXT);

		// main → lead → exec-1 → lead: the manager's answer reaches the main conversation after the delegated work.
		const reported = await until(
			chat.view,
			(view) => agentMessages(view).some((each) => each.from.name === "lead" && each.intent === "answered"),
			120_000,
		);
		const answer = agentMessages(reported).find((each) => each.from.name === "lead" && each.intent === "answered");
		assert.match(answer?.text ?? "", /do the thing/);

		// The executor answered the work it was delegated (the fake executor echoes its input).
		const execChat = await holdIn(
			app,
			Chat,
			{ session: session.id, conversation: exec.conversationId },
			"participant",
		);
		await until(
			execChat.view,
			(view) => textsOf(view).some((text) => text.startsWith("Echo: do the thing")),
			120_000,
		);
		execChat.release();

		// The main agent's final answer to the trigger turn.
		const settled = await until(chat.view, idle, 120_000);
		assert.ok(
			textsOf(settled).some((text) => text.startsWith("Echo: [定时任务] e2e report")),
			JSON.stringify(textsOf(settled).slice(0, 5)),
		);

		// The run is booked and the next slot is the one after the slot it fired for.
		const fired = (await scheduler.list(BACKGROUND_CONTEXT)).find((each) => each.id === task.id);
		assert.equal(fired?.lastStatus, "ok");
		assert.ok((fired?.nextRunAt ?? 0) > task.nextRunAt);
	});
});
