// The schedule tool: the main agent lists, creates, changes and pauses the session's scheduled tasks. A task fires its
// prompt into this session, whose main agent hands it to the named manager; the tool reaches the server's scheduler
// through `ScheduleService`'s worker variant.

import { defineExtension, ROOT_CONVERSATION_ID, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { Context } from "@p2/app/v1";
import { literal } from "@p2/app/v1";
import { defineP2Tool, isTopLevel, originOf, type P2Tool } from "@p2/app/v1/worker";
import type { NewScheduledTaskSchema, ScheduledTask, ScheduledTaskChangeSchema } from "./contract.ts";
import { TeamDoc } from "./contract.worker.ts";
import { describeSchedule, parseEvery } from "./schedule.ts";

/** What a session worker adds for a new task, and a partial change to one: the contracts' schemas' types. */
type NewScheduledTask = Static<typeof NewScheduledTaskSchema>;
/** The tool's change also decides the task's authority: `keepOrigin: false` drops it (create records it). */
type ScheduledTaskChange = Static<typeof ScheduledTaskChangeSchema> & { readonly keepOrigin?: boolean };

/** What the tool asks of the server's scheduler; the worker facet turns each into `ScheduleService`'s methods. */
export type ScheduleRequest =
	| { readonly action: "list" }
	| { readonly action: "create"; readonly task: NewScheduledTask }
	| { readonly action: "update"; readonly change: ScheduledTaskChange }
	| { readonly action: "remove"; readonly id: string };

/** What the scheduler answered: the list, the one task a change produced, or why it refused. */
export type ScheduleReply = {
	readonly tasks?: readonly ScheduledTask[];
	readonly task?: ScheduledTask;
	readonly removed?: boolean;
	readonly error?: string;
};

/** An instant in the server's local time, as a person reads it. */
const localTime = (instant: number): string => new Date(instant).toLocaleString();

/** The task's last run as one line: its status, when it ran, and why it failed. */
function describeLast(task: ScheduledTask): string {
	if (task.lastStatus === undefined) return "never";
	const when = task.lastRunAt === undefined ? "" : ` ${localTime(task.lastRunAt)}`;
	const error = task.lastError === undefined ? "" : `: ${task.lastError}`;
	return `${task.lastStatus}${when}${error}`;
}

/** One task as the tool lists it: its id (for later actions), name, manager, schedule and runs. */
function describeTask(task: ScheduledTask): string {
	return [
		`- ${task.id} · ${task.name} · manager ${task.manager} · ${describeSchedule(task.schedule)}`,
		`  next ${localTime(task.nextRunAt)} · last ${describeLast(task)}${task.enabled ? "" : " · paused"}${task.ownerOrigin ? " · owner authority" : ""}`,
	].join("\n");
}

/** The reply to a change: the task's id, which the agent needs for its later actions. */
function describeChanged(verb: string, task: ScheduledTask): string {
	return `${verb} ${JSON.stringify(task.name)} as ${task.id}: ${describeSchedule(task.schedule)}, manager ${task.manager}, next ${localTime(task.nextRunAt)}, ${task.enabled ? "enabled" : "paused"}${task.ownerOrigin ? ", owner authority" : ""}.`;
}

/** Why `name` cannot manage tasks here, or `undefined` when it can: a member without `role` is an executor. */
async function managerRefusal(name: string, api: ToolExecutionApi, context: Context): Promise<string | undefined> {
	const team = (await api.snapshot(TeamDoc, ROOT_CONVERSATION_ID, context))?.agents ?? {};
	const member = Object.hasOwn(team, name) ? team[name] : undefined;
	if (member === undefined || member.role !== "manager" || member.archived)
		return `${name} is not an active manager in this session's team.`;
	return undefined;
}

export function createScheduleExtension(
	query: (request: ScheduleRequest, context: Context) => Promise<ScheduleReply>,
	self: () => string,
) {
	return defineExtension<P2Tool>({
		name: "p2-schedule",
		sections: [
			section("scheduled-tasks", async (input, context) =>
				(await isTopLevel(input.read, input.conversationId, context))
					? "The schedule tool manages scheduled tasks: each fires its prompt into THIS session every day, on weekdays, on chosen weekdays or at an interval. When a task fires, the main agent is asked to delegate it to the named manager with the subagent tool, and the team's report comes back to the main conversation. In the WeChat bot's own session, the bot forwards the final answer to the owner's WeChat."
					: undefined,
			),
		],
		tools: [
			defineP2Tool({
				name: "schedule",
				description: [
					"Manage scheduled tasks: prompts that fire into this session on a schedule, to be delegated to the team.",
					"list: every task with its id, manager, schedule, next run and last status.",
					"create (name, prompt, manager, and a schedule: every, at or everyMinutes): add a task and return its id.",
					"update (id; optional name, prompt, manager, every/at/everyMinutes): change a task; a new schedule replaces the old one and moves its next run. keepOrigin: false drops the task's owner authority.",
					"remove (id): delete a task.",
					"enable (id) / disable (id): resume or pause a task.",
					'every is "day", "weekdays", "weekday:MON,THU" or "interval" and picks what the schedule takes: the first three take at (HH:MM, 09:00 by default), interval takes everyMinutes and no at; a field the kind does not take is refused.',
					"manager must be an active manager of this session's team. When a task fires, this session's main agent gives the prompt to that manager and reports its answer; in the WeChat bot's session the bot forwards that answer to the owner.",
				].join("\n"),
				parameters: obj(
					{
						action: union([
							literal("list"),
							literal("create"),
							literal("update"),
							literal("remove"),
							literal("enable"),
							literal("disable"),
						]),
						id: opt(str({ minLength: 1 })),
						name: opt(str({ minLength: 1 })),
						prompt: opt(str({ minLength: 1 })),
						manager: opt(str({ minLength: 1 })),
						every: opt(str({ minLength: 1 })),
						at: opt(str({ pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" })),
						everyMinutes: opt(int({ minimum: 1 })),
						/** `update`: false drops a task's owner authority, so its fires no longer act as the owner. */
						keepOrigin: opt(bool()),
					},
					{ open: true },
				),
				// `create` appends a task with a fresh id, so a rerun after a crash (the tool task resumes once its output
				// was committed) would schedule it twice; the other actions are idempotent, but one policy covers all.
				replay: "unsafe",
				// A task is standing owner authority: its fires ask the session to act, long after the creating turn ended,
				// so only a turn the owner started may create one (`originOf` gates every action of this one registration).
				origin: "owner",
				scope: "main",
				execute: async (args, api, context) => {
					const reply = (text: string, details: Record<string, unknown> = {}, isError = false) => ({
						output: [{ type: "text" as const, text }],
						details: { action: args.action, ...(args.id === undefined ? {} : { id: args.id }), ...details },
						isError,
					});
					const run = async (
						request: ScheduleRequest,
					): Promise<{ ok: true; result: ScheduleReply } | { ok: false; text: string }> => {
						const result: ScheduleReply = await query(request, context).catch((error: unknown) => {
							if (context.abortSignal?.aborted) throw error;
							return { error: error instanceof Error ? error.message : String(error) };
						});
						return result.error === undefined
							? { ok: true as const, result }
							: { ok: false as const, text: result.error };
					};
					if (args.action === "list") {
						const listed = await run({ action: "list" });
						if (!listed.ok) return reply(listed.text, {}, true);
						const tasks = listed.result.tasks ?? [];
						return reply(tasks.length ? tasks.map(describeTask).join("\n") : "No scheduled tasks.", {
							count: tasks.length,
						});
					}
					if (args.action === "remove") {
						if (args.id === undefined) return reply("remove needs a task id.", {}, true);
						const removed = await run({ action: "remove", id: args.id });
						return removed.ok
							? reply(`Removed task ${args.id}.`, { removed: true })
							: reply(removed.text, {}, true);
					}
					if (args.action === "enable" || args.action === "disable") {
						if (args.id === undefined) return reply(`${args.action} needs a task id.`, {}, true);
						const changed = await run({
							action: "update",
							change: { id: args.id, enabled: args.action === "enable" },
						});
						if (!changed.ok) return reply(changed.text, {}, true);
						const task = changed.result.task;
						if (task === undefined) return reply(`No scheduled task ${args.id}.`, {}, true);
						return reply(describeChanged(args.action === "enable" ? "Enabled" : "Paused", task), { task });
					}
					const creating = args.action === "create";
					if (creating && (args.name === undefined || args.prompt === undefined || args.manager === undefined))
						return reply("create needs name, prompt and manager.", {}, true);
					// A schedule needs `every`, the field that picks its kind; `update` without one keeps the stored schedule.
					// `at` or `everyMinutes` alone would have to guess the kind they belong to.
					const named = args.every !== undefined;
					if (creating && !named)
						return reply(
							'create needs a schedule: every is "day", "weekdays", "weekday:MON,THU" or "interval", with at or everyMinutes.',
							{},
							true,
						);
					if (!creating && !named && (args.at !== undefined || args.everyMinutes !== undefined))
						return reply(
							'at and everyMinutes need every: "day", "weekdays", "weekday:MON,THU" or "interval".',
							{},
							true,
						);
					const schedule = named ? parseEvery(args.every ?? "day", args.at, args.everyMinutes) : undefined;
					if (schedule !== undefined && !schedule.ok) return reply(schedule.error, {}, true);
					if (args.manager !== undefined) {
						const refusal = await managerRefusal(args.manager, api, context);
						if (refusal !== undefined) return reply(refusal, {}, true);
					}
					if (creating) {
						if (args.name === undefined || args.prompt === undefined || args.manager === undefined)
							return reply("create needs name, prompt and manager.", {}, true);
						if (schedule === undefined || !schedule.ok) return reply("create needs a schedule.", {}, true);
						// Recorded on the task, so every fire forwards it: the fired turn may act for the owner too.
						const origin = await originOf(api, context);
						const created = await run({
							action: "create",
							task: {
								name: args.name,
								prompt: args.prompt,
								manager: args.manager,
								schedule: schedule.value,
								session: self(),
								...(origin ? { ownerOrigin: true } : {}),
							},
						});
						if (!created.ok) return reply(created.text, {}, true);
						const task = created.result.task;
						if (task === undefined) return reply("The scheduler created no task.", {}, true);
						return reply(describeChanged("Created", task), { task });
					}
					if (args.id === undefined) return reply("update needs a task id.", {}, true);
					const change: ScheduledTaskChange = {
						id: args.id,
						...(args.name === undefined ? {} : { name: args.name }),
						...(args.prompt === undefined ? {} : { prompt: args.prompt }),
						...(args.manager === undefined ? {} : { manager: args.manager }),
						...(schedule?.ok === true ? { schedule: schedule.value } : {}),
						...(args.keepOrigin === false ? { keepOrigin: false } : {}),
					};
					const updated = await run({ action: "update", change });
					if (!updated.ok) return reply(updated.text, {}, true);
					const task = updated.result.task;
					if (task === undefined) return reply(`No scheduled task ${args.id}.`, {}, true);
					return reply(describeChanged("Updated", task), { task });
				},
			}),
		],
	});
}
