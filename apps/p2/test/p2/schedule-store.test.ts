// The scheduled tasks file: what is saved comes back, a corrupt file reads as no tasks, and the file is private.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ScheduledTask } from "../../plugins/schedule/contract.ts";
import { TaskStore } from "../../plugins/schedule/store.ts";

const task = (id: string): ScheduledTask => ({
	id,
	name: `Task ${id}`,
	prompt: "Summarize the week",
	session: "6f0f5b9e-1c1d-4e0f-9a2b-3c4d5e6f7a8b",
	manager: "manager",
	schedule: { kind: "daily", at: "08:00" },
	enabled: true,
	createdAt: 1_796_000_000_000,
	lastRunAt: 1_796_050_000_000,
	lastStatus: "ok",
	nextRunAt: 1_796_100_000_000,
});

test("tasks round-trip and the file is 0600-private", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-schedule-"));
	try {
		const store = await TaskStore.open(dir);
		assert.deepEqual(await store.read(), []);
		const tasks = [task("a"), task("b")];
		await store.save(tasks);
		assert.deepEqual(await store.read(), tasks);
		assert.equal(await stat(join(dir, "scheduled-tasks.json")).then((info) => info.mode & 0o777), 0o600);
		assert.deepEqual(JSON.parse(await readFile(join(dir, "scheduled-tasks.json"), "utf8")), tasks);
		await store.save([]);
		assert.deepEqual(await store.read(), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt file reads as no tasks", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-schedule-"));
	try {
		const store = await TaskStore.open(dir);
		await writeFile(join(dir, "scheduled-tasks.json"), "{not json");
		assert.deepEqual(await store.read(), []);
		await writeFile(join(dir, "scheduled-tasks.json"), JSON.stringify({ tasks: [] }));
		assert.deepEqual(await store.read(), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an entry that no longer fits the schema is left out, the rest are read", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-schedule-"));
	try {
		const store = await TaskStore.open(dir);
		await writeFile(join(dir, "scheduled-tasks.json"), JSON.stringify([task("good"), { id: "broken" }]));
		assert.deepEqual(
			(await store.read()).map((each) => each.id),
			["good"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a field this release does not know does not cost the task", async () => {
	const dir = await mkdtemp(join(tmpdir(), "p2-schedule-"));
	try {
		const store = await TaskStore.open(dir);
		// A file a newer release wrote: going back must read it, since read() also rewrites the file it loaded. The
		// field this version does not know stays on the entry (a save carries it), ignored by every reader of the type.
		const fromTheFuture = { ...task("newer"), someLaterField: { nested: true } };
		await writeFile(join(dir, "scheduled-tasks.json"), JSON.stringify([fromTheFuture]));
		assert.deepEqual(await store.read(), [fromTheFuture]);
		// What the schema does not know is still what makes an entry unreadable.
		await writeFile(join(dir, "scheduled-tasks.json"), JSON.stringify([{ ...task("bad"), lastStatus: "weird" }]));
		assert.deepEqual(await store.read(), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
