// The bot's persistent state: the account a confirmed login reported, and the `get_updates_buf` cursor and latest
// `context_token` the next answers are sent with. Both files are private (0600, atomic writes); a corrupt one reads as
// absent instead of failing startup — the owner lands in "signed out", not in a crash.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { privateWrite } from "@p2/app/v1/server";
import type { Credentials } from "./protocol.ts";

/** A saved login: the credentials plus when this device stored them. */
export type Account = Credentials & { savedAt: number };

const ACCOUNT_FILE = "wechat-account.json";
const CURSOR_FILE = "wechat-cursor.json";

async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** The bot's files below a p2 data directory. */
export class WechatStore {
	readonly directory: string;
	/** The cursor file's writes, queued: a read-modify-write must not interleave with another or with `clear()`. */
	private cursor: Promise<void> = Promise.resolve();

	private constructor(directory: string) {
		this.directory = directory;
	}

	static async open(directory: string): Promise<WechatStore> {
		return new WechatStore(directory);
	}

	private path(file: string): string {
		return join(this.directory, file);
	}

	/** The saved login, or undefined when there is none (or it cannot be trusted). */
	async read(): Promise<Account | undefined> {
		const value = await readJson(this.path(ACCOUNT_FILE));
		if (!value || typeof value !== "object") return undefined;
		const record = value as Record<string, unknown>;
		const { botToken, botId, userId, baseUrl, savedAt } = record;
		if (
			typeof botToken !== "string" ||
			typeof botId !== "string" ||
			typeof userId !== "string" ||
			userId.length === 0 ||
			typeof baseUrl !== "string" ||
			typeof savedAt !== "number"
		)
			return undefined;
		return { botToken, botId, userId, baseUrl, savedAt };
	}

	async save(account: Account): Promise<void> {
		await privateWrite(this.path(ACCOUNT_FILE), JSON.stringify(account));
	}

	async clear(): Promise<void> {
		// Queued on the cursor chain: the reset lands after any read-modify-write already in flight, never inside one.
		const reset = this.mutateCursor(() => ({}));
		await privateWrite(this.path(ACCOUNT_FILE), "null");
		await reset;
	}

	/** The long-poll cursor; "" starts from the oldest message the backend still holds. */
	async readBuf(): Promise<string> {
		const value = await readJson(this.path(CURSOR_FILE));
		if (!value || typeof value !== "object") return "";
		const buf = (value as Record<string, unknown>).buf;
		return typeof buf === "string" ? buf : "";
	}

	async saveBuf(buf: string): Promise<void> {
		await this.mergeCursor({ buf });
	}

	/** The conversation the latest inbound message came from: the answers are sent back into it. */
	async readContext(): Promise<string | undefined> {
		const value = await readJson(this.path(CURSOR_FILE));
		if (!value || typeof value !== "object") return undefined;
		const contextToken = (value as Record<string, unknown>).contextToken;
		return typeof contextToken === "string" ? contextToken : undefined;
	}

	async saveContext(contextToken: string): Promise<void> {
		await this.mergeCursor({ contextToken });
	}

	/** Merges one cursor field, keeping the other: the buffer and the context token are saved separately. */
	private mergeCursor(patch: { buf?: string; contextToken?: string }): Promise<void> {
		return this.mutateCursor((record) => ({ ...record, ...patch }));
	}

	/** Applies one cursor-file change behind every write queued before it. */
	private mutateCursor(change: (record: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
		const write = this.cursor.then(async () => {
			const value = await readJson(this.path(CURSOR_FILE));
			const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
			await privateWrite(this.path(CURSOR_FILE), JSON.stringify(change(record)));
		});
		// The queue goes on after a failed write; the caller still receives that write's rejection.
		this.cursor = write.then(
			() => {},
			() => {},
		);
		return write;
	}
}
