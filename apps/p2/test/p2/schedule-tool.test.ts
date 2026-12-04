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
import { parseEvery } from "../../plugins/schedule/schedule.ts";
import { createScheduleExtension, type ScheduleReply, type ScheduleRequest } from "../../plugins/schedule/tool.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.worker.ts";
import { guardTool } from "../../src/runtime/tool-access.ts";
import { expectChord, type Fixture, holdIn, startFixture, until } from "./helpers.ts";

/** A team registry with only the members a test needs: `hr` is the default, hired before roles existed. */
const team = (agents: Record<string, TeamMember>) => ({ agents, reporters: {} });

/**
 * A tool call's API whose only reads and commit are the ones the requirement checks use. The current run's input is the
 * owner's, unless `origin` is "peer": the tool registration is `origin: "owner"`, so its calls need one.
 */
function api(
	conversationId: number,
	agents: Record<string, TeamMember>,
	origin: "owner" | "peer" = "owner",
): ToolExecutionApi {
	const documents: Record<string, unknown> = { "p2.main": undefined, "p2.subagents": team(agents) };
	const live = origin === "owner" ? { run: { inputs: [1], taskId: 1 } } : ({} as Record<string, unknown>);
	const entries: Record<number, unknown> = {
		1: {
			kind: "p2.input",
			data: {
				author: { kind: "owner", id: "owner", name: "Owner" },
				text: "schedule it",
				attachments: [],
			},
		},
	};
	const reader = {
		snapshot: async (doc: { definition: { kind: string } }) =>
			doc.definition.kind === "pi.live" ? live : documents[doc.definition.kind],
	} as unknown as DocumentReader;
	return {
		conversationId: conversationId as ConversationId,
		taskId: 1 as TaskId,
		callId: "fixture-call",
		snapshot: reader.snapshot,
		commit: async (change: (tx: Tx) => unknown) =>
			change({
				submission: async (id: number) => ({ id, type: "input", entry: id }),
				entry: async (id: number) => entries[id],
			} as unknown as Tx),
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
	assert.equal(tool?.replay, "unsafe", "create appends a task, so a rerun would schedule it twice");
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
				// The turn is the owner's: the task carries that authority for its fires.
				ownerOrigin: true,
			},
		},
	]);
	// The id is in the reply: the agent manages the task by it later.
	assert.match(output(result), /task-1/);
	assert.match(output(result), /weekly Mon,Thu 09:00/);
});

test("create needs every, and refuses fields the named kind does not take", async () => {
	const sent: ScheduleRequest[] = [];
	// The scheduler answers a created task, as the server's does.
	const created = (request: ScheduleRequest): ScheduleReply =>
		request.action === "create"
			? { task: { ...request.task, id: "task-1", enabled: true, createdAt: 1, nextRunAt: 1_800_000_000_000 } }
			: { tasks: [] };
	const { tool } = extension(sent, created);
	const create = (args: Record<string, unknown>) =>
		tool.execute(
			{ action: "create", name: "Report", prompt: "Summarize", manager: "ops", ...args },
			api(ROOT_CONVERSATION_ID, { ops: { role: "manager" } }),
			BACKGROUND_CONTEXT,
		);
	// `everyMinutes` alone names no kind: it must not become a daily task that drops the interval.
	const minutesOnly = await create({ everyMinutes: 30 });
	assert.equal(minutesOnly.isError, true);
	assert.match(output(minutesOnly), /needs a schedule/);
	const atOnly = await create({ at: "08:00" });
	assert.equal(atOnly.isError, true);
	// A field the kind does not take is refused, not silently ignored.
	const dailyWithMinutes = await create({ every: "day", everyMinutes: 30 });
	assert.equal(dailyWithMinutes.isError, true);
	assert.match(output(dailyWithMinutes), /everyMinutes does not go with every "day"/);
	const intervalWithAt = await create({ every: "interval", at: "08:00", everyMinutes: 30 });
	assert.equal(intervalWithAt.isError, true);
	assert.match(output(intervalWithAt), /at does not go with every "interval"/);
	const interval = await create({ every: "interval", everyMinutes: 30 });
	assert.equal(interval.isError, false, output(interval));
	assert.deepEqual(sent.at(-1), {
		action: "create",
		task: {
			name: "Report",
			prompt: "Summarize",
			manager: "ops",
			schedule: { kind: "interval", everyMinutes: 30 },
			session: "session-1",
			ownerOrigin: true,
		},
	});
});

