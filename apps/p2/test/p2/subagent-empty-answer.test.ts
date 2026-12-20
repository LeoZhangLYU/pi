import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-durable";
import { agentMessage, BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents, TeamWork } from "../../plugins/subagents/contract.ts";
import { MessageTrace } from "../../plugins/trace/contract.ts";
import { type Fixture, hire, holdIn, poll, startFixture, textsOf, until } from "./helpers.ts";

describe("团队成员只补交结果，不重做委派", () => {
	let fixture: Fixture;
	const root = mkdtempSync(join(tmpdir(), "p2-empty-answer-"));
	const log = join(root, "requests.jsonl");
	before(async () => {
		fixture = await startFixture({ workerEnv: { P2_FAKE_REQUESTS: log } });
		writeFileSync(join(fixture.workspace, "fixture.txt"), "unique-read-result");
	});
	after(async () => {
		await fixture?.close();
		rmSync(root, { recursive: true, force: true });
	});

	async function setup(role: "manager" | "executor") {
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const agents = await holdIn(owner, Subagents, {}, "reader");
		const { id: session } = await sessions.create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT);
		const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		const work = await holdIn(owner, TeamWork, { session }, "reader");
		const name = "helper";
		const member = await hire(chat, agents, session, { name, role, tools: ["read", "write"] });
		const child = await holdIn(owner, Chat, { session, conversation: member.conversationId }, "participant");
		const reports = (view: ConversationView | null | undefined) =>
			(view?.entries ?? []).flatMap((entry) => {
				const message = agentMessage(entry.kind, entry.data);
				return message?.from.name === name ? [message] : [];
			});
		const offset = readFileSync(log, "utf8").length;
		const requests = () =>
			readFileSync(log, "utf8")
				.slice(offset)
				.split("\n")
				.filter((line) => line.includes("[补交结果]"));
		const send = (message: string) =>
			chat.send(
				{
					text: `subagent ${JSON.stringify({ action: "send", name, message })}`,
					requestId: message,
				},
				BACKGROUND_CONTEXT,
			);
		const finish = async (message: string) => {
			const rows = await until(
				work.delegations,
				(value) =>
					value?.some((row) => row.to === name && row.text === message && row.endedAt !== undefined) === true,
			);
			const matches = rows!.filter((row) => row.to === name && row.text === message);
			assert.equal(matches.length, 1);
			return matches[0]!;
		};
		return { owner, chat, child, reports, requests, send, finish, agents, session, work };
	}

	for (const role of ["executor", "manager"] as const) {
		it(`${role} 在原任务内补交一次并只上报该结果`, async () => {
			const { chat, child, reports, requests, send, finish } = await setup(role);
			const message = role === "executor" ? "empty-result read" : "empty-result whitespace";
			await send(message);
			const row = await finish(message);
			assert.equal(row.status, "done");
			assert.equal(row.result, `Result: ${message}`);
			const view = await until(chat.view, (view) => reports(view).length > 0);
			assert.deepEqual(
				reports(view).map((report) => [report.intent, report.text]),
				[["answered", row.result]],
			);
			await until(child.view, (view) => textsOf(view).includes(`Result: ${message}`));
			assert.equal(requests().length, 1);
			if (role === "executor") {
				assert.match(requests()[0]!, /unique-read-result/);
				assert.equal(
					child.view.value?.entries.flatMap((entry) => entry.model ?? []).filter((m) => m.role === "toolResult")
						.length,
					1,
				);
			}
		});

		it(`${role} 再次为空时只通知一次失败`, async () => {
			const { chat, reports, requests, send, finish } = await setup(role);
			await send("empty-result twice");
			const row = await finish("empty-result twice");
			assert.equal(row.status, "failed");
			assert.equal(requests().length, 1);
			const view = await until(chat.view, (view) => reports(view).length > 0);
			assert.deepEqual(
				reports(view).map((report) => report.intent),
				["failed"],
			);
			assert.match(reports(view)[0]!.text, /no text|empty answer/i);
		});
	}

	it("管理者补交失败不能被下属晚到的报告覆盖", async () => {
		const { chat, agents, session, work, send, finish, reports, requests } = await setup("manager");
		await hire(chat, agents, session, { name: "runner", manager: "helper", tools: ["bash"] });
		await send("empty-result delegate");
		await until(
			work.delegations,
			(rows) => rows?.some((row) => row.to === "helper" && row.status === "waiting") === true,
		);
		await until(
			work.delegations,
			(rows) => rows?.some((row) => row.to === "runner" && row.status === "done") === true,
		);
		const row = await finish("empty-result delegate");
		assert.equal(row.status, "failed");
		assert.match(row.result ?? "", /no text/i);
		const view = await until(chat.view, (view) => reports(view).length > 0);
		assert.deepEqual(
			reports(view).map((report) => report.intent),
			["failed"],
		);
		assert.equal(requests().length, 1);
	});

	it("主会话只标记对应成员的补交，并区分无文本的最终回答", async () => {
		const { owner, session, chat, send, finish } = await setup("executor");
		const trace = await holdIn(owner, MessageTrace, { session, conversation: 1 }, "owner");
		for (const message of ["empty-result read", "hello"]) {
			await send(message);
			const result = await finish(message);
			const view = await until(
				chat.view,
				(next) =>
					next?.entries.some((entry) => agentMessage(entry.kind, entry.data)?.text === result.result) === true,
			);
			const report = view?.entries.find((entry) => agentMessage(entry.kind, entry.data)?.text === result.result);
			assert.ok(report);
			const linked = await trace.lookup({ entry: report.id }, BACKGROUND_CONTEXT);
			const source = linked?.inputs.find((input) => input.entry === report.id);
			assert.equal(source?.reportedFinalize, message === "empty-result read");
			if (message === "empty-result read") {
				assert.equal(source.prior?.output, 0);
				assert.equal(source.prior?.fallback, false);
			} else assert.equal(source.prior, undefined);
		}
		await chat.send({ text: "empty-result main", requestId: "trace-empty" }, BACKGROUND_CONTEXT);
		const view = await until(
			chat.view,
			(next) =>
				next?.entries.some((entry) =>
					entry.model?.some((m) => m.role === "assistant" && m.stopReason === "stop" && m.content.length === 0),
				) === true,
		);
		const input = view?.entries.findLast((entry) => entry.model?.[0]?.role === "user");
		assert.ok(input);
		assert.equal((await trace.lookup({ entry: input.id }, BACKGROUND_CONTEXT))?.emptyAnswer, true);
	});

	it("主会话空回答和成员正常回复都不触发补交", async () => {
		const { chat, requests, send, finish } = await setup("executor");
		await chat.send({ text: "empty-result main", requestId: "empty-main" }, BACKGROUND_CONTEXT);
		await until(
			chat.view,
			(view) =>
				view?.entries.some((entry) =>
					entry.model?.some(
						(message) =>
							message.role === "assistant" && message.stopReason === "stop" && message.content.length === 0,
					),
				) === true,
		);
		await send("hello");
		assert.equal((await finish("hello")).result, "Echo: hello");
		assert.equal(requests().length, 0);
	});

	it("补交时即使模型强行调用已授权工具也不执行", async () => {
		const { requests, send, finish } = await setup("executor");
		await send("empty-result tool");
		assert.equal((await finish("empty-result tool")).status, "failed");
		assert.equal(requests().length, 1);
		assert.equal(existsSync(join(fixture.workspace, "created.txt")), false);
	});

	it("停止会取消正在进行的补交", async () => {
		const { child, requests, send, finish } = await setup("manager");
		await send("empty-result slow");
		await poll(() => requests().length > 0, 10_000, "补交开始");
		await child.stop(BACKGROUND_CONTEXT);
		assert.equal((await finish("empty-result slow")).status, "stopped");
		assert.equal(requests().length, 1);
	});
});
