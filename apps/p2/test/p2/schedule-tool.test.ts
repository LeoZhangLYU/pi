// The schedule tool: it is the main agent's, it refuses a manager the session's team does not have (or that is an
// executor, the HR manager included), converts its primitive schedule arguments into the contract's four kinds, and lists
// the tasks the scheduler holds with every field its reply prints.
//
// Creating a task end to end needs a hired manager, and hiring goes through the HR manager's turn; that runs in
// team.test.ts. Here `create` is checked up to the scheduler (rejections and the request it forwards), and `list` runs
// against a task seeded directly in the server's scheduler, so no model turn is involved.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type DocumentReader,
	ROOT_CONVERSATION_ID,
	type TaskId,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Held, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { type Schedule, type ScheduledTask, Scheduler, ScheduleService } from "../../plugins/schedule/contract.ts";
import { TeamDoc, type TeamMember } from "../../plugins/schedule/contract.worker.ts";
import {
	createScheduleExtension,
	parseEvery,
	type ScheduleReply,
	type ScheduleRequest,
} from "../../plugins/schedule/tool.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { guardTool } from "../../src/runtime/tool-access.ts";
import { type Fixture, holdIn, startFixture, until } from "./helpers.ts";

/** A team registry with only the members a test needs: `hr` is the default, hired before roles existed. */
const team = (agents: Record<string, TeamMember>) => ({ agents, reporters: {} });

/** A tool call's API whose only reads and commit are the ones the requirement checks use. */
function api(conversationId: number, agents: Record<string, TeamMember>): ToolExecutionApi {
	const documents: Record<string, unknown> = { "p2.main": undefined, "p2.subagents": team(agents) };
	const reader = {
		snapshot: async (doc: { definition: { kind: string } }) => documents[doc.definition.kind],
	} as unknown as DocumentReader;
	return {
		conversationId: conversationId as ConversationId,
		taskId: 1 as TaskId,
		callId: "fixture-call",
		snapshot: reader.snapshot,
		commit: async (change: (tx: Tx) => unknown) => change({} as Tx),
	} as unknown as ToolExecutionApi;
}

