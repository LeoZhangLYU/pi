import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Held, type Host, PEER_MESSAGE_ENTRY, type RefIn, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { type ScheduledTask, Scheduler, ScheduleService } from "../../plugins/schedule/contract.ts";
import { type Session, Sessions } from "../../plugins/sessions/contract.ts";
import { type Fixture, holdIn, startFixture, until } from "./helpers.ts";

/** The peer messages a conversation received (the ingress a fired task comes in by). */
const peers = (view: ConversationView | null | undefined) =>
	(view?.entries ?? []).filter((entry) => entry.kind === PEER_MESSAGE_ENTRY);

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
		const fired = (await scheduler.list(BACKGROUND_CONTEXT)).find((each) => each.id === task.id);
		assert.equal(fired?.lastStatus, "ok");
		assert.ok((fired?.lastRunAt ?? 0) > 0);
		assert.ok((fired?.nextRunAt ?? 0) > Date.now());
		assert.equal((await scheduler.tick(BACKGROUND_CONTEXT)).triggered, 0);
	});

	it("records a task's failure without stopping the others", async () => {
		// A session whose worker never starts: the trigger gives up after its deadline and the failure is recorded, while
		// the scan goes on to the other tasks.
		const broken = await create({
			name: "lost session",
			prompt: "nobody is listening",
			session: "00000000-0000-4000-8000-000000000000",
		});
		await scheduler.tick(BACKGROUND_CONTEXT);
		const listed: ScheduledTask | undefined = (await scheduler.list(BACKGROUND_CONTEXT)).find(
			(each) => each.id === broken.id,
		);
		assert.equal(listed?.lastStatus, "failed");
		assert.ok((listed?.lastError ?? "").length > 0);
		assert.ok((listed?.nextRunAt ?? 0) > Date.now());
	});

	it("publishes the task list to the settings page", async () => {
		const page = await holdIn(app, ScheduleService, {}, "owner");
		const list = await until(page.tasks, (value) => Boolean(value?.some((each) => each.session === session.id)));
		assert.ok(list.some((each) => each.name === "daily report"));
	});
});
