import { fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { getDeclaredTools } from "@earendil-works/pi-ai/utils/transcript";
import { GenerationTask, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { allEntries, chatSetup, openChat, textOf, unanswered } from "./chat-support.ts";
import { addHooks, addTool, tool } from "./harness-support.ts";
import { ControlledStorage, context } from "./session-support.ts";

const empty = () => fauxAssistantMessage([]);
const done = () => fauxAssistantMessage([fauxText("summary")]);

describe("一次性纯文本补交", () => {
	it("使用原上下文，不执行或暴露工具，不合并排队输入，也不改变下一轮授权", async () => {
		const setup = chatSetup();
		addTool(setup.registry, tool("work"));
		const seen: Message[][] = [];
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		let yields = 0;
		addHooks(setup.registry, GenerationTask, {
			onYield: async () => {
				if (++yields !== 1) return undefined;
				await root.submit({ type: "input", content: "next", whenBusy: "followUp" }, context);
				return { finalize: "report only" };
			},
		});
		setup.faux.setResponses([
			empty(),
			({ messages }) => {
				seen.push([...messages]);
				return done();
			},
			({ messages }) => {
				seen.push([...messages]);
				return fauxAssistantMessage([fauxText("second")]);
			},
		]);
		const submission = await root.submit({ type: "input", content: "first" }, context);
		const settled = await submission.wait(context);
		await root.waitForIdle(context);
		const entries = await allEntries(root);
		expect(settled).toMatchObject({
			status: "done",
			answer: entries.find((entry) => textOf(entry.model?.[0]) === "summary")?.id,
		});
		expect(seen).toHaveLength(2);
		expect(seen[0]!.map(textOf).filter(Boolean)).toEqual(["first", "report only"]);
		expect(getDeclaredTools(seen[0]!)).toEqual([]);
		expect(getDeclaredTools(seen[1]!).map((t) => t.name)).toEqual(["work"]);
		expect(seen[1]!.map(textOf).filter(Boolean)).toEqual(["first", "summary", "next"]);
		expect(yields).toBe(2);
		await harness.close(context);
	});

	it("补交被关闭打断后重开也不再次请求", async () => {
		const setup = chatSetup();
		const storage = new ControlledStorage();
		const pending = unanswered();
		addHooks(setup.registry, GenerationTask, { onYield: () => ({ finalize: "report only" }) });
		setup.faux.setResponses([empty(), pending.step, done()]);
		const { harness, root } = await openChat(storage, setup);
		const { id } = await root.submit({ type: "input", content: "work" }, context);
		await pending.reached;
		await harness.close(context);
		const reopened = await openChat(storage.reopen(), setup);
		const submission = await reopened.harness.submission(id, context);
		expect(await submission!.wait(context)).toMatchObject({
			status: "unanswered",
			detail: expect.stringContaining("interrupted"),
		});
		expect(setup.faux.state.callCount).toBe(2);
		await reopened.harness.close(context);
	});

	it("补交夹带工具调用时，即使同时返回文本和 stop 也拒绝执行或上报成功", async () => {
		const setup = chatSetup();
		let runs = 0;
		addTool(setup.registry, {
			...tool("work"),
			execute: async () => {
				runs++;
				return {};
			},
		});
		addHooks(setup.registry, GenerationTask, { onYield: () => ({ finalize: "report only" }) });
		setup.faux.setResponses([empty(), fauxAssistantMessage([fauxText("fake"), fauxToolCall("work", {})])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const submission = await root.submit({ type: "input", content: "work" }, context);
		expect(await submission.wait(context)).toMatchObject({
			status: "unanswered",
			detail: expect.stringMatching(/tool/i),
		});
		expect(runs).toBe(0);
		expect(setup.faux.state.callCount).toBe(2);
		await harness.close(context);
	});
});
