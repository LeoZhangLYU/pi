// Erases a conversation's durable records from a session's store: the one path `staff delete` uses to make a deleted
// team member gone for good (Durable keeps conversations append-only otherwise; archiving only hides them).
//
// The erasure is one `store.maintain` transaction, deliberately outside the documents engine: a retirement would keep
// the record and its revisions (retired_at / history), and this path promises the rows are gone. It reaches every
// conversation the member dragged along — fork children (whose `parent` names it in the record) and the conversations
// its tasks own (one-shot agents) — and their tasks' documents, iterating to a fixpoint because a one-shot agent can
// start another. A crash before the transaction commits leaves everything; after, everything is gone: reruns are
// idempotent. The allocator is never lowered: no future record can take a purged id by accident, only deliberately.

import type { ChordStore, Store } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { DURABLE_OWNER } from "./session-store.ts";

/**
 * `"<owner>:<table>"`, quoted for SQL: Chord's `tableSqlName` rule (store/sql.ts, injective since neither part contains
 * a `:`), which the package does not export; `DURABLE_OWNER` passes `StoreStorage.open`'s owner check.
 */
const table = (name: string): string => `"${DURABLE_OWNER}:${name}"`;

/** `column IN (SELECT value FROM json_each(?))`: one bound array parameter for a set of ids. */
const inArray = (column: string): string => `${column} IN (SELECT value FROM json_each(?))`;

const ids = async (executor: SqliteExecutor, sql: string, params: readonly number[]): Promise<number[]> =>
	params.length === 0 ? [] : (await executor.all<{ id: number }>(sql, JSON.stringify(params))).map((row) => row.id);

/**
 * Deletes conversation `conversationId` and everything below it from `store`: the conversations it owns through tasks
 * and forks, each one's rows (conversation, entries and their heads, tasks, submissions), the documents of those
 * conversations and of their tasks, and every record id, so a future record may take an id again.
 */
// `_context`: `store.maintain` takes none (it is the store's own out-of-queue path, as the outbox trim uses it); the
// parameter keeps the entry uniform with every other plugin-facing call.
export async function purgeConversations(store: Store, conversationId: number, _context: Context): Promise<void> {
	// `maintain` is the store's own escape hatch (the outbox's trim uses it); `openStore` returns the interface, and p2's
	// workers hold the ChordStore it makes.
	const chord = store as ChordStore;
	const conversations = table("conversations");
	const entries = table("entries");
	const entryHeads = table("entry_heads");
	const tasks = table("tasks");
	const submissions = table("submissions");
	const conversationsByOwner = `SELECT id FROM ${conversations} WHERE ${inArray("owner_conversation_id")}`;
	const conversationsByTask = `SELECT id FROM ${conversations} WHERE ${inArray("owner_task_id")}`;
	const conversationsByParent = `SELECT id FROM ${conversations} WHERE ${inArray(
		`json_extract("record", '$.parent.conversationId')`,
	)}`;
	const tasksOf = `SELECT id FROM ${tasks} WHERE ${inArray("conversation_id")}`;
	const entriesOf = `SELECT id FROM ${entries} WHERE ${inArray("conversation_id")}`;
	const submissionsOf = `SELECT id FROM ${submissions} WHERE ${inArray("conversation_id")}`;
	await chord.maintain(async (executor) => {
		const conversationsSet = new Set([conversationId]);
		const tasksSet = new Set<number>();
		// To a fixpoint: a task-owned conversation's own tasks can own further conversations (a one-shot agent running
		// another), and a fork's parent chain can nest the same way.
		for (;;) {
			const current = [...conversationsSet];
			for (const id of await ids(executor, tasksOf, current)) tasksSet.add(id);
			const below = [
				...(await ids(executor, conversationsByOwner, current)),
				...(await ids(executor, conversationsByTask, [...tasksSet])),
				...(await ids(executor, conversationsByParent, current)),
			];
			const fresh = below.filter((id) => !conversationsSet.has(id));
			if (fresh.length === 0) break;
			for (const id of fresh) conversationsSet.add(id);
		}
		const all = [...conversationsSet];
		const taskIds = [...tasksSet];
		// The entry and submission ids before the deletes below: afterwards their rows are gone and the ids could not be
		// collected, leaving a `record_ids` row per erased record behind (and an id no write may take again).
		const entryIds = await ids(executor, entriesOf, all);
		const submissionIds = await ids(executor, submissionsOf, all);
		// Rows first, children before parents: no table references another, but the order keeps an interrupted reader
		// from seeing an entry of a conversation that is already gone.
		await executor.run(`DELETE FROM ${entryHeads} WHERE ${inArray("conversation_id")}`, JSON.stringify(all));
		await executor.run(`DELETE FROM ${entries} WHERE ${inArray("conversation_id")}`, JSON.stringify(all));
		await executor.run(`DELETE FROM ${submissions} WHERE ${inArray("conversation_id")}`, JSON.stringify(all));
		await executor.run(`DELETE FROM ${tasks} WHERE ${inArray("conversation_id")}`, JSON.stringify(all));
		await executor.run(`DELETE FROM ${conversations} WHERE ${inArray("id")}`, JSON.stringify(all));
		const rowIds = [...all, ...entryIds, ...taskIds, ...submissionIds];
		// Documents: the conversations' own (namespace `conversation:<id>`) and their tasks' (`task:<id>`).
		const namespaces = [...all.map((id) => `conversation:${id}`), ...taskIds.map((id) => `task:${id}`)];
		const documents =
			namespaces.length === 0
				? []
				: (
						await executor.all<{ id: number }>(
							"SELECT id FROM chord_documents WHERE owner = ? AND namespace IN (SELECT value FROM json_each(?))",
							DURABLE_OWNER,
							JSON.stringify(namespaces),
						)
					).map((row) => row.id);
		if (documents.length > 0) {
			await executor.run(
				"DELETE FROM chord_revisions WHERE document_id IN (SELECT value FROM json_each(?))",
				JSON.stringify(documents),
			);
			await executor.run(
				"DELETE FROM chord_documents WHERE id IN (SELECT value FROM json_each(?))",
				JSON.stringify(documents),
			);
		}
		// Every id the purged rows claimed, so an explicit reuse (a conversation recreated at the same id) is allowed; the
		// allocator's high-water mark still keeps ordinary minting above everything ever stored.
		const claimed = [...rowIds, ...documents];
		if (claimed.length > 0)
			await executor.run(
				`DELETE FROM ${table("record_ids")} WHERE id IN (SELECT value FROM json_each(?))`,
				JSON.stringify(claimed),
			);
	});
}
