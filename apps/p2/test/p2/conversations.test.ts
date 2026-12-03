import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { createRegistry, Harness as DurableHarness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import {
	ConversationBroker,
	Conversations,
	PeerConversation,
	type Query,
} from "../../plugins/conversations/contract.ts";
import { createP2Models } from "../../plugins/models/models.ts";
import { Projects } from "../../plugins/projects/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import type { Host, RefIn } from "../../src/runtime/chord.ts";
import { durableContext } from "../../src/runtime/durable.ts";
import { PEER_MESSAGE_ENTRY } from "../../src/runtime/entries.ts";
import { Hosts } from "../../src/runtime/server.ts";
import { openSessionStorage } from "../../src/runtime/session-store.ts";
import { expectChord, type Fixture, holdIn, poll, startFixture, until } from "./helpers.ts";

const results = (view: ConversationView | null | undefined): ToolResultMessage[] =>
	(view?.entries ?? []).flatMap((entry) =>
		(entry.model ?? []).filter(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" && message.toolName === "conversations",
		),
	);
const text = (result: ToolResultMessage | undefined): string =>
	(result?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
const peers = (view: ConversationView | null | undefined) =>
	(view?.entries ?? []).filter((entry) => entry.kind === PEER_MESSAGE_ENTRY);

describe("conversations (fake provider)", () => {
	let fixture: Fixture;
	let owner: Host;
	let sessions: RefIn<typeof Sessions, "owner">;
	let status: RefIn<typeof SessionStatus, "reader">;
	let alpha: string;
	let beta: string;
	let archived: string;
	let a: RefIn<typeof Chat, "participant">;
	let b: RefIn<typeof Chat, "participant">;
	let serial = 0;
	before(async () => {
		fixture = await startFixture({ allowedHosts: ["share.test"] });
		owner = fixture.browser();
		sessions = await holdIn(owner, Sessions, {}, "owner");
		alpha = (await sessions.create({ cwd: fixture.workspace, title: "Alpha" }, BACKGROUND_CONTEXT)).id;
		beta = (await sessions.create({ cwd: fixture.workspace, title: "Beta" }, BACKGROUND_CONTEXT)).id;
		archived = (await sessions.create({ cwd: fixture.workspace, title: "Archived" }, BACKGROUND_CONTEXT)).id;
		await sessions.archive({ id: archived }, BACKGROUND_CONTEXT);
		a = await holdIn(owner, Chat, { session: alpha, conversation: 1 }, "participant");
		status = await holdIn(owner, SessionStatus, {}, "reader");
	});
	after(async () => {
		await fixture?.close();
	});
	const call = async (chat: RefIn<typeof Chat, "participant">, query: Query): Promise<ToolResultMessage> => {
		const count = results(await until(chat.view, (view) => Boolean(view))).length;
		await chat.send(
			{ text: `conversations ${JSON.stringify(query)}`, requestId: `tool-${++serial}` },
			BACKGROUND_CONTEXT,
		);
		const view = await until(
			chat.view,
			(view) => results(view).length > count && !(view?.docs["pi.live"] as { run?: unknown })?.run,
		);
		return results(view).at(-1)!;
	};
	const broker = (source: string, requestId: string, query: Query) =>
		fixture.server.host.root(
			async (ctx) => (await ctx.get(ConversationBroker, {})).query({ source, requestId, query }, ctx),
			BACKGROUND_CONTEXT,
		);

	it("lists root sessions without starting peers, excluding archives", async () => {
		const result = await call(a, { action: "list" });
		assert.equal(result.isError, false);
		assert.match(text(result), new RegExp(`${beta}: "Beta" · stopped · faux/faux-1`));
		assert.ok(text(result).includes(`Your ID: ${alpha}`));
		assert.ok(!text(result).includes(archived));
		const statuses = await until(status.statuses, (value) => value !== undefined);
		assert.equal(statuses?.[beta]?.running ?? false, false);
		assert.equal(text(await call(a, { action: "answer", to: beta })), "No completed answer found.");
		b = await holdIn(owner, Chat, { session: beta, conversation: 1 }, "participant");
	});

	it("attributes sends, explicitly replies from authenticated peers, and reads completed answers", async () => {
		const sent = await call(a, { action: "send", to: beta, message: "hello peer" });
		assert.equal(sent.isError, false);
		const view = await until(
			b.view,
			(view) => peers(view).length === 1 && !(view?.docs["pi.live"] as { run?: unknown })?.run,
		);
		assert.deepEqual(peers(view)[0]?.model?.[0]?.content, [
			{ type: "text", text: `<sender kind="session" id="${alpha}" title="Alpha"/>` },
			{ type: "text", text: "hello peer" },
		]);
		// The owner started the sending turn: the recipient's entry records it, so its turn may act for the owner.
		assert.deepEqual(peers(view)[0]?.data, {
			from: { id: alpha, title: "Alpha" },
			text: "hello peer",
			origin: "owner",
		});
		assert.equal(peers(await until(a.view, Boolean)).length, 0, "final answers are not forwarded");
		const answer = await call(a, { action: "answer", to: beta });
		assert.equal(text(answer), "Echo: hello peer");
		assert.ok(!text(answer).includes("private-thinking-sentinel"));
		const reply = `conversations ${JSON.stringify({ action: "send", to: alpha, message: "explicit peer reply" })}`;
		await call(a, { action: "send", to: beta, message: reply });
		await until(a.view, (view) => peers(view).some((entry) => JSON.stringify(entry).includes("explicit peer reply")));
		const peerResult = await until(b.view, (view) => results(view).length === 1);
		assert.equal(results(peerResult)[0]?.isError, false, "a peer message from the owner's turn can use the tool");
	});

	it("deduplicates receipts across worker restart and handles concurrent cross-sends", async () => {
		const query = { action: "send", to: beta, message: "deduplicated sentinel" } as const;
		const once = await broker(alpha, "same-task", query);
		assert.deepEqual(await broker(alpha, "same-task", query), once);
		await until(status.statuses, (value) => value?.[beta]?.tasks === 0);
		await fixture.server.host.root(
			async (ctx) => (await ctx.get(Hosts, {})).stop({ session: beta }, ctx),
			BACKGROUND_CONTEXT,
		);
		b.release();
		assert.deepEqual(await broker(alpha, "same-task", query), once);
		b = await holdIn(owner, Chat, { session: beta, conversation: 1 }, "participant");
		const view = await until(b.view, (view) =>
			peers(view).some((entry) => JSON.stringify(entry).includes("deduplicated sentinel")),
		);
		assert.equal(peers(view).filter((entry) => JSON.stringify(entry).includes("deduplicated sentinel")).length, 1);
		await Promise.all([
			broker(alpha, "cross-a", { action: "send", to: beta, message: "cross-a" }),
			broker(beta, "cross-b", { action: "send", to: alpha, message: "cross-b" }),
		]);
		await until(status.statuses, (value) => value?.[alpha]?.tasks === 0 && value?.[beta]?.tasks === 0);
	});

	it("reads the previous answer while busy, queues follow-ups, and rejects invalid destinations", async () => {
		const previous = await broker(alpha, "previous", { action: "answer", to: beta });
		assert.equal(previous.action, "answer");
		await b.send({ text: "slow-tool", requestId: "busy" }, BACKGROUND_CONTEXT);
		await until(b.view, (view) => JSON.stringify(view?.docs["pi.live"]).includes("tool-running"));
		const working = await broker(alpha, "working", { action: "answer", to: beta });
		assert.equal(working.action, "answer");
		assert.ok(
			working.action === "answer" && previous.action === "answer" && working.busy && working.text === previous.text,
		);
		await broker(alpha, "queued", { action: "send", to: beta, message: "queued peer", followUp: true });
		await until(b.view, (view) => JSON.stringify(view?.docs["pi.inbox"]).includes("queued peer"));
		await until(status.statuses, (value) => value?.[beta]?.tasks === 0);
		for (const query of [
			{ action: "send", to: alpha, message: "self" },
			{ action: "send", to: archived, message: "archived" },
			{ action: "answer", to: "missing" },
		] as const)
			assert.equal((await call(a, query)).isError, true);
		await fixture.server.reload(["conversations"]);
		assert.equal((await call(a, { action: "list" })).isError, false);
	});

	it("creates sessions in a project or a folder, stops, archives and restores them", async () => {
		await writeFile(join(fixture.dataDir, "projects.json"), JSON.stringify({ ws: [{ path: fixture.workspace }] }));
		const projects = await holdIn(owner, Projects, {}, "owner");
		await until(projects.projects, (list) => Boolean(list?.some((project) => project.name === "ws")));
		const query = { action: "create", project: "ws", message: "hello new" } as const;
		const created = await broker(alpha, "create-project", query);
		assert.ok(created.action === "create" && created.cwd === fixture.workspace && created.env === null);
		const fresh = created.to;
		const again = await broker(alpha, "create-project", query);
		assert.ok(again.action === "create" && again.to === fresh, "a retried call makes no second session");
		const listed = await broker(alpha, "list-created", { action: "list" });
		assert.ok(listed.action === "list" && listed.projects.some((project) => project.name === "ws"));
		// Its title follows its first message (the catalog's automatic title), so only the place is compared.
		const row = listed.action === "list" ? listed.peers.find((peer) => peer.id === fresh) : undefined;
		assert.deepEqual([row?.env, row?.cwd, row?.project], [null, fixture.workspace, "ws"]);
		const chat = await holdIn(owner, Chat, { session: fresh, conversation: 1 }, "participant");
		const first = await until(chat.view, (view) => peers(view).length === 1);
		assert.deepEqual(peers(first)[0]?.data, { from: { id: alpha, title: "Alpha" }, text: "hello new" });
		const folder = await broker(alpha, "create-folder", {
			action: "create",
			cwd: fixture.workspace,
			title: "Folder",
			message: "in a folder",
		});
		assert.ok(folder.action === "create" && folder.title === "Folder" && folder.to !== fresh);
		// The tool starts no session: this build keeps a single one (the broker itself still can, for the server).
		const refused = await call(a, query);
		assert.equal(refused.isError, true);
		assert.match(text(refused), /single session/);
		// Without a model the sender's; a named one must be signed in.
		const rows = await until(sessions.sessions, (list) => Boolean(list?.some((row) => row.id === folder.to)));
		assert.deepEqual(rows?.find((row) => row.id === folder.to)?.model, rows?.find((row) => row.id === alpha)?.model);
		const named = await broker(alpha, "create-named", {
			action: "create",
			cwd: fixture.workspace,
			model: "faux/faux-1",
			message: "x",
		});
		assert.equal(named.action, "create");

		await until(status.statuses, (value) => value?.[fresh]?.tasks === 0);
		await broker(alpha, "busy-fresh", { action: "send", to: fresh, message: "slow-tool" });
		await until(chat.view, (view) => JSON.stringify(view?.docs["pi.live"]).includes("tool-running"));
		assert.deepEqual(await broker(alpha, "stop-fresh", { action: "stop", to: fresh }), {
			action: "stop",
			to: fresh,
			stopped: true,
		});
		await until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown })?.run);
		assert.deepEqual(await broker(alpha, "stop-idle", { action: "stop", to: fresh }), {
			action: "stop",
			to: fresh,
			stopped: false,
		});
		chat.release();

		assert.match(text(await call(a, { action: "stop", to: alpha })), /yourself/);
		// The single session cannot be archived (the tool refuses before the broker).
		assert.match(text(await call(a, { action: "archive", to: alpha })), /single session/);
		await broker(alpha, "archive-fresh", { action: "archive", to: fresh });
		await until(sessions.sessions, (rows) => rows?.find((row) => row.id === fresh)?.archivedAt !== null);
		const without = await broker(alpha, "list-archived", { action: "list" });
		assert.ok(without.action === "list" && !without.peers.some((peer) => peer.id === fresh));
		assert.equal((await call(a, { action: "send", to: fresh, message: "archived" })).isError, true);
		await broker(alpha, "restore-fresh", { action: "restore", to: fresh });
		await until(sessions.sessions, (rows) => rows?.find((row) => row.id === fresh)?.archivedAt === null);
		projects.release();
	});

	it("denies child tools and public broker ingress", async () => {
		const publicBroker = owner.hold(Conversations, {}, BACKGROUND_CONTEXT);
		await expectChord(whenLive(publicBroker), "forbidden");
		publicBroker.release();
		const ingress = owner.hold(PeerConversation, { session: alpha }, BACKGROUND_CONTEXT);
		await expectChord(whenLive(ingress), "forbidden");
		ingress.release();
		await a.send({ text: "subagent", requestId: "child" }, BACKGROUND_CONTEXT);
		const childList = await holdIn(owner, Subagents, {}, "reader");
		const children = await until(
			childList.children,
			(value) => value?.[alpha]?.some((each) => each.name === "helper") === true,
		);
		const child = await holdIn(
			owner,
			Chat,
			{ session: alpha, conversation: children![alpha]!.find((each) => each.name === "helper")!.conversationId },
			"participant",
		);
		// A member takes no direct message: the main agent gives it the work, and its own transcript holds the result.
		await a.send(
			{
				text: `subagent ${JSON.stringify({ action: "send", name: "helper", message: `conversations ${JSON.stringify({ action: "list" })}` })}`,
				requestId: "child-conversations",
			},
			BACKGROUND_CONTEXT,
		);
		const view = await until(
			child.view,
			(value) => results(value).length > 0 && !(value?.docs["pi.live"] as { run?: unknown })?.run,
		);
		const result = results(view).at(-1)!;
		assert.equal(result.isError, true);
		assert.match(text(result), /not available/);
		child.release();
		childList.release();
	});

	it("advances the answer cursor past an answerless stretch", async () => {
		const session = (await sessions.create({ cwd: fixture.workspace, title: "Gap" }, BACKGROUND_CONTEXT)).id;
		const context = durableContext(new AbortController().signal);
		const ids: number[] = [];
		// Seed the stopped session's transcript offline: 2001 entries with no completed answer among them.
		const storage = await openSessionStorage(fixture.dataDir, session, context);
		try {
			const durable = await DurableHarness.open(
				storage.storage,
				{ models: createP2Models(true), registry: createRegistry() },
				context,
			);
			try {
				const root = await durable.root(context, {
					agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: fixture.workspace },
				});
				await root.commit(async (tx) => {
					for (let index = 0; index < 2001; index++)
						ids.push((await tx.appendEntry(root.id, { kind: "p2.test.note", data: { index } })).id);
				}, context);
			} finally {
				await durable.close(context);
			}
		} finally {
			await storage.close();
		}

		const answer = (after?: number) =>
			fixture.server.host.root(
				async (ctx) =>
					(await ctx.get(PeerConversation, { session })).answer(after === undefined ? {} : { after }, ctx),
				BACKGROUND_CONTEXT,
			);
		// The scan stops at its 2000-entry cap and names the last entry it read, so the cursor can move past it.
		const stretch = await answer(0);
		assert.equal(stretch.text, undefined);
		assert.equal(stretch.limited, true);
		assert.equal(stretch.entryId, ids[1999]);

		// A completed answer after the stretch is found from that advanced cursor.
		await fixture.server.host.root(
			async (ctx) =>
				(await ctx.get(PeerConversation, { session })).send(
					{
						source: session,
						title: "Gap",
						requestId: "after-gap",
						message: "hello after gap",
					},
					ctx,
				),
			BACKGROUND_CONTEXT,
		);
		const cursor = stretch.entryId!;
		await poll(async () => (await answer(cursor)).text !== undefined, 60_000, "the answer after the stretch");
		assert.equal((await answer(cursor)).text, "Echo: hello after gap");
	});
});
