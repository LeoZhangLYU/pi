// Scheduled tasks as the server, the session worker and the settings page see them: what repeats, the task a repeats
// belong to, the remote that manages them from a session worker, and the remote the server uses to trigger one.

import { arr, bool, int, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { literal, method, param, remote, serverHost, sessionHost } from "@p2/app/v1";

/** Local wall-clock time, `HH:MM` (the scheduler runs in the server's time zone). */
const ClockSchema = str({ pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" });

/**
 * How often a task runs: every day, on weekdays, on chosen weekdays (`0` is Sunday), or every `everyMinutes` on a
 * fixed grid from the epoch.
 */
export const ScheduleSchema = union([
	obj({ kind: literal("daily"), at: ClockSchema }),
	obj({ kind: literal("weekdays"), at: ClockSchema }),
	obj({ kind: literal("weekly"), days: arr(int({ minimum: 0, maximum: 6 }), { minItems: 1 }), at: ClockSchema }),
	obj({ kind: literal("interval"), everyMinutes: int({ minimum: 1 }) }),
]);
export type Schedule = Static<typeof ScheduleSchema>;

/**
 * One task: a prompt handed to a session's manager member when it fires. `nextRunAt` is persisted so the settings page
 * can show it without recomputing; `lastStatus` is the previous run's outcome.
 */
export const ScheduledTaskSchema = obj({
	id: str({ minLength: 1 }),
	name: str({ minLength: 1 }),
	prompt: str({ minLength: 1 }),
	session: str({ minLength: 1 }),
	manager: str({ minLength: 1 }),
	schedule: ScheduleSchema,
	enabled: bool(),
	createdAt: num(),
	lastRunAt: opt(num()),
	lastStatus: opt(oneOf(["ok", "failed", "running"])),
	lastError: opt(str()),
	nextRunAt: num(),
});
export type ScheduledTask = Static<typeof ScheduledTaskSchema>;

/** The tasks the settings panel lists (read-only): `ScheduleService`'s `owner` state. */
export const ScheduledTasks = arr(ScheduledTaskSchema);

/** What a session worker adds: the task minus what the server derives (its id, timestamps, state). */
const NewScheduledTaskSchema = obj({
	name: str({ minLength: 1 }),
	prompt: str({ minLength: 1 }),
	session: str({ minLength: 1 }),
	manager: str({ minLength: 1 }),
	schedule: ScheduleSchema,
	enabled: opt(bool()),
});

/** A partial change to one task; `schedule` replaces the whole schedule. */
const ScheduledTaskChangeSchema = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1 })),
	prompt: opt(str({ minLength: 1 })),
	manager: opt(str({ minLength: 1 })),
	schedule: opt(ScheduleSchema),
	enabled: opt(bool()),
});

const TaskIdSchema = obj({ id: str({ minLength: 1 }) });

/**
 * The task list, managed from a session worker (the agent's tool). The `owner` variant is the settings page's
 * read-only view: it changes only when the scheduler runs.
 */
export const ScheduleService = remote("p2.schedule-service", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		worker: {
			methods: {
				list: method(undefined, ScheduledTasks),
				create: method(NewScheduledTaskSchema, ScheduledTaskSchema),
				update: method(ScheduledTaskChangeSchema, ScheduledTaskSchema),
				remove: method(TaskIdSchema),
			},
		},
		owner: { state: { tasks: ScheduledTasks } },
	},
});

/**
 * Firing one task, asked of the session worker that owns it: the worker hands the prompt to the manager through
 * Durable, so the existing manager → settle → main conversation chain reports the result. `ok: false` carries why.
 */
export const ScheduleRun = remote("p2.schedule-run", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		server: {
			methods: {
				run: method(obj({ taskId: str({ minLength: 1 }) }), obj({ ok: bool(), error: opt(str()) })),
			},
		},
	},
});
