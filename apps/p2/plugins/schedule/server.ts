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
import { Server } from "@p2/app/v1/server";
import { PeerConversation, type ScheduledTask, Scheduler, ScheduleService } from "./contract.ts";
import { nextRunAt } from "./schedule.ts";
import { TaskStore } from "./store.ts";

const SCAN_INTERVAL_MS = 15_000;
/** How long a task may wait for its session's worker before the run is recorded as failed (a lost session never starts). */
const PEER_READY_TIMEOUT_MS = 10_000;

export default defineFacet((host) => {
	// The scheduler runs as its own host-lifetime local object (empty params): it starts with the host and keeps the
	// loop running whether or not any page is open. The service below only forwards to it.
	host.serve(Scheduler, (_params, self) => {
		const server = self.get(Server, {});
		const storeResource = self.open(
			() => TaskStore.open(server.info.value.dataDir),
			() => {},
		);
		let tasks: ScheduledTask[] = [];
		/** Task IDs being fired now: a task is not fired again while its own trigger is in flight. */
		const running = new Set<string>();
		let ready: Promise<void> | undefined;
		/** The task list as the `tasks` member shows it: set after every mutation. */
		const current = self.writable<ScheduledTask[]>([]);

		const publish = () => {
			current.set(tasks.map((task) => task));
		};

		const save = async () => {
			await storeResource.value.save(tasks);
		};

		/** Every task's next run moves to the future on load: a restart never backfills the runs it missed. */
		const recomputeFuture = () => {
			const now = Date.now();
			tasks = tasks.map((task) =>
				task.nextRunAt > now ? task : { ...task, nextRunAt: nextRunAt(task.schedule, now) },
			);
		};

		const load = () => {
			ready ??= (async () => {
				tasks = await storeResource.value.read();
				recomputeFuture();
				publish();
				await save();
			})();
			return ready;
		};

		/** The task's peer, held afresh with one retry when the worker went away under the reference. */
		const withPeer = async <T>(
			task: ScheduledTask,
			ctx: Ctx,
			action: (peer: Awaited<ReturnType<typeof holdPeer>>) => Promise<T>,
		): Promise<T> => {
			for (let tries = 0; ; tries++) {
				// A session that will never start (a deleted one) fails here after the deadline instead of waiting the
				// default minute; a live worker binds at once.
				const peer = await holdPeer(task.session, ctx, PEER_READY_TIMEOUT_MS);
				try {
					return await action(peer);
				} catch (error) {
					// The worker went away under the reference: one retry with a fresh one (sends dedupe by request ID).
					if (tries >= 1 || signalOf(ctx).aborted) throw error;
				}
			}
		};

		/** Sends one due task into its session's main conversation; errors are recorded, never thrown. */
		const fire = async (task: ScheduledTask, ctx: Ctx): Promise<void> => {
			const message = `[定时任务] ${task.name}\n\n${task.prompt}\n\n请把这件事交给团队里的经理「${task.manager}」：用你的 subagent 工具给 ${task.manager} 派活，等它的汇报回来后，用你的话总结成最终答复。`;
			let outcome: Pick<ScheduledTask, "lastRunAt" | "lastStatus" | "lastError">;
			try {
				await withPeer(task, ctx, (peer) =>
					peer.send(
						{
							source: task.session,
							title: "定时任务",
							// The slot this run is for: a retry of the same slot is deduplicated by the peer.
							requestId: `schedule:${task.id}:${task.nextRunAt}`,
							message,
							followUp: true,
						},
						ctx,
					),
				);
				outcome = { lastRunAt: Date.now(), lastStatus: "ok", lastError: undefined };
			} catch (error) {
				outcome = {
					lastStatus: "failed",
					lastError: error instanceof Error ? error.message : String(error),
				};
			}
			// The next run is counted from now, after the attempt: a slow failure still moves past its own slot. Saved per
			// task, so a crash keeps the runs already accounted for.
			replace({ ...task, ...outcome, nextRunAt: nextRunAt(task.schedule, Date.now()) });
			await save();
		};

		/** Replaces one task in the list and republishes; returns the stored task. */
		const replace = (next: ScheduledTask): ScheduledTask => {
			tasks = tasks.map((task) => (task.id === next.id ? next : task));
			publish();
			return next;
		};

		/** Fires every due task once; returns how many were triggered. */
		const scan = async (ctx: Ctx): Promise<number> => {
			await load();
			const now = Date.now();
			const due = tasks.filter((task) => task.enabled && task.nextRunAt <= now && !running.has(task.id));
			let triggered = 0;
			for (const task of due) {
				running.add(task.id);
				try {
					replace({ ...task, lastStatus: "running" });
					await save();
					triggered += 1;
					await fire(task, ctx);
				} finally {
					running.delete(task.id);
				}
			}
			return triggered;
		};

		/** One scan at a time: a slow trigger does not let the next interval overlap it. */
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
					// A new schedule moves the next run; other changes keep it.
					nextRunAt: change.schedule === undefined ? existing.nextRunAt : nextRunAt(change.schedule, Date.now()),
				};
				replace(next);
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

	// The service: a session worker manages the tasks; the settings page reads the list. Both forward to the scheduler,
	// the one object that owns them.
	host.serve(ScheduleService, (_params, principal, self) => {
		const scheduler = self.get(Scheduler, {});
		if (isWorker(principal)) {
			return {
				variant: "worker",
				members: {
					list: (ctx) => scheduler.list(ctx),
					create: (args, ctx) => scheduler.create(args, ctx),
					update: (args, ctx) => scheduler.update(args, ctx),
					remove: (args, ctx) => scheduler.remove(args, ctx),
				},
			};
		}
		if (!isOwner(principal)) throw forbidden("scheduled tasks are for the owner and session workers");
		return { variant: "owner", members: { tasks: scheduler.tasks } };
	});
});

/** The session's worker as the scheduler holds it: the server's own peer reference (the broker's, from this side). */
const holdPeer = (session: string, ctx: Ctx, readyTimeout: number) =>
	awaitWithContext(ctx.get(PeerConversation, { session }, { readyTimeout }), ctx);
