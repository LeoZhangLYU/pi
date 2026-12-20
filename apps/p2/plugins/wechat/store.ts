// 账号、入站游标和待发队列分开存放。队列与出站游标必须原子写入；读失败不能当成首次登录。

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { arr, compile, int, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { processLogs } from "@p2/app/v1/node";
import { privateWrite } from "@p2/app/v1/server";
import type { Credentials } from "./protocol.ts";

/** A saved login: the credentials plus when this device stored them. */
export type Account = Credentials & { savedAt: number };

const ACCOUNT_FILE = "wechat-account.json";
const CURSOR_FILE = "wechat-cursor.json";
const OUTBOX_FILE = "wechat-outbox.json";
const RECEIPTS_FILE = "wechat-receipts.json";
const MAX_RECEIPTS = 512;
const ReceiptSchema = obj({ entryId: int({ minimum: 1 }), attempts: int({ minimum: 1 }), acceptedAt: int() });
type Receipt = Static<typeof ReceiptSchema>;
type DeliveryScope = Pick<Outbox, "botId" | "userId" | "createdAt">;
const isLedger = compile(obj({ botId: str(), userId: str(), createdAt: int(), receipts: arr(ReceiptSchema) })).check;

const OutboxSchema = obj({
	botId: str(),
	userId: str(),
	createdAt: int(),
	after: int({ minimum: 0 }),
	pending: arr(
		obj({
			entryId: int({ minimum: 1 }),
			text: str(),
			clientId: str({ minLength: 1 }),
			context: opt(str()),
			attempts: int({ minimum: 0 }),
			nextAt: int({ minimum: 0 }),
		}),
	),
});
export type Outbox = Static<typeof OutboxSchema>;
const isOutbox = compile(OutboxSchema).check;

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
	/** 登出必须排在已经开始的写入之后，不能让晚到的写入恢复旧账号的数据。 */
	private writes: Promise<void> = Promise.resolve();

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

	save(account: Account): Promise<void> {
		return this.enqueue(async () => {
			const previous = await this.read();
			if (previous?.botId !== account.botId || previous.userId !== account.userId) await this.resetDelivery();
			await privateWrite(this.path(ACCOUNT_FILE), JSON.stringify(account));
		});
	}

	clear(): Promise<void> {
		return this.enqueue(async () => {
			await privateWrite(this.path(ACCOUNT_FILE), "null");
			await this.resetDelivery();
		});
	}

	private async resetDelivery(): Promise<void> {
		await privateWrite(this.path(OUTBOX_FILE), "null");
		await privateWrite(this.path(CURSOR_FILE), "{}");
		// 诊断文件不可写时，账号和投递队列仍须完成切换。
		try {
			await privateWrite(this.path(RECEIPTS_FILE), "null");
		} catch {
			processLogs.append("wechat", "error", "could not clear delivery receipts");
		}
	}

	/** 仅供诊断，缺失或不可信的历史不能作为发送成功的证据。 */
	async readReceipts({ botId, userId, createdAt }: DeliveryScope): Promise<Receipt[]> {
		const value = await readJson(this.path(RECEIPTS_FILE));
		if (!isLedger(value) || value.botId !== botId || value.userId !== userId || value.createdAt !== createdAt)
			return [];
		return value.receipts;
	}

	recordReceipt({ botId, userId, createdAt }: DeliveryScope, receipt: Receipt): Promise<void> {
		return this.enqueue(async () => {
			const scope = { botId, userId, createdAt };
			const receipts = await this.readReceipts(scope);
			receipts.push(receipt);
			await privateWrite(
				this.path(RECEIPTS_FILE),
				JSON.stringify({ ...scope, receipts: receipts.slice(-MAX_RECEIPTS) }),
			);
		});
	}

	async readOutbox(account: Pick<Account, "botId" | "userId">, createdAt: number): Promise<Outbox | undefined> {
		await this.writes;
		let value: unknown;
		try {
			value = JSON.parse(await readFile(this.path(OUTBOX_FILE), "utf8"));
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
			if (error instanceof SyntaxError) throw new Error("Invalid WeChat outbox JSON");
			throw error;
		}
		if (value === null) return undefined;
		if (!isOutbox(value)) throw new Error("Invalid WeChat outbox");
		if (value.botId !== account.botId || value.userId !== account.userId || value.createdAt !== createdAt)
			return undefined;
		return value;
	}

	saveOutbox(outbox: Outbox): Promise<void> {
		const data = JSON.stringify(outbox);
		return this.enqueue(() => privateWrite(this.path(OUTBOX_FILE), data));
	}

	drain(): Promise<void> {
		return this.writes;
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
		return this.enqueue(async () => {
			const value = await readJson(this.path(CURSOR_FILE));
			const record = value && typeof value === "object" ? value : {};
			await privateWrite(this.path(CURSOR_FILE), JSON.stringify({ ...record, ...patch }));
		});
	}

	private enqueue(change: () => Promise<void>): Promise<void> {
		const write = this.writes.then(change);
		// The queue goes on after a failed write; the caller still receives that write's rejection.
		this.writes = write.then(
			() => {},
			() => {},
		);
		return write;
	}
}
