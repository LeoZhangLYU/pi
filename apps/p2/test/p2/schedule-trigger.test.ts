import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Held, type Host, PEER_MESSAGE_ENTRY, type RefIn, whenLive } from "@p2/app/v1";
import { Hosts } from "@p2/app/v1/server";
import { Chat } from "../../plugins/chat/contract.ts";
import { type ScheduledTask, Scheduler, ScheduleService } from "../../plugins/schedule/contract.ts";
import { type Session, Sessions } from "../../plugins/sessions/contract.ts";
import { startServer } from "../../src/hosts/server.ts";
import { type Fixture, holdIn, localOwner, startFixture, until } from "./helpers.ts";

/** The peer messages a conversation received (the ingress a fired task comes in by). */
const peers = (view: ConversationView | null | undefined) =>
	(view?.entries ?? []).filter((entry) => entry.kind === PEER_MESSAGE_ENTRY);

/** A session ID no server knows: its worker never starts, so a task aimed at it fails. */
const LOST_SESSION = "00000000-0000-4000-8000-000000000000";

describe("schedule trigger (fake provider)", () => {
	let fixture: Fixture;
	/** The server's own host: the scheduler is a local object, live for as long as the process. */
	let server: Host;
	/** A browser-like client of the local owner: the sessions and their conversations are held from here. */
	let app: Host;
	let scheduler: Held<typeof Scheduler>;
	let sessions: RefIn<typeof Sessions, "owner">;
	let session: Session;
	let chat: RefIn<typeof Chat, "participant">;

	/** A one-minute interval task, made due at once: nothing in a test waits for the clock. */
	const create = async (input: { name: string; prompt: string; session: string }) =>
		scheduler.create(
			{
				...input,
				manager: "hr",
				schedule: { kind: "interval", everyMinutes: 1 },
				nextRunAt: Date.now() - 1,
			},
			BACKGROUND_CONTEXT,
		);

	const entry = async (id: string): Promise<ScheduledTask | undefined> =>
		(await scheduler.list(BACKGROUND_CONTEXT)).find((each) => each.id === id);

	before(async () => {
		fixture = await startFixture();
		server = fixture.server.host;
		app = fixture.browser();
		scheduler = server.hold(Scheduler, {}, BACKGROUND_CONTEXT);
		await whenLive(scheduler);
		sessions = await holdIn(app, Sessions, {}, "owner");
		session = await sessions.create(
			{
				cwd: fixture.workspace,
				title: "Scheduled",
				model: { provider: "faux", modelId: "faux-1" },
				thinkingLevel: "off",
			},
			BACKGROUND_CONTEXT,
		);
		chat = await holdIn(app, Chat, { session: session.id, conversation: 1 }, "participant");
	});
	after(async () => {
		await fixture?.close();
	});

	it("fires a due task into its session's main conversation, then advances its next run", async () => {
		const task = await create({ name: "daily report", prompt: "say hi", session: session.id });
		assert.equal(task.enabled, true);
		assert.ok(task.nextRunAt <= Date.now());

		const { triggered } = await scheduler.tick(BACKGROUND_CONTEXT);
		assert.ok(triggered >= 1, `triggered was ${triggered}`);
		const view = await until(chat.view, (value) => peers(value).length === 1);
		const peer = JSON.stringify(peers(view)[0]);
		assert.ok(peer.includes("[定时任务] daily report"), peer);
		assert.ok(peer.includes("say hi"), peer);
		assert.ok(peer.includes("「hr」"), peer);

		// The run is accounted for and the next one is in the future: an immediate second scan fires nothing.
		const fired = await entry(task.id);
		assert.equal(fired?.lastStatus, "ok");
		assert.ok((fired?.lastRunAt ?? 0) > 0);
		assert.ok((fired?.nextRunAt ?? 0) > Date.now());
		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 0);
	});

	it("re-enabling a paused task does not fire a missed slot", async (t) => {
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		const worker = fixture.as({ kind: "worker", session: session.id, generation: 1 });
		const service = await holdIn(worker, ScheduleService, {}, "worker");
		const locked = await service.create(
			{
				name: "paused across its slot",
				prompt: "say hi",
				session: session.id,
				manager: "hr",
				schedule: { kind: "interval", everyMinutes: 1 },
				enabled: false,
				nextRunAt: Date.now() - 60_000,
			},
			BACKGROUND_CONTEXT,
		);

		// The clock is moved rather than waited out (the interval's grid is a minute): one second past a boundary keeps
		// the recomputed slot far enough that the enabling call itself cannot reach it.
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		t.mock.timers.setTime(Date.now() - (Date.now() % 60_000) + 1_000);
		try {
			const resumed = await service.update({ id: locked.id, enabled: true }, BACKGROUND_CONTEXT);
			// Enabling recomputes the slot: a run missed while paused is not backfilled.
			assert.ok(resumed.nextRunAt > Date.now(), `${resumed.nextRunAt} was not moved forward`);
			assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 0);

			// At/after the new slot it fires — once the conversation is idle, or the fire would be a busy-slot skip.
			await until(chat.view, (value) => !(value?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
			t.mock.timers.setTime(resumed.nextRunAt + 1);
			assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 1);
			assert.equal((await entry(locked.id))?.lastStatus, "ok");
		} finally {
			t.mock.timers.reset();
		}
	});

	it("skips an interval slot while the previous run's work is still pending, then fires the next", async (t) => {
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		// A real run in the conversation: the fake model calls the slow tool, so the run is busy for its duration.
		await chat.send({ text: "slow-tool", requestId: "busy-slot" }, BACKGROUND_CONTEXT);
		await until(chat.view, (view) => JSON.stringify(view?.docs["pi.live"]).includes("tool-running"));
		const before = await until(chat.view, (view) => Boolean(view));
		const peersBefore = peers(before).length;
		const task = await create({ name: "busy interval", prompt: "say hi", session: session.id });

		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 1);
		// The slot is accounted for without a send; the next run moves on, so no backlog builds.
		const skipped = await entry(task.id);
		assert.equal(skipped?.lastStatus, "skipped");
		assert.equal(skipped?.lastError, undefined);
		assert.ok((skipped?.lastRunAt ?? 0) > 0);
		assert.ok((skipped?.nextRunAt ?? 0) > Date.now());
		const stillBusy = await until(chat.view, (view) => Boolean(view) && peers(view).length === peersBefore);
		assert.equal(peers(stillBusy).length, peersBefore, "no message was sent");

		// Once the run ended, the task's next slot is no longer skipped: it fires.
		await until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		try {
			t.mock.timers.setTime((skipped?.nextRunAt ?? 0) + 1);
			assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 1);
			const fired = await entry(task.id);
			assert.equal(fired?.lastStatus, "ok");
			await until(chat.view, (view) => peers(view).length === peersBefore + 1);
		} finally {
			t.mock.timers.reset();
		}
	});

	it("a daily task is not skipped while the conversation is busy", async () => {
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		await chat.send({ text: "slow-tool", requestId: "busy-daily" }, BACKGROUND_CONTEXT);
		await until(chat.view, (view) => JSON.stringify(view?.docs["pi.live"]).includes("tool-running"));
		const before = await until(chat.view, (view) => Boolean(view));
		const peersBefore = peers(before).length;
		// A day between slots: a busy conversation there is real work, not a queue of duplicate prompts.
		const task = await scheduler.create(
			{
				name: "busy daily",
				prompt: "say hi",
				session: session.id,
				manager: "hr",
				schedule: { kind: "daily", at: "08:00" },
				nextRunAt: Date.now() - 1,
			},
			BACKGROUND_CONTEXT,
		);
		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 1);
		assert.equal((await entry(task.id))?.lastStatus, "ok");
		await until(chat.view, (view) => peers(view).length === peersBefore + 1);
		await until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
	});

	it("a fire carries the owner origin the task was created with", async () => {
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		const worker = fixture.as({ kind: "worker", session: session.id, generation: 1 });
		const service = await holdIn(worker, ScheduleService, {}, "worker");
		const created = (name: string, ownerOrigin: boolean) =>
			service.create(
				{
					name,
					prompt: "say hi",
					session: session.id,
					manager: "hr",
					schedule: { kind: "daily", at: "08:00" },
					nextRunAt: Date.now() - 1,
					...(ownerOrigin ? { ownerOrigin } : {}),
				},
				BACKGROUND_CONTEXT,
			);
		const owned = await created("owner task", true);
		const plain = await created("plain task", false);
		assert.equal(owned.ownerOrigin, true);
		assert.equal(plain.ownerOrigin, undefined);

		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 2);
		const view = await until(
			chat.view,
			(value) =>
				peers(value).some((entry) => JSON.stringify(entry).includes("owner task")) && peers(value).length >= 2,
		);
		const peerOf = (name: string) => peers(view).find((entry) => JSON.stringify(entry).includes(name));
		assert.equal((peerOf("owner task")?.data as { origin?: string } | undefined)?.origin, "owner");
		assert.equal(
			(peerOf("plain task")?.data as { origin?: string } | undefined)?.origin,
			undefined,
			"a task created without the owner's turn sends no origin",
		);
		await until(chat.view, (value) => !(value?.docs["pi.live"] as { run?: unknown } | undefined)?.run, 30_000);
	});

	it("releases its peer reference, so a session worker still stops when idle", async () => {
		// A fixture whose workers stop after 0.5 s idle: a reference the scheduler kept would keep this one running.
		const idle = await startFixture({ idleMs: 500 });
		try {
			const idleServer = idle.server.host;
			const idleApp = idle.browser();
			const idleSessions = await holdIn(idleApp, Sessions, {}, "owner");
			const other = await idleSessions.create(
				{
					cwd: idle.workspace,
					title: "Idle",
					model: { provider: "faux", modelId: "faux-1" },
					thinkingLevel: "off",
				},
				BACKGROUND_CONTEXT,
			);
			const workers = idleServer.hold(Hosts, {}, BACKGROUND_CONTEXT);
			await whenLive(workers);
			const idleScheduler = idleServer.hold(Scheduler, {}, BACKGROUND_CONTEXT);
			await whenLive(idleScheduler);
			const task = await idleScheduler.create(
				{
					name: "once",
					prompt: "say hi",
					session: other.id,
					manager: "hr",
					schedule: { kind: "interval", everyMinutes: 1 },
					nextRunAt: Date.now() - 1,
				},
				BACKGROUND_CONTEXT,
			);
			await idleScheduler.tick(BACKGROUND_CONTEXT);
			assert.equal(
				(await idleScheduler.list(BACKGROUND_CONTEXT)).find((each) => each.id === task.id)?.lastStatus,
				"ok",
			);
			// The worker starts for the run and then idles out: a reference the scheduler kept would hold it up for good.
			await until(workers.workers, (value) => value?.[other.id]?.running === true, 10_000);
			await until(workers.workers, (value) => value?.[other.id]?.running === false, 20_000);
		} finally {
			await idle.close();
		}
	});

	it("records a task's failure without stopping the others, and retries the slot once", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		// Earlier tests' tasks would fire again on the next minute (an interval's grid): off, so the counts are exact.
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		// The broken task is first in the list: the healthy one after it fires all the same.
		const broken = await create({ name: "lost session", prompt: "nobody is listening", session: LOST_SESSION });
		const healthy = await create({ name: "after the failure", prompt: "say hi", session: session.id });
		const first = await scheduler.tick(BACKGROUND_CONTEXT);
		assert.equal(first.triggered, 2);
		const failed = await entry(broken.id);
		assert.equal(failed?.lastStatus, "failed");
		assert.ok((failed?.lastError ?? "").length > 0);
		// The failed slot is kept for one retry: its next run has not moved yet.
		assert.ok((failed?.nextRunAt ?? 0) <= Date.now());
		const fired = await entry(healthy.id);
		assert.equal(fired?.lastStatus, "ok");
		assert.ok(fired.nextRunAt > Date.now());
		// 失败任务的重试可能跨过下一分钟；已停用的正常任务不应再被触发。
		await scheduler.update({ id: healthy.id, enabled: false }, BACKGROUND_CONTEXT);
		t.mock.timers.setTime(fired.nextRunAt + 1);

		// The retry fails too; then the slot is given up and the next run is scheduled.
		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 1);
		const given = await entry(broken.id);
		assert.equal(given?.lastStatus, "failed");
		assert.ok((given?.nextRunAt ?? 0) > Date.now());
		const unchanged = await entry(healthy.id);
		assert.equal(unchanged?.lastRunAt, fired.lastRunAt);
		assert.equal(unchanged?.nextRunAt, fired.nextRunAt);
	});

	it("keeps a change made while a run is in flight", async () => {
		for (const each of await scheduler.list(BACKGROUND_CONTEXT))
			await scheduler.update({ id: each.id, enabled: false }, BACKGROUND_CONTEXT);
		// A run that waits out its peer timeout leaves a window to change the task under it.
		const task = await create({ name: "edited while running", prompt: "the old prompt", session: LOST_SESSION });
		const scanning = scheduler.tick(BACKGROUND_CONTEXT);
		// Wait for the run to be recorded as started, then change the task under it.
		let status: string | undefined;
		for (let waited = 0; status !== "running" && waited < 4_000; waited += 50) {
			status = (await entry(task.id))?.lastStatus;
			if (status !== "running") await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(status, "running");
		await scheduler.update({ id: task.id, prompt: "the new prompt", enabled: false }, BACKGROUND_CONTEXT);
		await scanning;
		// The run's fields land on the edited entry; the edit itself is not rolled back.
		const after = await entry(task.id);
		assert.equal(after?.prompt, "the new prompt");
		assert.equal(after?.enabled, false);
		assert.equal(after?.lastStatus, "failed");
	});

	it("publishes task mutations to the settings page", async () => {
		const page = await holdIn(app, ScheduleService, {}, "owner");
		await until(page.tasks, (value) => Boolean(value?.some((each) => each.session === session.id)));
		const task = await create({ name: "published", prompt: "say hi", session: session.id });
		const listed = await until(page.tasks, (value) => Boolean(value?.some((each) => each.id === task.id)));
		assert.ok(listed.some((each) => each.name === "published"));
		await scheduler.remove({ id: task.id }, BACKGROUND_CONTEXT);
		await until(page.tasks, (value) => !value?.some((each) => each.id === task.id));
	});

	it("manages tasks from a session worker through ScheduleService", async () => {
		const worker = fixture.as({ kind: "worker", session: session.id, generation: 1 });
		const service = await holdIn(worker, ScheduleService, {}, "worker");
		const created = await service.create(
			{
				name: "from the agent",
				prompt: "say hi",
				session: session.id,
				manager: "hr",
				schedule: { kind: "daily", at: "08:00" },
			},
			BACKGROUND_CONTEXT,
		);
		assert.equal(created.enabled, true);
		assert.ok((await service.list(BACKGROUND_CONTEXT)).some((each) => each.id === created.id));
		const updated = await service.update({ id: created.id, prompt: "say hello", enabled: false }, BACKGROUND_CONTEXT);
		assert.equal(updated.prompt, "say hello");
		assert.equal(updated.enabled, false);
		await service.remove({ id: created.id }, BACKGROUND_CONTEXT);
		assert.ok(!(await service.list(BACKGROUND_CONTEXT)).some((each) => each.id === created.id));
	});
});

