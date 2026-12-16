// Scheduled tasks as the server, the session worker and the settings page see them: what repeats, the task a repeats
// belong to, the remote that manages them from a session worker, and the remote the server uses to trigger one.

import { arr, bool, int, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { evolve, literal, local, method, param, propertiesOf, remote, serverHost, sessionHost } from "@p2/app/v1";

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
 * can show it without recomputing; `lastStatus` is the previous run's outcome (`skipped`: a slot passed over because
 * the conversation was still busy). `ownerOrigin` records that the owner's turn created the task, so its fires carry
 * the owner's authority; absent in files saved before it existed.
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
	lastStatus: opt(oneOf(["ok", "failed", "running", "skipped"])),
	lastError: opt(str()),
	nextRunAt: num(),
	ownerOrigin: opt(bool()),
});
export type ScheduledTask = Static<typeof ScheduledTaskSchema>;

/** The tasks the settings panel lists (read-only): `ScheduleService`'s `owner` state. */
export const ScheduledTasks = arr(ScheduledTaskSchema);

/** What a session worker adds: the task minus what the server derives (its id, timestamps, state). */
export const NewScheduledTaskSchema = obj({
	name: str({ minLength: 1 }),
	prompt: str({ minLength: 1 }),
	session: str({ minLength: 1 }),
	manager: str({ minLength: 1 }),
	schedule: ScheduleSchema,
	enabled: opt(bool()),
	/** Overrides the computed first run: tests use it to make a task due at once; a page need not send it. */
	nextRunAt: opt(num()),
	/** Set by a tool whose turn the owner started: a task is standing owner authority, so its fires act as the owner. */
	ownerOrigin: opt(bool()),
});

/** A partial change to one task; `schedule` replaces the whole schedule. */
export const ScheduledTaskChangeSchema = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1 })),
	prompt: opt(str({ minLength: 1 })),
	manager: opt(str({ minLength: 1 })),
	schedule: opt(ScheduleSchema),
	enabled: opt(bool()),
	/** `false` drops a task's owner authority, so its fires no longer act as the owner; absent keeps it. */
	keepOrigin: opt(bool()),
});

export const TaskIdSchema = obj({ id: str({ minLength: 1 }) });

/**
 * The task list, managed from a session worker (the agent's tool). The `owner` variant is the settings page's
 * read-only view: it changes only when the scheduler runs.
 */
export const ScheduleService = remote("p2.schedule-service", {
	/** 2: `create` takes `ownerOrigin`, and every task carries it. 3: `update` takes `keepOrigin`. Workers reload
	 * with the server, and an open page reloads itself when the bundle changes: no `accepts`. */
	version: 3,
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
 * The scheduler itself (server, host-internal): empty params, so Chord keeps it for the host's lifetime. It loads the
 * saved tasks, rescans every 15 s and fires the due ones; the methods are the same CRUD `ScheduleService` forwards, so
 * tests (and the settings page's service) drive one object.
 */
export const Scheduler = local("p2.scheduler", {
	/** 2: tasks carry `ownerOrigin` and `lastStatus` may be `skipped`. 3: `update` drops it on `keepOrigin: false`.
	 * Host-internal, so no `accepts`. */
	version: 3,
	params: {},
	members: {
		tasks: ScheduledTasks,
		/** Fires every due task now (the interval calls it; tests drive it directly). */
		tick: method(undefined, obj({ triggered: num() })),
		list: method(undefined, ScheduledTasks),
		create: method(NewScheduledTaskSchema, ScheduledTaskSchema),
		update: method(ScheduledTaskChangeSchema, ScheduledTaskSchema),
		remove: method(TaskIdSchema),
	},
});

/**
 * Server-to-worker ingress, declared here because plugins may not import one another's files: the same
 * `p2.peer-conversation` v4 the conversations plugin serves, with the members the scheduler uses. `send` admits one
 * input to the session's main conversation; `answer` carries the run failure while the newest run failed without an
 * answer (except for a Stop or a reset).
 */
const PeerFailureSchema = obj({ reason: str(), text: str(), taskId: num() });
const PeerAnswerSchemaV3 = obj({
	text: opt(str()),
	busy: bool(),
	truncated: bool(),
	limited: bool(),
	entryId: opt(num()),
});
const PeerConversationV3 = remote("p2.peer-conversation", {
	/** 2: `stop`. 3: `answer` takes a cursor (`after`) and carries the entry id of the answer it returns. */
	version: 3,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		broker: {
			methods: {
				send: method(
					obj({
						source: str(),
						title: str(),
						requestId: str(),
						message: str(),
						followUp: opt(bool()),
						origin: opt(literal("owner")),
					}),
					obj({ submissionId: num() }),
				),
				/**
				 * The latest completed answer; with `after`, the oldest one newer than that entry id, so a watcher drains
				 * completed answers in order.
				 *
				 * `entryId` is the answer's entry id; with `limited` and no answer, the last entry scanned, so a caller may
				 * advance its cursor past an answerless stretch.
				 */
				answer: method(obj({ after: opt(num()) }), PeerAnswerSchemaV3),
				stop: method(undefined, obj({ stopped: bool() })),
			},
		},
	},
});
export const PeerConversation = evolve(PeerConversationV3, (e) =>
	e.result("answer", obj({ ...propertiesOf(PeerAnswerSchemaV3), failure: opt(PeerFailureSchema) })),
);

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
