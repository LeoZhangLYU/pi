// `SearchDb.forget` drops one conversation's rows from the index: what `staff delete` needs so a deleted member's
// transcript stops being searchable. Every other conversation's rows, cursors and read marks stay.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { SearchDb } from "../../plugins/search/db.ts";

describe("SearchDb.forget", () => {
	let dir: string;
	let db: SearchDb;
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "p2-search-forget-"));
		db = new SearchDb(dir);
	});
	after(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("drops one conversation's messages and cursor, keeping the others and the read marks", () => {
		const message = (conversationId: number, entryId: number, text: string) => ({
			conversationId,
			entryId,
			role: "user" as const,
			timestamp: entryId,
			text,
		});
		db.index("s1", 1, [message(1, 1, "root words")], 1);
		db.index("s1", 2, [message(2, 1, "secret plan"), message(2, 2, "more secret")], 2);
		db.index("s2", 7, [message(7, 1, "other session secret")], 1);
		db.markRead("s1", 1);

		db.forget("s1", 2);

		// Its text is gone from the full-text index, with no results at all for a term only it had.
		assert.deepEqual(db.messages("secret", ["s1"]), []);
		// Its catch-up cursor is gone (a scan would start over, not resume mid-conversation).
		assert.equal(db.cursor("s1", 2), 0);
		// Conversation 1's rows and cursor stay; so does another session's same-word row and the read mark.
		assert.equal(db.cursor("s1", 1), 1);
		assert.equal(db.firstUserText("s1"), "root words");
		assert.equal(db.messages("secret", ["s2"]).length, 1);
		assert.deepEqual(db.reads(), { s1: 1 });
	});

	it("keeps a forgotten conversation forgotten: a batch indexed after the forget writes nothing", () => {
		const message = (conversationId: number, entryId: number, text: string) => ({
			conversationId,
			entryId,
			role: "user" as const,
			timestamp: entryId,
			text,
		});
		db.index("s3", 4, [message(4, 1, "first words")], 1);
		db.forget("s3", 4);
		// A worker's catch-up was already in flight when the member was deleted: its page arrives after the forget.
		db.index("s3", 4, [message(4, 2, "late secret")], 2);
		// Nothing lands: no message (searchable or not), and no cursor that would make a scan resume mid-conversation.
		assert.deepEqual(db.messages("late", ["s3"]), []);
		assert.equal(db.cursor("s3", 4), 0);
		assert.equal(db.firstUserText("s3"), undefined);
	});
});
