// `staff delete` through the HR manager (fake provider): a deleted executor is stopped, leaves the roster, its
// AGENTS.md goes, and its conversation's rows disappear from both the session store and the search index; its name can
// be hired again. A manager with executors (archived ones included) is refused; the HR manager is never deleted.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { AGENT_MESSAGE_ENTRY, type AgentMessage, type Child, Subagents } from "../../plugins/subagents/contract.ts";
import type { Host, RefIn } from "../../src/runtime/chord.ts";
import { Hosts } from "../../src/runtime/server.ts";
import { type Fixture, hire, holdIn, poll, startFixture, until } from "./helpers.ts";

const results = (view: ConversationView | null | undefined, tool: string): (ToolResultMessage & { id: number })[] =>
	(view?.entries ?? []).flatMap((entry) =>
		(entry.model ?? [])
			.filter((message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === tool)
			.map((message) => ({ ...message, id: entry.id })),
	);
const details = (message: ToolResultMessage | undefined) =>
	(message?.details ?? {}) as { action?: string; refused?: Record<string, unknown> };
const text = (message: ToolResultMessage | undefined) =>
	(message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** A row count from a sqlite file, read on a connection of its own (the owners keep theirs open). */
const count = (file: string, sql: string, ...params: (string | number)[]): number => {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return Number((db.prepare(sql).get(...params) as { n: number } | undefined)?.n ?? 0);
	} finally {
		db.close();
	}
};

describe("staff delete (fake provider)", () => {
	let fixture: Fixture;
	let owner: Host;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;
	let hr: RefIn<typeof Chat, "participant">;
	let session: string;
	let serial = 0;
	const member = (name: string): Child | undefined =>
		children.children.value?.[session]?.find((each) => each.name === name);
	const store = () => join(fixture.dataDir, "sessions", session, "store.sqlite");
	const search = () => join(fixture.dataDir, "search.sqlite");
	const idle = () => until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run);
	/** The HR manager runs one `staff` call for the main agent, and the test waits for its result in the HR's view. */
	const staffCall = async (call: object): Promise<ToolResultMessage> => {
		await idle();
		const mark = Math.max(0, ...(hr.view.value?.entries ?? []).map((entry) => entry.id));
		await chat.send(
			{
				text: `subagent ${JSON.stringify({ action: "hire", message: `staff ${JSON.stringify(call)}` })}`,
				requestId: `team-${++serial}`,
			},
			BACKGROUND_CONTEXT,
		);
		const seen = await until(
			hr.view,
			(view) => results(view, "staff").filter((each) => each.id > mark).length > 0,
			30_000,
		);
		return results(seen, "staff")
			.filter((each) => each.id > mark)
			.at(-1)!;
	};

	before(async () => {
		fixture = await startFixture();
		owner = fixture.browser();
		session = (
			await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT)
		).id;
		chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		children = await holdIn(owner, Subagents, {}, "reader");
		await until(children.children, (value) => value?.[session]?.some((each) => each.role === "hr") === true);
		hr = await holdIn(owner, Chat, { session, conversation: member("hr")!.conversationId }, "participant");
	});
	after(async () => {
		await fixture?.close();
	});

	it("deletes an executor: stops it, erases its store and search rows, removes its files, frees its name", async () => {
		const gone = await hire(chat, children, session, { name: "gone", tools: [], message: "hello gone" });
		await poll(
			() => count(search(), "SELECT count(*) AS n FROM messages WHERE conversationId=?", gone.conversationId) > 0,
			15_000,
			"the member's messages indexed",
		);
		const result = await staffCall({ action: "delete", name: "gone" });
		assert.equal(result.isError, false, text(result));
		assert.match(text(result), /^Deleted gone\./);
		await until(children.children, (value) => !value?.[session]?.some((each) => each.name === "gone"));
		// Its rows are gone from the session store: the conversation, its entries, tasks and submissions, its documents.
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:conversations" WHERE id=?', gone.conversationId),
			0,
		);
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:entries" WHERE conversation_id=?', gone.conversationId),
			0,
		);
		assert.equal(
			count(
				store(),
				'SELECT count(*) AS n FROM "p2.durable:entry_heads" WHERE conversation_id=?',
				gone.conversationId,
			),
			0,
		);
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:tasks" WHERE conversation_id=?', gone.conversationId),
			0,
		);
		assert.equal(
			count(
				store(),
				'SELECT count(*) AS n FROM "p2.durable:submissions" WHERE conversation_id=?',
				gone.conversationId,
			),
			0,
		);
		assert.equal(
			count(
				store(),
				"SELECT count(*) AS n FROM chord_documents WHERE owner='p2.durable' AND namespace=?",
				`conversation:${gone.conversationId}`,
			),
			0,
		);
		// Its search rows are gone too: the member's transcript is no longer searchable.
		await poll(
			() => count(search(), "SELECT count(*) AS n FROM messages WHERE conversationId=?", gone.conversationId) === 0,
			15_000,
			"the member's search rows gone",
		);
		// Its AGENTS.md went with it.
		await poll(
			() => !existsSync(join(fixture.dataDir, "sessions", session, "team", "gone", "AGENTS.md")),
			5_000,
			"the member's files gone",
		);
		// The name is free: hiring it again works and makes a new conversation.
		const again = await hire(chat, children, session, { name: "gone", tools: [] });
		assert.notEqual(again.conversationId, gone.conversationId);
	});

	it("refuses a manager that still has executors, archived ones included; moving them frees it", async () => {
		await hire(chat, children, session, { name: "lead2", role: "manager", duty: "leads" });
		await hire(chat, children, session, { name: "exec-2", manager: "lead2", tools: [] });
		await staffCall({ action: "archive", name: "exec-2" });
		await until(
			children.children,
			(value) => value?.[session]?.find((each) => each.name === "exec-2")?.archived === true,
		);
		const refused = await staffCall({ action: "delete", name: "lead2" });
		assert.equal(refused.isError, true);
		assert.equal(details(refused).refused?.team, true);
		assert.match(text(refused), /still has executors \(exec-2\)/);
		assert.ok(member("lead2"), "the manager is still there");
		// Moving the archived executor out of its team frees the manager to be deleted.
		const moved = await staffCall({ action: "assign", name: "exec-2", manager: null });
		assert.equal(moved.isError, false, text(moved));
		const deleted = await staffCall({ action: "delete", name: "lead2" });
		assert.equal(deleted.isError, false, text(deleted));
		await until(children.children, (value) => !value?.[session]?.some((each) => each.name === "lead2"));
		assert.ok(member("exec-2"), "the executor stays");
	});

	it("deletes an executor while it works: its run is stopped and whoever gave it the work hears of it", async () => {
		const busy = await hire(chat, children, session, { name: "busy", tools: ["bash"] });
		const work = { action: "send", name: "busy", message: "slow-tool" };
		const mark = Math.max(0, ...(chat.view.value?.entries ?? []).map((entry) => entry.id));
		await chat.send({ text: `subagent ${JSON.stringify(work)}`, requestId: `team-${++serial}` }, BACKGROUND_CONTEXT);
		// Its run is going (the tool takes a few seconds) when the HR manager deletes it.
		const busyChat = await holdIn(owner, Chat, { session, conversation: busy.conversationId }, "participant");
		await until(busyChat.view, (view) => (view?.docs["pi.live"] as { run?: unknown } | undefined)?.run !== undefined);
		busyChat.release();
		const result = await staffCall({ action: "delete", name: "busy" });
		assert.equal(result.isError, false, text(result));
		assert.match(text(result), /^Deleted busy\. Stopped work: #\d+\./);
		await until(children.children, (value) => !value?.[session]?.some((each) => each.name === "busy"));
		// Its conversation's records are gone, its AGENTS.md with them.
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:conversations" WHERE id=?', busy.conversationId),
			0,
		);
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:entries" WHERE conversation_id=?', busy.conversationId),
			0,
		);
		await poll(
			() => !existsSync(join(fixture.dataDir, "sessions", session, "team", "busy", "AGENTS.md")),
			5_000,
			"the member's files gone",
		);
		// The work it was given was stopped: the main agent was told, and nothing is left open.
		const notices = (chat.view.value?.entries ?? []).flatMap((entry) =>
			entry.id > mark && entry.kind === AGENT_MESSAGE_ENTRY ? [(entry.data as AgentMessage).text] : [],
		);
		assert.ok(
			notices.some((each) => each.includes("(busy) was stopped by hr")),
			JSON.stringify(notices),
		);
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:tasks" WHERE conversation_id=?', busy.conversationId),
			0,
		);
	});

	it("resumes a delete whose worker died before the erase, and finishes it once", async () => {
		const interrupted = await hire(chat, children, session, { name: "interrupted", tools: [] });
		await idle();
		// The kill happens while the delete's stop runs: the stop has ended (its two phases were quick), the erase not
		// yet. The Delete task is killed in between, `deleting` still marking the member.
		const hosts = fixture.server.host.hold(Hosts, {}, BACKGROUND_CONTEXT);
		const workers = await until(hosts.workers, (value) => Boolean(value?.[session]?.running && value[session]?.pid));
		const pid = workers![session]!.pid!;
		await chat.send(
			{
				text: `subagent ${JSON.stringify({ action: "hire", message: `staff ${JSON.stringify({ action: "delete", name: "interrupted" })}` })}`,
				requestId: `team-${++serial}`,
			},
			BACKGROUND_CONTEXT,
		);
		// The member is marked deleting (the delete's first commit): the stop follows at once.
		await poll(
			() => count(store(), 'SELECT count(*) AS n FROM "p2.durable:tasks" WHERE kind=\'"p2.team-delete"\'') > 0,
			10_000,
			"the delete task",
		);
		process.kill(pid, "SIGKILL");
		await until(hosts.workers, (value) => value?.[session]?.running === false);
		hosts.release();
		// The session's worker restarts and resumes its tasks: the delete runs again from its stop's receipt and erases.
		chat.release();
		chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		await until(
			children.children,
			(value) => value?.[session]?.some((each) => each.name === "interrupted") === false,
			30_000,
		);
		assert.equal(
			count(store(), 'SELECT count(*) AS n FROM "p2.durable:conversations" WHERE id=?', interrupted.conversationId),
			0,
		);
		// The delete ended once, completed: not faulted by re-running a phase whose member was already gone.
		assert.equal(
			count(
				store(),
				`SELECT count(*) AS n FROM "p2.durable:tasks" WHERE kind='"p2.team-delete"' AND status != 'terminal' AND json_extract(record, '$.input.name') = ?`,
				"interrupted",
			),
			0,
		);
	});

	it("never deletes the HR manager", async () => {
		const refused = await staffCall({ action: "delete", name: "hr" });
		assert.equal(refused.isError, true);
		assert.equal(details(refused).refused?.role, "hr");
		assert.ok(member("hr"));
	});
});
