// The scheduler's server facet: the task list kept in `TaskStore`, the 15 s loop that fires due tasks, and the CRUD
// service a session worker (the agent's tool) and the settings page go through. A due task is sent into its session's
// main conversation as a peer message, the same ingress the WeChat bot uses; that conversation's agent hands the work
// to the named manager with its existing team tool.

import { randomUUID } from "node:crypto";
import {
	awaitWithContext,
	type Ctx,
	defineFacet,
	deriveTyped,
	forbidden,
	isOwner,
	isWorker,
	PluginError,
	signalOf,
	untilAborted,
} from "@p2/app/v1";
import { Server, serverOf } from "@p2/app/v1/server";
import { PeerConversation, type ScheduledTask, Scheduler, ScheduleService } from "./contract.ts";
import { nextRunAt } from "./schedule.ts";
import { TaskStore } from "./store.ts";

const SCAN_INTERVAL_MS = 15_000;
/**
 * How long one run waits for its session's worker: a cold start (a fork, every plugin, Durable's restore) is slow, so
 * the wait is generous; a timeout keeps the run's slot for a retry rather than losing it.
 */
const PEER_READY_TIMEOUT_MS = 60_000;
/** The same in a fixture (`P2_FAKE`), whose in-process workers start in well under a second: a lost session fails fast. */
const FAKE_PEER_READY_TIMEOUT_MS = 2_000;
/** How many times one run is attempted before its slot is given up and the next one scheduled. */
const RUN_ATTEMPTS = 2;

/** A run's outcome as the task list records it. */
type RunOutcome = Pick<ScheduledTask, "lastRunAt" | "lastStatus" | "lastError">;

/** The task as JSON: a field that is `undefined` is left out rather than published as a hole. */
const plain = (task: ScheduledTask): ScheduledTask =>
	Object.fromEntries(Object.entries(task).filter(([, value]) => value !== undefined)) as ScheduledTask;

