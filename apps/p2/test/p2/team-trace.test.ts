import assert from "node:assert/strict";
import { test } from "node:test";
import { agentMessage, BACKGROUND_CONTEXT as ctx, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents, TeamWork } from "../../plugins/subagents/contract.ts";
import { TeamTrace } from "../../plugins/trace/contract.ts";
import { TeamPulse } from "../../plugins/trace/operations.ts";
import traceWorker from "../../plugins/trace/worker.ts";
import { Session } from "../../src/runtime/chord.ts";
import { expectChord, hire, holdIn, startFixture, testHost, until } from "./helpers.ts";

test("主会话到管理者和执行者再到报告，只追踪真实委派，不串入其他任务", { timeout: 45000 }, async (t) => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main: conversation } = await sessions.create({ cwd: fixture.workspace }, ctx);
	const chat = await holdIn(owner, Chat, { session, conversation }, "participant");
	const agents = await holdIn(owner, Subagents, {}, "reader");
	const work = await holdIn(owner, TeamWork, { session }, "reader");
	const manager = await hire(chat, agents, session, { name: "lead", role: "manager" });
	const runner = await hire(chat, agents, session, { name: "runner", manager: "lead" });
	const message = `delegate ${JSON.stringify({ action: "send", name: "runner", message: "empty-result whitespace" })}`;
	const text = `subagent ${JSON.stringify({ action: "send", name: "lead", message })}`;
	await chat.send({ text, requestId: "private-request" }, ctx);
	await until(work.delegations, (rows) => !!rows?.some((w) => w.to === "lead" && w.status === "done"));
	const view = await until(
		chat.view,
		(v) => !!v?.entries.some((e) => agentMessage(e.kind, e.data)?.from.name === "lead"),
	);
	const input = view?.entries.find(
		(e) =>
			e.model?.[0]?.role === "user" &&
			JSON.stringify(e.model).includes("empty-result whitespace") &&
			!agentMessage(e.kind, e.data),
	);
	const report = view?.entries.find((e) => agentMessage(e.kind, e.data)?.from.name === "lead");
	assert.ok(input && report);
	const ref = await holdIn(owner, TeamTrace, { session, conversation }, "owner");
	const result = await ref.lookup({ entry: input.id }, ctx);
	assert.ok(result);
	const sent = result.hops.filter((h) => h.via === "dispatch");
	assert.deepEqual(
		sent.map((h) => [h.name, h.conversation]),
		[
			["lead", manager.conversationId],
			["runner", runner.conversationId],
		],
	);
	assert.equal(sent[1]?.finalize, true);
	assert.ok(sent[1]?.tokens);
	assert.ok(result.hops.some((h) => h.via === "report" && h.entry === report.id));
	assert.ok(
		result.hops.some((h) => h.via === "report" && h.conversation === manager.conversationId && h.name === "runner"),
		"执行者向管理者的报告缺失",
	);
	assert.doesNotMatch(JSON.stringify(result), /empty-result|private-request|staff|Echo:/);
	const backwards = await ref.lookup({ entry: report.id }, ctx);
	assert.ok(backwards?.hops.some((h) => h.via === "source" && h.conversation === manager.conversationId));
	const wrong = await holdIn(owner, TeamTrace, { session, conversation: runner.conversationId }, "owner");
	assert.equal(await wrong.lookup({ entry: input.id }, ctx), null);
});
for (const scenario of ["嵌套委派", "共享回答", "管理者补交失败"]) {
	test(`任务链保留${scenario}的原始派工和回报`, { timeout: 35000 }, async (t) => {
		const f = await startFixture();
		t.after(() => f.close());
		const owner = f.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main: conversation } = await sessions.create({ cwd: f.workspace }, ctx);
		const chat = await holdIn(owner, Chat, { session, conversation }, "participant");
		const agents = await holdIn(owner, Subagents, {}, "reader");
		const name = "member";
		const failed = scenario === "管理者补交失败";
		const member = await hire(chat, agents, session, { name, role: failed ? "manager" : "executor" });
		const child = await holdIn(owner, Chat, { session, conversation: member.conversationId }, "participant");
		const ref = await holdIn(owner, TeamTrace, { session, conversation }, "owner");
		const mark = chat.view.value!.entries.at(-1)!.id;
		const send = (message: string, steer = false) => {
			const args = JSON.stringify({ action: "send", name, message, steer });
			return chat.send(
				{
					text: scenario === "嵌套委派" ? `codemode return await tools.subagent(${args})` : `subagent ${args}`,
					requestId: message,
				},
				ctx,
			);
		};
		await send(failed ? "empty-result twice" : scenario === "共享回答" ? "slow-tool" : "nested work");
		if (scenario === "共享回答") {
			await until(child.view, (v) => !!v?.entries.length);
			await until(chat.view, (v) => !(v?.docs["pi.live"] as { run?: unknown } | undefined)?.run);
			await send("steered piece", true);
		}
		const view = await until(
			chat.view,
			(v) => !!v?.entries.some((e) => agentMessage(e.kind, e.data)?.from.name === name),
		);
		const reports = view!.entries.filter((e) => agentMessage(e.kind, e.data)?.from.name === name);
		assert.equal(reports.length, 1);
		const inputs = view!.entries.filter(
			(e) => e.id > mark && e.model?.[0]?.role === "user" && !agentMessage(e.kind, e.data),
		);
		assert.equal(inputs.length, scenario === "共享回答" ? 2 : 1);
		for (const input of inputs) {
			const result = await ref.lookup({ entry: input.id }, ctx);
			assert.ok(result);
			const dispatch = result.hops.find((h) => h.via === "dispatch" && h.conversation === member.conversationId);
			assert.ok(dispatch, "找不到委派");
			assert.ok(
				result?.hops.some((h) => h.via === "report" && h.entry === reports[0]!.id),
				"找不到回报",
			);
			if (failed) {
				assert.equal(dispatch.finalize, true);
				assert.equal(dispatch.errors, 1);
				assert.equal(dispatch.models, 2);
				assert.equal(result.partial, true);
				assert.ok(result.unpriced);
			}
		}
	});
}

test("非 Owner 不能激活团队追踪和实时快照", async (t) => {
	const f = await testHost({ address: Session({ id: "sample" }), kind: "worker", facets: [traceWorker] });
	t.after(() => f.close());
	const client = f.client({ kind: "server" });
	await expectChord(whenLive(client.hold(TeamPulse, { session: "sample" }, ctx)), "forbidden");
	await expectChord(whenLive(client.hold(TeamTrace, { session: "sample", conversation: 1 }, ctx)), "forbidden");
});