test("update sends only what it changes; enable, disable and remove act on the id", async () => {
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
	// The scheduler answers the stored task: enabled or paused as the change asked.
	const { tool } = extension(sent, (request) => ({
		task: task(request.action === "update" ? (request.change.enabled ?? false) : false),
	}));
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
	sent.length = 0;
	const resumed = await tool.execute({ action: "enable", id: "task-1" }, apiWithTeam, BACKGROUND_CONTEXT);
	assert.deepEqual(sent, [{ action: "update", change: { id: "task-1", enabled: true } }]);
	assert.equal(output(resumed).includes("paused"), false);
	// Dropping a task's owner authority is an update field of its own; absent (the calls above) keeps it.
	sent.length = 0;
	const dropped = await tool.execute(
		{ action: "update", id: "task-1", keepOrigin: false },
		apiWithTeam,
		BACKGROUND_CONTEXT,
	);
	assert.equal(dropped.isError, false, output(dropped));
	assert.deepEqual(sent, [{ action: "update", change: { id: "task-1", keepOrigin: false } }]);
	sent.length = 0;
	// `remove` answers with no task: the scheduler reports nothing to read back.
	const removing = extension(sent, (request) =>
		request.action === "remove" ? { removed: true } : { task: task(true) },
	);
	const removed = await removing.tool.execute({ action: "remove", id: "task-1" }, apiWithTeam, BACKGROUND_CONTEXT);
	assert.equal(removed.isError, false, output(removed));
	assert.deepEqual(sent, [{ action: "remove", id: "task-1" }]);
	assert.match(output(removed), /Removed task task-1/);
	// A task the scheduler does not have (another session's included: the scheduler refuses it) is an error.
	sent.length = 0;
	const { tool: missingTool } = extension(sent, () => ({ error: 'No scheduled task "nope"' }));
	const gone = await missingTool.execute({ action: "remove", id: "nope" }, apiWithTeam, BACKGROUND_CONTEXT);
	assert.equal(gone.isError, true);
	assert.match(output(gone), /No scheduled task "nope"/);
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
		["interval", undefined, undefined],
		["weekday:FUNDAY", "08:00", undefined],
		["day", "8:00", undefined],
		["day", "08:00", 30],
		["interval", "08:00", 30],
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
	// What the tool reaches binds by name, version and shape: a changed contract without a version bump would not. The
	// documents are compared to the subagents plugin's own registry, so a v3 migration there fails here.
	assert.equal(ScheduleService.name, "p2.schedule-service");
	assert.equal(ScheduleService.version, 3);
	const local = TeamDoc.definition;
	const real = Subagents.definition;
	assert.equal(local.kind, real.kind);
	assert.equal(local.version, real.version);
	assert.equal(local.scope, real.scope);
	assert.equal(local.history, real.history);
	assert.equal(local.fork, real.fork);
});

test("a session's worker sees and changes only its own session's tasks", async () => {
	let fixture: Fixture | undefined;
	try {
		const started = await startFixture();
		fixture = started;
		const scheduler: Held<typeof Scheduler> = started.server.host.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		const tasks = await scheduler.list(BACKGROUND_CONTEXT);
		const mine = await scheduler.create(
			{
				name: "Mine",
				prompt: "Report",
				session: "s1",
				manager: "ops",
				schedule: { kind: "daily", at: "08:00" },
			},
			BACKGROUND_CONTEXT,
		);
		const theirs = await scheduler.create(
			{
				name: "Theirs",
				prompt: "Report",
				session: "s2",
				manager: "ops",
				schedule: { kind: "daily", at: "08:00" },
			},
			BACKGROUND_CONTEXT,
		);
		assert.ok(tasks.length <= 2);
		const worker = (session: string) =>
			holdIn(started.as({ kind: "worker", session, generation: 1 }), ScheduleService, {}, "worker");
		const s1 = await worker("s1");
		const listed = await s1.list(BACKGROUND_CONTEXT);
		assert.deepEqual(
			listed.map((task) => task.id),
			[mine.id],
			"another session's task is not listed",
		);
		// Changing or removing it is not found, never another session's task.
		for (const call of [
			s1.update({ id: theirs.id, name: "Taken" }, BACKGROUND_CONTEXT),
			s1.remove({ id: theirs.id }, BACKGROUND_CONTEXT),
		])
			await assert.rejects(call, (error: { code?: string }) => error.code === "not_found");
		// A task cannot be created for another session either.
		await expectChord(
			s1.create(
				{
					name: "Smuggled",
					prompt: "Report",
					session: "s2",
					manager: "ops",
					schedule: { kind: "daily", at: "08:00" },
				},
				BACKGROUND_CONTEXT,
			),
			"forbidden",
		);
		const still = (await scheduler.list(BACKGROUND_CONTEXT)).find((task) => task.id === theirs.id);
		assert.equal(still?.name, "Theirs");
		// The owner's page sees every task.
		const page = await holdIn(started.browser(), ScheduleService, {}, "owner");
		const all = await until(page.tasks, (value) => Boolean(value?.some((task) => task.id === mine.id)));
		assert.deepEqual(all.map((task) => task.id).sort(), [mine.id, theirs.id].sort());
	} finally {
		await fixture?.close();
	}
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
