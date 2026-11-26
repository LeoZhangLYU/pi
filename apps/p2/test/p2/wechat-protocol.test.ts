import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clientVersion,
	fetchQrTicket,
	headers,
	ILINK_BASE,
	parseQrStatus,
	parseRet,
	qrStatusUrl,
	type Credentials,
} from "../../plugins/wechat/protocol.ts";

test("client version encodes MMNNPP", () => {
	assert.equal(clientVersion("3.0.0"), 0x00030000);
	assert.equal(clientVersion("2.4.8"), 0x00020408);
});

test("headers carry the ilink app id and a base64 uint32 uin", () => {
	const h = headers("3.0.0");
	assert.equal(h["iLink-App-Id"], "bot");
	assert.equal(h["iLink-App-ClientVersion"], String(0x00030000));
	const uin = Buffer.from(h["X-WECHAT-UIN"] ?? "", "base64").toString("utf8");
	assert.match(uin, /^\d+$/);
	assert(Number(uin) <= 0xffffffff);
});

test("parseRet reports success and business codes", () => {
	assert.deepEqual(parseRet({ ret: 0 }), { ret: 0, errmsg: "" });
	assert.deepEqual(parseRet({ ret: -14, errmsg: "token expired" }), { ret: -14, errmsg: "token expired" });
	assert.deepEqual(parseRet({ errcode: -14, errmsg: "x" }), { ret: -14, errmsg: "x" });
	assert.deepEqual(parseRet(null), { ret: 0, errmsg: "" });
});

test("qr ticket request posts bot_type=3 with an empty token list", async () => {
	let seen: { url: string; body: string } | undefined;
	const fake = (async (url: string, init?: RequestInit) => {
		seen = { url, body: String(init?.body) };
		return new Response(JSON.stringify({ qrcode: "abc", qrcode_img_content: "https://x/y.png" }), { status: 200 });
	}) as unknown as typeof fetch;
	const result = await fetchQrTicket(fake);
	assert.deepEqual(result, { ok: true, value: { qrcode: "abc", image: "https://x/y.png" } });
	assert.match(seen!.url, /\/ilink\/bot\/get_bot_qrcode\?bot_type=3$/);
	assert.deepEqual(JSON.parse(seen!.body), { local_token_list: [] });
});

test("qr status url appends an encoded verify_code only when a pin is given", () => {
	assert.equal(qrStatusUrl("a b"), `${ILINK_BASE}/ilink/bot/get_qrcode_status?qrcode=a%20b`);
	assert.equal(qrStatusUrl("a b", "1234"), `${ILINK_BASE}/ilink/bot/get_qrcode_status?qrcode=a%20b&verify_code=1234`);
});

test("parseQrStatus maps every documented status", () => {
	assert.equal(parseQrStatus({ status: "wait" }).status, "wait");
	assert.equal(parseQrStatus({ status: "need_verifycode" }).status, "need-verify-code");
	assert.equal(parseQrStatus({ status: "confirmed_but_need_verifycode" }).status, "need-verify-code");
	assert.equal(parseQrStatus({ status: "scaned_but_redirect", redirect_host: "h" }).status, "scaned-redirect");
	assert.equal(parseQrStatus({ status: "scaned_but_redirect", redirect_host: "h" }).redirectHost, "h");
	assert.equal(parseQrStatus({ status: "binded_redirect" }).status, "binded-redirect");
	assert.equal(parseQrStatus({ status: "verify_code_blocked" }).status, "verify-code-blocked");
	assert.equal(parseQrStatus({}).status, "wait");
	const confirmed = parseQrStatus({
		status: "confirmed",
		bot_token: "t",
		ilink_bot_id: "b",
		ilink_user_id: "u",
		baseurl: "https://api",
	});
	assert.equal(confirmed.status, "confirmed");
	assert.deepEqual(confirmed.credentials, {
		botToken: "t",
		botId: "b",
		userId: "u",
		baseUrl: "https://api",
	} satisfies Credentials);
});
