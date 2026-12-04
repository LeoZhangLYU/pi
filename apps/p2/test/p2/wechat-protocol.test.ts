import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type Credentials,
	clientVersion,
	fetchQrTicket,
	getUpdates,
	headers,
	ILINK_BASE,
	isTokenExpired,
	parseQrStatus,
	parseRet,
	qrStatusUrl,
	sendText,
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
	// An empty `ilink_user_id` names nobody: trusted as a login it would make the owner filter match unsent senders.
	assert.equal(
		parseQrStatus({ status: "confirmed", bot_token: "t", ilink_bot_id: "b", ilink_user_id: "", baseurl: "u" }).status,
		"wait",
	);
});

const creds: Credentials = { botToken: "t", botId: "b", userId: "me", baseUrl: "https://api" };

test("getUpdates sends the cursor and returns messages with texts", async () => {
	const fake = (async (_url: string, init?: RequestInit) => {
		assert.equal(JSON.parse(String(init?.body)).get_updates_buf, "cur");
		return new Response(
			JSON.stringify({
				ret: 0,
				get_updates_buf: "next",
				msgs: [
					{
						seq: 1,
						message_id: 11,
						from_user_id: "u1",
						message_type: 1,
						context_token: "ctx",
						item_list: [{ type: 1, text_item: { text: "你好" } }],
					},
					{
						seq: 2,
						message_id: 12,
						from_user_id: "u1",
						message_type: 1,
						item_list: [{ type: 1, text_item: { text: "" } }],
					},
					{
						seq: 3,
						message_id: 13,
						from_user_id: "bot",
						message_type: 2,
						item_list: [{ type: 1, text_item: { text: "hi" } }],
					},
				],
			}),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;
	const r = await getUpdates(fake, creds, "cur", new AbortController().signal);
	assert(r.ok);
	if (!r.ok) return;
	assert.equal(r.value.buf, "next");
	// Empty text and the bot's own messages are not user input.
	assert.deepEqual(
		r.value.updates.map((u) => u.messageId),
		[11],
	);
	assert.equal(r.value.updates[0]?.text, "你好");
	assert.equal(r.value.updates[0]?.contextToken, "ctx");
});

test("a -14 reply is reported as token expiry", async () => {
	const fake = (async () => new Response(JSON.stringify({ ret: -14 }), { status: 200 })) as unknown as typeof fetch;
	const r = await getUpdates(fake, creds, "", new AbortController().signal);
	assert.deepEqual(r, { ok: false, code: -14, message: "" });
	assert(isTokenExpired(-14));
	assert(!isTokenExpired(-1));
});

test("sendText posts a bot message carrying the context token", async () => {
	let body: Record<string, Record<string, unknown>> = {};
	const fake = (async (_u: string, init?: RequestInit) => {
		body = JSON.parse(String(init?.body));
		return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
	}) as unknown as typeof fetch;
	const r = await sendText(fake, creds, "u1", "收到", "ctx");
	assert(r.ok);
	assert.equal(body.msg.to_user_id, "u1");
	assert.equal(body.msg.context_token, "ctx");
	assert.equal(body.msg.message_type, 2);
	assert.equal(body.msg.message_state, 2);
	assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: "收到" } }]);
	assert(typeof body.msg.client_id === "string" && (body.msg.client_id as string).length > 0);
});