const output = (result: { output?: readonly { type: string; text?: string }[] }): string =>
	(result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("");

/** An extension with a `query` that records the requests it forwards. */
function extension(sent: ScheduleRequest[], reply?: (request: ScheduleRequest) => ScheduleReply) {
	const created = createScheduleExtension(
		async (request) => {
			sent.push(request);
			return reply?.(request) ?? { tasks: [] };
		},
		() => "session-1",
	);
	return { extension: created, tool: guardTool(created.tools![0]!) };
}

test("the schedule tool is the main agent's, and its section tells only a top-level conversation", async () => {
	const { extension: extensionValue } = extension([]);
	const tool = extensionValue.tools![0];
	assert.equal(tool?.name, "schedule");
	assert.equal(tool?.scope, "main");
	assert.equal(tool?.replay, "safe");
	const section = extensionValue.sections?.[0];
	assert.equal(section?.key, "scheduled-tasks");
	const render = async (conversationId: number) =>
		await section?.render(
			{
				conversationId: conversationId as ConversationId,
				read: api(conversationId, {}),
			} as unknown as Parameters<NonNullable<typeof section>["render"]>[0],
			BACKGROUND_CONTEXT,
		);
	assert.match((await render(ROOT_CONVERSATION_ID)) ?? "", /scheduled tasks/i);
	assert.equal(await render(2), undefined);

	// The scope refuses a call from a conversation that is not top-level; `p2.main` is unset, so only 1 is.
	const elsewhere = await extension([]).tool.execute({ action: "list" }, api(2, {}), BACKGROUND_CONTEXT);
	assert.equal(elsewhere.isError, true);
	assert.match(output(elsewhere), /main conversation/);
});

test("create refuses a manager the team does not have, the HR manager and an archived manager", async () => {
	const { tool } = extension([]);
	const create = (manager: string, agents: Parameters<typeof api>[1] = {}) =>
		tool.execute(
			{ action: "create", name: "Weekly report", prompt: "Summarize the week", manager, every: "day", at: "08:00" },
			api(ROOT_CONVERSATION_ID, agents),
			BACKGROUND_CONTEXT,
		);
	const unknown = await create("nobody", { hr: { role: "hr" } });
	assert.equal(unknown.isError, true);
	assert.equal(output(unknown), "nobody is not an active manager in this session's team.");
	// The default team's only member is the HR manager, whose role is `hr`, not `manager`.
	const hr = await create("hr", { hr: { role: "hr" } });
	assert.equal(hr.isError, true);
	assert.equal(output(hr), "hr is not an active manager in this session's team.");
	// A member without a role is an executor.
	const executor = await create("writer", { writer: {} });
	assert.equal(executor.isError, true);
	assert.match(output(executor), /not an active manager/);
	const archived = await create("ops", { ops: { role: "manager", archived: true } });
	assert.equal(archived.isError, true);
	assert.match(output(archived), /not an active manager/);
});

test("create sends the session's own id and the schedule its primitive arguments name", async () => {
	const sent: ScheduleRequest[] = [];
	const { tool } = extension(sent, () => ({
		task: {
			id: "task-1",
			name: "Weekly report",
			prompt: "Summarize the week",
			session: "session-1",
			manager: "ops",
			schedule: { kind: "weekly", days: [1, 4], at: "09:00" },
			enabled: true,
			createdAt: 1,
			nextRunAt: 1_800_000_000_000,
		},
	}));
	const result = await tool.execute(
		{
			action: "create",
			name: "Weekly report",
			prompt: "Summarize the week",
			manager: "ops",
			every: "weekday:MON,THU",
			at: "09:00",
		},
		api(ROOT_CONVERSATION_ID, { ops: { role: "manager" } }),
		BACKGROUND_CONTEXT,
	);
	assert.equal(result.isError, false, output(result));
	assert.deepEqual(sent, [
		{
			action: "create",
			task: {
				name: "Weekly report",
				prompt: "Summarize the week",
				manager: "ops",
				schedule: { kind: "weekly", days: [1, 4], at: "09:00" },
				session: "session-1",
			},
		},
	]);
	// The id is in the reply: the agent manages the task by it later.
	assert.match(output(result), /task-1/);
	assert.match(output(result), /weekly Mon,Thu 09:00/);
});

test("update sends only what it changes, and enable/disable set the flag", async () => {
	const sent: ScheduleRequest[] = [];
	const task = (enabled: boolean): ScheduledTask => ({
		id: "task-1",
		name: "Weekly report",
		prompt: "Summarize the week",
		session: "session-1",
		manager: "ops",
		schedule: { kind: "daily", at: "08:00" },
		enabled,
		createdAt: 1,
		nextRunAt: 1_800_000_000_000,
	});
	const { tool } = extension(sent, () => ({ task: task(false) }));
	const apiWithTeam = api(ROOT_CONVERSATION_ID, { hr: { role: "hr" }, ops: { role: "manager" } });
	const renamed = await tool.execute(
		{ action: "update", id: "task-1", name: "Daily report" },
		apiWithTeam,
		BACKGROUND_CONTEXT,
	);
	assert.equal(renamed.isError, false, output(renamed));
	assert.deepEqual(sent, [{ action: "update", change: { id: "task-1", name: "Daily report" } }]);
	// A schedule is replaced whole, and its days are sorted as the contract stores them.
	sent.length = 0;
	await tool.execute(
		{ action: "update", id: "task-1", manager: "ops", every: "weekday:SUN,MON", at: "07:00" },
		apiWithTeam,
		BACKGROUND_CONTEXT,
	);
	assert.deepEqual(sent, [
		{
			action: "update",
			change: { id: "task-1", manager: "ops", schedule: { kind: "weekly", days: [0, 1], at: "07:00" } },
		},
	]);
	// An update that names a time without a kind is refused before anything is sent.
	sent.length = 0;
	const orphaned = await tool.execute(
		{ action: "update", id: "task-1", at: "07:00" },
		apiWithTeam,
		BACKGROUND_CONTEXT,
	);
	assert.equal(orphaned.isError, true);
	assert.equal(sent.length, 0);
	sent.length = 0;
	const paused = await tool.execute({ action: "disable", id: "task-1" }, apiWithTeam, BACKGROUND_CONTEXT);
	assert.equal(paused.isError, false, output(paused));
	assert.deepEqual(sent, [{ action: "update", change: { id: "task-1", enabled: false } }]);
	assert.match(output(paused), /paused/);
	// An update still checks the manager it names.
	sent.length = 0;
	const refused = await tool.execute(
		{ action: "update", id: "task-1", manager: "hr" },
		apiWithTeam,
		BACKGROUND_CONTEXT,
	);
	assert.equal(refused.isError, true);
	assert.equal(sent.length, 0);
});

test("parseEvery reads the four kinds and refuses what names none", () => {
	const ok = (every: string, at?: string, everyMinutes?: number): Schedule => {
		const parsed = parseEvery(every, at, everyMinutes);
		assert(parsed.ok, JSON.stringify(parsed));
		return parsed.value;
	};
	assert.deepEqual(ok("day", "08:00"), { kind: "daily", at: "08:00" });
	assert.deepEqual(ok("weekdays", "08:00"), { kind: "weekdays", at: "08:00" });
	assert.deepEqual(ok("weekday:MON,THU", "09:00"), { kind: "weekly", days: [1, 4], at: "09:00" });
	// Days are deduplicated and sorted as the contract stores them; the default time is 09:00.
	assert.deepEqual(ok("weekday:thu,mon,THU"), { kind: "weekly", days: [1, 4], at: "09:00" });
	assert.deepEqual(ok("interval", undefined, 30), { kind: "interval", everyMinutes: 30 });
	for (const [every, at, everyMinutes] of [
		["hourly", "08:00", undefined],
		["interval", undefined, 0],
		["weekday:FUNDAY", "08:00", undefined],
		["day", "8:00", undefined],
	] as const) {
		const parsed = parseEvery(every, at, everyMinutes);
		assert.equal(parsed.ok, false, `${every} at ${at}`);
	}
});

test("list prints the tasks the scheduler holds with every field the reply names", async () => {
	let fixture: Fixture | undefined;
	try {
		fixture = await startFixture();
		const scheduler: Held<typeof Scheduler> = fixture.server.host.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		const seeded: ScheduledTask = await scheduler.create(
			{
				name: "Weekly report",
				prompt: "Summarize the week",
				session: "session-1",
				manager: "ops",
				schedule: { kind: "weekdays", at: "08:00" },
				nextRunAt: 1_800_000_000_000,
			},
			BACKGROUND_CONTEXT,
		);
		const { tool } = extension([], (request) => {
			assert.equal(request.action, "list");
			return { tasks: [seeded] };
		});
		const result = await tool.execute({ action: "list" }, api(ROOT_CONVERSATION_ID, {}), BACKGROUND_CONTEXT);
		assert.equal(result.isError, false, output(result));
		const text = output(result);
		for (const part of [
			seeded.id,
			seeded.name,
			`manager ${seeded.manager}`,
			"weekdays 08:00",
			new Date(seeded.nextRunAt).toLocaleString(),
			"last never",
		])
			assert.ok(text.includes(part), `${part} is missing from ${text}`);
		// An empty scheduler says so instead.
		const empty = await extension([], () => ({ tasks: [] })).tool.execute(
			{ action: "list" },
			api(ROOT_CONVERSATION_ID, {}),
			BACKGROUND_CONTEXT,
		);
		assert.equal(output(empty), "No scheduled tasks.");
	} finally {
		await fixture?.close();
	}
});

test("the tool binds the scheduler and the team registry by their contracts", () => {
	// What the tool reaches binds by name, version and shape: a changed contract without a version bump would not.
	assert.equal(ScheduleService.name, "p2.schedule-service");
	assert.equal(ScheduleService.version, 1);
	assert.equal(TeamDoc.definition.kind, "p2.subagents");
	assert.equal(TeamDoc.definition.version, 2);
});

test("a session's main agent reaches the server's scheduler through the worker's tool", async () => {
	let fixture: Fixture | undefined;
	let chat: RefIn<typeof Chat, "participant"> | undefined;
	try {
		fixture = await startFixture();
		const sessions = await holdIn(fixture.browser(), Sessions, {}, "owner");
		const session = await sessions.create({ cwd: fixture.workspace, title: "Scheduled" }, BACKGROUND_CONTEXT);
		chat = await holdIn(fixture.browser(), Chat, { session: session.id, conversation: 1 }, "participant");
		await chat.send({ text: 'schedule {"action":"list"}', requestId: "schedule-list" }, BACKGROUND_CONTEXT);
		const view = await until(chat.view, (value) =>
			(value?.entries ?? []).some((entry) =>
				(entry.model ?? []).some((message) => message.role === "toolResult" && message.toolName === "schedule"),
			),
		);
		const result = (view?.entries ?? [])
			.flatMap((entry) => entry.model ?? [])
			.filter((message): message is ToolResultMessage => message.role === "toolResult")
			.find((message) => message.toolName === "schedule");
		assert.equal(result?.isError, false, JSON.stringify(result?.content));
		assert.match(
			(result?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
			/No scheduled tasks\./,
		);
	} finally {
		chat?.release();
		await fixture?.close();
	}
});
