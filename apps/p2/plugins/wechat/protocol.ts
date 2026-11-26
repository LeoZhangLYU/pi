// The Weixin backend's HTTP protocol (docs/protocol_zh_CN.md of Tencent/openclaw-weixin): request headers, the
// business return codes, and the requests the bot makes. Pure over an injected `fetch` so tests need no network.

import { randomBytes } from "node:crypto";

/** iLink's fixed entry; a confirmed login may hand back another base URL (`baseurl`). */
export const ILINK_BASE = "https://ilinkai.weixin.qq.com";

/** The bot's credentials, as a confirmed QR login reports them. */
export type Credentials = { botToken: string; botId: string; userId: string; baseUrl: string };

/** A request's answer: its value, or the business code that refused it. */
export type ApiResult<T> = { ok: true; value: T } | { ok: false; code: number; message: string };

/** `MM.NN.PP` as the `0x00MMNNPP` the backend reads as `iLink-App-ClientVersion`. */
export function clientVersion(version: string): number {
	const parts = version.split(".").map((part) => Number.parseInt(part, 10));
	const [major = 0, minor = 0, patch = 0] = parts.map((part) => (Number.isFinite(part) ? part : 0));
	return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

/** The headers every application request carries; `X-WECHAT-UIN` is a fresh uint32 in base64. */
export function headers(version: string): Record<string, string> {
	const uin = (randomBytes(4).readUInt32BE(0) & 0xffffffff).toString(10);
	return {
		"Content-Type": "application/json",
		"iLink-App-Id": "bot",
		"iLink-App-ClientVersion": String(clientVersion(version)),
		"X-WECHAT-UIN": Buffer.from(uin, "utf8").toString("base64"),
	};
}

/**
 * A body's business result: `ret` when present, else `errcode`, else success. Not every endpoint carries one.
 */
export function parseRet(body: unknown): { ret: number; errmsg: string } {
	if (!body || typeof body !== "object") return { ret: 0, errmsg: "" };
	const record = body as Record<string, unknown>;
	const ret = record.ret ?? record.errcode;
	const errmsg = record.errmsg;
	return {
		ret: typeof ret === "number" ? ret : 0,
		errmsg: typeof errmsg === "string" ? errmsg : "",
	};
}
