// The Weixin backend's HTTP protocol (docs/protocol_zh_CN.md of Tencent/openclaw-weixin): request headers, the
// business return codes, and the requests the bot makes. Pure over an injected `fetch` so tests need no network.

import { randomBytes } from "node:crypto";

/** iLink's fixed entry; a confirmed login may hand back another base URL (`baseurl`). */
export const ILINK_BASE = "https://ilinkai.weixin.qq.com";

/** The plugin version the backend reads in `base_info.channel_version` and `iLink-App-ClientVersion`. */
export const VERSION = "3.0.0";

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
	const uin = (randomBytes(4).readUInt32BE(0) >>> 0).toString(10);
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

/** A binding QR code: `qrcode` is what the status poll takes, `image` what the page shows. */
export type QrTicket = { qrcode: string; image: string };

/** A binding QR code for this bot (an empty `local_token_list`: no stored tokens to reuse). */
export async function fetchQrTicket(fetchImpl: typeof fetch): Promise<ApiResult<QrTicket>> {
	try {
		const response = await fetchImpl(`${ILINK_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`, {
			method: "POST",
			headers: headers(VERSION),
			body: JSON.stringify({ local_token_list: [] }),
		});
		if (!response.ok) return { ok: false, code: response.status, message: `HTTP ${response.status}` };
		const body: unknown = await response.json();
		const ret = parseRet(body);
		if (ret.ret !== 0) return { ok: false, code: ret.ret, message: ret.errmsg };
		const record = (body ?? {}) as Record<string, unknown>;
		const qrcode = record.qrcode;
		const image = record.qrcode_img_content;
		if (typeof qrcode !== "string" || typeof image !== "string" || !qrcode)
			return { ok: false, code: -1, message: "Malformed QR ticket" };
		return { ok: true, value: { qrcode, image } };
	} catch (error) {
		return { ok: false, code: -1, message: error instanceof Error ? error.message : "Request failed" };
	}
}

/** A binding's state; `confirmed` carries the credentials, `scaned-redirect` the host to poll next. */
export type QrStatus = {
	status:
		| "wait"
		| "scaned"
		| "confirmed"
		| "expired"
		| "need-verify-code"
		| "verify-code-blocked"
		| "scaned-redirect"
		| "binded-redirect";
	credentials?: Credentials;
	redirectHost?: string;
};

/** The status URL for `qrcode`; `pin` is the number Weixin showed on the phone, once it asked for one. */
export function qrStatusUrl(qrcode: string, pin?: string): string {
	const query = `qrcode=${encodeURIComponent(qrcode)}${pin === undefined ? "" : `&verify_code=${encodeURIComponent(pin)}`}`;
	return `${ILINK_BASE}/ilink/bot/get_qrcode_status?${query}`;
}

/** The backend's status string as this module's: unknown strings wait, as a failed poll does. */
export function parseQrStatus(body: unknown): QrStatus {
	const record = (body ?? {}) as Record<string, unknown>;
	const status = typeof record.status === "string" ? record.status : "";
	if (status.includes("need_verifycode")) return { status: "need-verify-code" };
	if (status === "scaned") return { status: "scaned" };
	if (status === "expired") return { status: "expired" };
	if (status === "verify_code_blocked") return { status: "verify-code-blocked" };
	if (status === "binded_redirect") return { status: "binded-redirect" };
	if (status === "scaned_but_redirect")
		return {
			status: "scaned-redirect",
			...(typeof record.redirect_host === "string" ? { redirectHost: record.redirect_host } : {}),
		};
	if (status === "confirmed") {
		const botToken = record.bot_token;
		const botId = record.ilink_bot_id;
		const userId = record.ilink_user_id;
		const baseUrl = record.baseurl;
		// A confirmation without its four fields is retried, not trusted: the login needs all of them.
		if (
			typeof botToken === "string" &&
			typeof botId === "string" &&
			typeof userId === "string" &&
			typeof baseUrl === "string"
		)
			return { status: "confirmed", credentials: { botToken, botId, userId, baseUrl } };
	}
	return { status: "wait" };
}
