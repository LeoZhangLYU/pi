import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, whenLive } from "@p2/app/v1";
import { Hosts } from "@p2/app/v1/server";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents, TeamWork } from "../../plugins/subagents/contract.ts";
import { type Change, Quests } from "../../plugins/trace/quests.ts";
import traceWorker from "../../plugins/trace/worker.ts";
import { Session } from "../../src/runtime/chord.ts";
import { expectChord, hire, holdIn, startFixture, testHost, until } from "./helpers.ts";

test("Quest 跨设备同步、隔离会话、拒绝陈旧版本和伪造委派，修改状态不改变真实委派", { timeout: 35000 }, async (t) => {
	const f = await startFixture();
	t.after(() => f.close());
	const a = f.browser(),
		b = f.browser();
	const sessions = await holdIn(a, Sessions, {}, "owner");
	const make = () => sessions.create({ cwd: f.workspace }, ctx);
	const { id: session, main } = await make();
	const chat = await holdIn(a, Chat, { session, conversation: main }, "participant");
	const children = await holdIn(a, Subagents, {}, "reader");
	await hire(chat, children, session, { name: "worker", message: "secret" });
	const team = await holdIn(a, TeamWork, { session }, "reader");
	const work = await until(team.delegations, (rows) => !!rows?.some((d) => d.to === "worker" && d.status === "done"));
	const id = work!.find((d) => d.to === "worker")!.id;
	const first = await holdIn(a, Quests, { session }, "owner");
	const second = await holdIn(b, Quests, { session }, "owner");
	const create: Change = {
		requestId: crypto.randomUUID(),
		title: "  Release  ",
		notes: "check",
		lane: "todo",
		links: [id],
	};
	await assert.rejects(first.save({ ...create, title: "  " }, ctx));
	await assert.rejects(first.save({ ...create, links: [9999] }, ctx));
	const key = await first.save(create, ctx);
	const value = await until(second.cards, (rows) => rows?.length === 1);
	assert.equal(value?.[0]?.title, "Release");
	assert.doesNotMatch(JSON.stringify(value), /secret/);
	const edit = { id: key, revision: 1 };
	await second.save({ ...create, lane: "doing", edit }, ctx);
	await assert.rejects(first.save({ ...create, lane: "done", edit }, ctx));
	const updated = await until(first.cards, (rows) => rows?.[0]?.revision === 2);
	assert.equal(updated?.[0]?.lane, "doing");
	const other = await holdIn(a, Quests, { session: (await make()).id }, "owner");
	assert.deepEqual(other.cards.value, []);
	assert.equal(team.delegations.value?.find((d) => d.id === id)?.status, "done");
	await f.server.host.root(async (context) => (await context.get(Hosts, {})).stop({ session }, context), ctx);
	const reopened = await holdIn(f.browser(), Quests, { session }, "owner");
	assert.deepEqual(reopened.cards.value, updated);
	assert.equal(await reopened.save(create, ctx), key);
	assert.deepEqual(reopened.cards.value, updated);
});
test("非 Owner 无法读取或修改 Quest", async (t) => {
	const f = await testHost({ address: Session({ id: "sample" }), kind: "worker", facets: [traceWorker] });
	t.after(() => f.close());
	const client = f.client({ kind: "server" });
	await expectChord(whenLive(client.hold(Quests, { session: "sample" }, ctx)), "forbidden");
});
