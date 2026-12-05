// `purgeConversations` erases a member's conversation from the session's store: its own records, its fork children and
// the conversations its tasks own (one-shot agents), their documents, and their record ids — one transaction, through the
// store's maintenance path, leaving everything else untouched.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type ChordStore, openStore, sqliteBackend } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import {
	type ConversationId,
	type DocumentId,
	type EntryId,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type TaskId,
} from "@earendil-works/pi-durable";
import { StoreStorage } from "@earendil-works/pi-durable/storage/store";
import { purgeConversations } from "../../src/runtime/session-purge.ts";

const context = BACKGROUND_CONTEXT;
const conversation = (n: number) => n as ConversationId;

describe("purgeConversations", () => {
	let dir: string;
	let store: ChordStore;
	let storage: StoreStorage;
	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "p2-purge-"));
		store = (await openStore(sqliteBackend(await openNodeSqliteDatabase(join(dir, "store.sqlite"))), context, {
			outbox: false,
		})) as ChordStore;
		storage = await StoreStorage.open(store, "p2.durable", context);
	});
	after(async () => {
		await store?.close(context);
		rmSync(dir, { recursive: true, force: true });
	});

	const one = async (writes: Parameters<StoreStorage["commit"]>[0][number]) =>
		storage.commit([writes], () => {}, context);

	it("erases the conversation, its fork children, its task-owned conversations, their documents and ids", async () => {
		// 1 is the root; 2 the member; 3 a fork of 2; 4 owned by a task of 2 (a one-shot agent); 5 an unrelated member.
		// Each conversation is created once: a second write at its id is refused (an id belongs to one record).
		await one([{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }]);
		await one([{ type: "conversation", value: { id: conversation(2) } }]);
		await one([{ type: "conversation", value: { id: conversation(5) } }]);
		await one([
			{
				type: "conversation",
				value: { id: conversation(3), parent: { conversationId: conversation(2), at: 30 as EntryId } },
			},
		]);
		const task2 = 700 as TaskId<null>;
		await one([
			{
				type: "conversation",
				value: { id: conversation(4), owner: { conversationId: conversation(2), taskId: task2 } },
			},
		]);
		// A task and a submission in the member's conversation, an entry per conversation.
		const taskWrites: Parameters<StoreStorage["commit"]>[0][number] = [
			{
				type: "task",
				value: {
					id: task2,
					conversationId: conversation(2),
					kind: "p2.test",
					version: 1,
					input: null,
					background: false,
					abortRequested: false,
					state: { status: "terminal", outcome: { status: "completed", result: null } },
				},
			},
		];
		await one(taskWrites);
		await one([
			{
				type: "submission",
				value: { id: 800 as SubmissionId, conversationId: conversation(2), type: "input", status: "queued" },
			},
		]);
		for (const id of [1, 2, 3, 4, 5])
			await one([
				{ type: "entry", value: { id: (100 + id) as EntryId, conversationId: conversation(id), kind: "m" } },
			]);
		// Documents: a conversation-scoped one on 2, a task-scoped one of task 2, one on the unrelated member 5.
		const docOf2 = 901 as DocumentId;
		const docOfTask = 902 as DocumentId;
		const docOf5 = 903 as DocumentId;
		const doc = (id: DocumentId, scope: object) => ({
			type: "document.create" as const,
			record: { id, kind: "p2.test", scope } as never,
			content: { kind: "base" as const, version: 1, value: { n: 1 } },
		});
		await one(
			[docOf2, docOfTask, docOf5].map((id) =>
				id === docOfTask
					? doc(id, { kind: "task", taskId: task2 })
					: id === docOf5
						? doc(id, {
								kind: "conversation",
								conversationId: conversation(5),
								history: "latest",
								fork: "initial",
							})
						: doc(id, {
								kind: "conversation",
								conversationId: conversation(2),
								history: "latest",
								fork: "initial",
							}),
			),
		);

		await purgeConversations(store, 2, context);

		// 2, its fork child 3 and its task-owned 4 are gone; the root and the unrelated member 5 stay.
		assert.equal(await storage.conversation(conversation(2), context), undefined);
		assert.equal(await storage.conversation(conversation(3), context), undefined);
		assert.equal(await storage.conversation(conversation(4), context), undefined);
		assert.ok(await storage.conversation(conversation(5), context));
		assert.ok(await storage.conversation(ROOT_CONVERSATION_ID, context));
		// Entries of 2, 3 and 4 are gone (a scan of a gone conversation is refused); 5's and the root's stay.
		for (const id of [2, 3, 4])
			await assert.rejects(
				storage.scanEntries({ conversationId: conversation(id) }, 10, undefined, context),
				/Unknown conversation/,
			);
		assert.equal(
			(await storage.scanEntries({ conversationId: conversation(5) }, 10, undefined, context)).items.length,
			1,
		);
		// The member's task and submission are gone with it.
		assert.equal(await storage.task(task2, context), undefined);
		assert.equal(await storage.submission(800 as SubmissionId, context), undefined);
		// Its conversation document and its task's document are gone; the unrelated member's document stays.
		assert.equal(await storage.document(docOf2, "current", context), undefined);
		assert.equal(await storage.document(docOfTask, "current", context), undefined);
		assert.ok(await storage.document(docOf5, "current", context));
		// Ids are released: a record can be minted again at a fresh id, and the purged conversation's id can be reused.
		const minted = await storage.mintId<EntryId>();
		assert.ok(Number(minted) > 903, "the allocator never goes back");
		await one([{ type: "conversation", value: { id: conversation(2) } }]);
		assert.ok(await storage.conversation(conversation(2), context));
		// Every id the purged rows claimed is free again: no `record_ids` row for the member's entries, task or
		// submission (a row left behind would refuse their reuse and leak one per delete).
		for (const id of [102 as EntryId, 800 as SubmissionId, task2]) {
			const row = await store.read(
				(executor) => executor.get('SELECT id FROM "p2.durable:record_ids" WHERE id = ?', id),
				context,
			);
			assert.equal(row, undefined, `record_ids still holds ${id}`);
		}
	});
});
