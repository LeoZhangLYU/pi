// The scheduled tasks file: one JSON array below a p2 data directory. A private file (0600, atomic writes); a corrupt
// one reads as no tasks, so a bad edit leaves the owner with an empty list instead of a server that will not start.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { privateWrite } from "@p2/app/v1/server";
import { type ScheduledTask, ScheduledTaskSchema } from "./contract.ts";

const TASKS_FILE = "scheduled-tasks.json";

/**
 * The file's own check, where an unknown field is not a reason to drop a task: a newer release's file (its
 * `ownerOrigin`, another status) is read and saved back as it came, so going back to an older release loses nothing.
 * The wire schema stays closed; a field this version does not know is ignored, not shown. A one-item list tests one.
 */
const isReadable = compile({ type: "array", items: { ...ScheduledTaskSchema, additionalProperties: true } }).check;

/** The task list below a p2 data directory; `save` writes the whole list. */
export class TaskStore {
	readonly directory: string;

	private constructor(directory: string) {
		this.directory = directory;
	}

	static async open(directory: string): Promise<TaskStore> {
		return new TaskStore(directory);
	}

	private path(): string {
		return join(this.directory, TASKS_FILE);
	}

	/**
	 * The saved tasks, or `[]` when there is none (or it cannot be trusted). An entry that no longer fits the schema is
	 * left out rather than hiding the others: the scheduler keeps the tasks it can still run.
	 */
	async read(): Promise<ScheduledTask[]> {
		let value: unknown;
		try {
			value = JSON.parse(await readFile(this.path(), "utf8"));
		} catch {
			return [];
		}
		return Array.isArray(value) ? value.filter((task) => isReadable([task])) : [];
	}

	async save(tasks: readonly ScheduledTask[]): Promise<void> {
		await privateWrite(this.path(), JSON.stringify(tasks));
	}
}
