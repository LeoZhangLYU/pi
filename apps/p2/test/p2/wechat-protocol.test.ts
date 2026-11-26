import assert from "node:assert/strict";
import { test } from "node:test";
import { clientVersion, headers, parseRet } from "../../plugins/wechat/protocol.ts";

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