export default defineFacet((host) => {
	// The scheduler runs as its own host-lifetime local object (empty params): it starts with the host and keeps the
	// loop running whether or not any page is open. The service below only forwards to it.
	host.serve(Scheduler, (_params, self) => {
		const server = self.get(Server, {});
		const natives = serverOf(self);
		/** Read at each run: a factory's references are not live while it declares (the info is, once the object is). */
		const peerReadyTimeout = () => (server.info.value.fake ? FAKE_PEER_READY_TIMEOUT_MS : PEER_READY_TIMEOUT_MS);
		const storeResource = self.open(
			() => TaskStore.open(server.info.value.dataDir),
			() => {},
		);
		let tasks: ScheduledTask[] = [];
		/** Task IDs being fired now: a task is not fired again while its own trigger is in flight. */
		const running = new Set<string>();
		/** Failed attempts per run slot (`id:nextRunAt`): a slot is retried once, then given up. */
		const attempts = new Map<string, number>();
		let ready: Promise<void> | undefined;
		/** The task list as the `tasks` member shows it: set after every mutation. */
		const current = self.writable<ScheduledTask[]>([]);

		const publish = () => {
			current.set(tasks.map(plain));
		};

		const save = async () => {
			await storeResource.value.save(tasks);
		};

		/**
		 * On load: every task's next run moves to the future (a restart never backfills the runs it missed), and a run a
		 * crash left `running` is recorded as interrupted instead of staying `running` for good.
		 */
		const normalize = () => {
			const now = Date.now();
			tasks = tasks.map((task) => {
				const withRun: ScheduledTask =
					task.lastStatus === "running"
						? { ...task, lastStatus: "failed", lastError: "interrupted by a restart" }
						: task;
				return withRun.nextRunAt > now ? withRun : { ...withRun, nextRunAt: nextRunAt(withRun.schedule, now) };
			});
		};

		const load = () => {
			ready ??= (async () => {
				tasks = await storeResource.value.read();
				normalize();
				publish();
				await save();
			})();
			return ready;
		};

		/** Replaces one entry wholesale (a change made by the settings page or the agent's tool). */
		const put = (next: ScheduledTask): void => {
			tasks = tasks.map((task) => (task.id === next.id ? next : task));
			publish();
		};

		/** Merges the run fields into the current entry for `id`: anything changed while a run was in flight stands. */
		const mergeRun = (id: string, run: Partial<ScheduledTask>): void => {
			const existing = tasks.find((task) => task.id === id);
			if (existing === undefined) return;
			put({ ...existing, ...run });
		};

		/**
		 * Sends one due task into its session's main conversation; errors are recorded, never thrown. The peer reference
		 * lives in a root scope of this fire's own, settled when the send settles: it is released after every run, so a
		 * long-lived loop leaves no holds on session workers (which would keep them from stopping when idle).
		 *
		 * An interval task whose target conversation is still busy is `"skipped"` instead: queueing one delegation prompt
		 * per slot is unbounded (a minute-long interval under a longer run accumulated dozens). The other kinds' slots are
		 * a day apart, so a busy conversation there is real work, not a storm, and they always fire.
		 */
		const fire = async (task: ScheduledTask, slot: number, ctx: Ctx): Promise<void> => {
			const message = `[定时任务] ${task.name}\n\n${task.prompt}\n\n请把这件事交给团队里的经理「${task.manager}」：用你的 subagent 工具给 ${task.manager} 派活，等它的汇报回来后，用你的话总结成最终答复。`;
			/** Whether the task runs on an interval now: a schedule changed while the fire was starting counts. */
			const intervalNow = () =>
				(tasks.find((each) => each.id === task.id)?.schedule.kind ?? task.schedule.kind) === "interval";
			const send = async (gateBusy: boolean): Promise<"sent" | "skipped"> => {
				// Each attempt gets a fresh root: a reference held by a failed attempt is released with it.
				return natives().root(async (peerCtx) => {
					const peer = await awaitWithContext(
						peerCtx.get(PeerConversation, { session: task.session }, { readyTimeout: peerReadyTimeout() }),
						peerCtx,
					);
					// The busy read holds the same reference the send does: one hold either way. Only the first attempt
					// gates: a retry after a lost acknowledgement would see the run the lost send itself started.
					if (gateBusy && intervalNow() && (await peer.answer({}, peerCtx)).busy) return "skipped";
					await peer.send(
						{
							source: task.session,
							title: "定时任务",
							// The slot this run is for: a retry of the same slot is deduplicated by the peer.
							requestId: `schedule:${task.id}:${slot}`,
							message,
							followUp: true,
							// A task the owner's turn created is standing owner authority: its fires act as the owner.
							...(task.ownerOrigin ? { origin: "owner" as const } : {}),
						},
						peerCtx,
					);
					return "sent";
				}, ctx);
			};
			const key = `${task.id}:${slot}`;
			// The next run follows the entry as it is now: a schedule changed while the run was in flight is the one its
			// next run is counted from.
			const next = () => nextRunAt(tasks.find((each) => each.id === task.id)?.schedule ?? task.schedule, Date.now());
			let outcome: RunOutcome;
			// One retry with a fresh reference when the worker went away under it (sends dedupe by request ID); on a
			// failure the run's slot is kept for the next scan, so a slow start is not a lost run.
			for (let tries = 0; ; tries++) {
				try {
					if ((await send(tries === 0)) === "skipped") {
						// The slot is accounted for without a send: the next run is counted from now, so no backlog builds.
						attempts.delete(key);
						mergeRun(task.id, {
							lastRunAt: Date.now(),
							lastStatus: "skipped",
							lastError: undefined,
							nextRunAt: next(),
						});
						await save();
						return;
					}
					outcome = { lastRunAt: Date.now(), lastStatus: "ok", lastError: undefined };
					break;
				} catch (error) {
					if (tries >= 1 || signalOf(ctx).aborted) {
						outcome = {
							lastStatus: "failed",
							lastError: error instanceof Error ? error.message : String(error),
						};
						break;
					}
				}
			}
			if (outcome.lastStatus !== "ok" && (attempts.get(key) ?? 0) + 1 < RUN_ATTEMPTS) {
				// Due again on the next scan (the slot is unchanged), one attempt left.
				attempts.set(key, (attempts.get(key) ?? 0) + 1);
				mergeRun(task.id, outcome);
			} else {
				// Done, or given up: the next run is counted from now, so a slow run still moves past its own slot.
				attempts.delete(key);
				mergeRun(task.id, { ...outcome, nextRunAt: next() });
			}
			// Saved per task, so a crash keeps the runs already accounted for.
			await save();
		};

		/** Fires every due task once, all side by side: one slow or failing run delays no other. */
		const scan = async (ctx: Ctx): Promise<number> => {
			await load();
			const now = Date.now();
			const due = tasks.filter((task) => task.enabled && task.nextRunAt <= now && !running.has(task.id));
			const fired = due.map(async (task) => {
				running.add(task.id);
				try {
					mergeRun(task.id, { lastStatus: "running" });
					await save();
					await fire(task, task.nextRunAt, ctx);
				} catch {
					// A run that fails outside its own try (a store write) is recorded as failed, and the others go on.
					mergeRun(task.id, { lastStatus: "failed", lastError: "the run could not be recorded" });
				} finally {
					running.delete(task.id);
				}
			});
			await Promise.allSettled(fired);
			return fired.length;
		};

		/** One scan at a time: a slow run does not let the next interval overlap it. */
		let scanning = false;
		const scanOnce = async (ctx: Ctx): Promise<number> => {
			if (scanning) return 0;
			scanning = true;
			try {
				return await scan(ctx);
			} finally {
				scanning = false;
			}
		};

		// The object's own live scope: the loop runs here because a method call's ctx settles when the method returns,
		// and it lasts as long as the object (the host, for a local type with empty params).
		self.onLive(async (ctx) => {
			await load();
			const timer = setInterval(() => {
				void scanOnce(ctx).catch(() => {});
			}, SCAN_INTERVAL_MS);
			try {
				await untilAborted(ctx);
			} finally {
				clearInterval(timer);
			}
		});

		return {
			tasks: deriveTyped(self, [current], ([value]) => value),
			tick: async (ctx) => ({ triggered: await scanOnce(ctx) }),
			list: async () => {
				await load();
				return tasks;
			},
			create: async (input) => {
				await load();
				const now = Date.now();
				const task: ScheduledTask = {
					id: randomUUID(),
					name: input.name,
					prompt: input.prompt,
					session: input.session,
					manager: input.manager,
					schedule: input.schedule,
					enabled: input.enabled ?? true,
					createdAt: now,
					nextRunAt: input.nextRunAt ?? nextRunAt(input.schedule, now),
					...(input.ownerOrigin ? { ownerOrigin: true } : {}),
				};
				tasks = [...tasks, task];
				publish();
				await save();
				return task;
			},
			update: async (change) => {
				await load();
				const existing = tasks.find((task) => task.id === change.id);
				if (existing === undefined) throw new PluginError("not_found", `No scheduled task "${change.id}"`);
				const next: ScheduledTask = {
					id: existing.id,
					name: change.name ?? existing.name,
					prompt: change.prompt ?? existing.prompt,
					session: existing.session,
					manager: change.manager ?? existing.manager,
					schedule: change.schedule ?? existing.schedule,
					enabled: change.enabled ?? existing.enabled,
					createdAt: existing.createdAt,
					lastRunAt: existing.lastRunAt,
					lastStatus: existing.lastStatus,
					lastError: existing.lastError,
					// The creator's authority survives an update unless the owner's turn drops it (`keepOrigin: false`).
					...(existing.ownerOrigin && change.keepOrigin !== false ? { ownerOrigin: true } : {}),
					// A new schedule moves the next run; so does re-enabling a paused task, whose stored slot may lie in the
					// past (a missed slot is never backfilled). Other changes keep it.
					nextRunAt:
						change.schedule === undefined && !(change.enabled === true && existing.enabled === false)
							? existing.nextRunAt
							: nextRunAt(change.schedule ?? existing.schedule, Date.now()),
				};
				put(next);
				await save();
				return next;
			},
			remove: async ({ id }) => {
				await load();
				if (!tasks.some((task) => task.id === id)) throw new PluginError("not_found", `No scheduled task "${id}"`);
				tasks = tasks.filter((task) => task.id !== id);
				publish();
				await save();
				return null;
			},
		};
	});

	// The service: a session worker manages its own tasks; the settings page reads all of them. Both forward to the
	// scheduler, the one object that owns them. A worker sees and changes only the tasks of its session: one session's
	// agent must not list or delete another's.

	const ownTask = (tasks: readonly ScheduledTask[], id: string, session: string): ScheduledTask | undefined =>
		tasks.find((task) => task.id === id && task.session === session);

	const foreign = (id: string) => new PluginError("not_found", `No scheduled task "${id}"`);

	host.serve(ScheduleService, (_params, principal, self) => {
		const scheduler = self.get(Scheduler, {});
		if (isWorker(principal)) {
			const session = principal.session;
			return {
				variant: "worker",
				members: {
					list: async (ctx) => (await scheduler.list(ctx)).filter((task) => task.session === session),
					create: async (args, ctx) => {
						if (args.session !== session) throw forbidden("a task belongs to the session that creates it");
						return scheduler.create(args, ctx);
					},
					update: async (args, ctx) => {
						if (ownTask(await scheduler.list(ctx), args.id, session) === undefined) throw foreign(args.id);
						return scheduler.update(args, ctx);
					},
					remove: async (args, ctx) => {
						if (ownTask(await scheduler.list(ctx), args.id, session) === undefined) throw foreign(args.id);
						return scheduler.remove(args, ctx);
					},
				},
			};
		}
		if (!isOwner(principal)) throw forbidden("scheduled tasks are for the owner and session workers");
		return { variant: "owner", members: { tasks: scheduler.tasks } };
	});
});