describe("scheduler load (fake provider)", () => {
	it("moves missed runs to the future and clears a run a restart interrupted", async () => {
		const directory = await mkdtemp(join(tmpdir(), "p2-schedule-load-"));
		const session = "11111111-1111-4111-8111-111111111111";
		const task = (over: Record<string, unknown>) => ({
			id: `${Math.random()}`,
			name: "seeded",
			prompt: "say hi",
			session,
			manager: "hr",
			schedule: { kind: "interval", everyMinutes: 1 },
			enabled: true,
			createdAt: Date.now() - 3_600_000,
			lastStatus: "running",
			nextRunAt: Date.now() - 3_600_000,
			...over,
		});
		await writeFile(
			join(directory, "scheduled-tasks.json"),
			JSON.stringify([task({ id: "interrupted" }), task({ id: "missed", lastStatus: "ok" })]),
		);
		const server = await startServer({ dataDir: directory, port: 0, fake: true, web: false });
		const owner = await localOwner(server);
		try {
			const scheduler = server.host.hold(Scheduler, {}, BACKGROUND_CONTEXT);
			await whenLive(scheduler);
			void owner;
			const tasks = await scheduler.list(BACKGROUND_CONTEXT);
			const interrupted = tasks.find((each) => each.id === "interrupted");
			// The crash's `running` does not survive the restart; the slot is not backfilled.
			assert.equal(interrupted?.lastStatus, "failed");
			assert.equal(interrupted?.lastError, "interrupted by a restart");
			for (const each of tasks) assert.ok(each.nextRunAt > Date.now(), `${each.id} was backfilled`);
		} finally {
			await server.close();
			await rm(directory, { recursive: true, force: true });
		}
	});
});
