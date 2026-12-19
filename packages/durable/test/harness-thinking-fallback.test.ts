import { fauxAssistantMessage, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { allEntries, chatSetup, openChat, waitFor } from "./chat-support.ts";
import { addTool, tool } from "./harness-support.ts";
import { ControlledStorage, context } from "./session-support.ts";

const modelId = "deepseek-v4.1-flash";
const rejection = "The `content[].thinking` in the thinking mode must be passed back to the API.";

function setupGateway(id = modelId, api = "anthropic-messages") {
	const setup = chatSetup({ api, models: [{ id, reasoning: true }] });
	setup.settings.retry = { maxRetries: 3, baseDelayMs: 1 };
	return setup;
}

function reply(
	block: { type: "tool_use"; id: string; name: string; input: object } | { type: "text"; text: string },
	thinking?: string,
) {
	const index = thinking === undefined ? 0 : 1;
	const events = [
		{
			type: "message_start",
			message: { id: "msg_test", model: modelId, usage: { input_tokens: 10, output_tokens: 0 } },
		},
		...(thinking === undefined
			? []
			: [
					{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking, signature: "" } },
					{ type: "content_block_stop", index: 0 },
				]),
		{ type: "content_block_start", index, content_block: block },
		{ type: "content_block_stop", index },
		{
			type: "message_delta",
			delta: { stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn" },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("DeepSeek 思考块回传错误", () => {
	it.each([
		{ name: "工具调用缺少思考块", thinking: undefined },
		{ name: "工具调用带无签名思考块", thinking: "plan" },
	])("$name：仅最后一次重试关闭思考，保留工具结果且下一轮恢复", async ({ thinking }) => {
		const setup = setupGateway();
		let runs = 0;
		addTool(setup.registry, {
			...tool("work"),
			execute: async () => {
				runs++;
				return { output: [{ type: "text", text: "saved" }] };
			},
		});
		const bodies: { thinking?: { type: string }; messages: { role: string; content: unknown }[] }[] = [];
		vi.spyOn(setup.models, "streamSimple").mockImplementation((model, request, options) =>
			streamSimple(
				{
					...model,
					api: "anthropic-messages",
					compat: { allowEmptySignature: true },
					baseUrl: "http://127.0.0.1:9",
				},
				normalizeContext(request),
				{
					...options,
					apiKey: "test-key",
					fetch: async (_url, init) => {
						const body: (typeof bodies)[number] = JSON.parse(String(init?.body));
						bodies.push(body);
						if (bodies.length === 1)
							return reply({ type: "tool_use", id: "work_1", name: "work", input: {} }, thinking);
						if (bodies.length <= 5 && body.thinking?.type !== "disabled") {
							return Response.json(
								{ type: "error", error: { type: "upstream_error", message: rejection } },
								{ status: 400 },
							);
						}
						return reply({ type: "text", text: "ok" });
					},
				},
			),
		);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await root.configure({ model: { provider: "faux", modelId }, thinkingLevel: "medium" }, context);
			const first = await root.submit({ type: "input", content: "work" }, context);
			const result = await first.wait(context);
			expect(bodies.map((body) => body.thinking?.type)).toEqual([
				"enabled",
				"enabled",
				"enabled",
				"enabled",
				"disabled",
			]);
			expect(result).toMatchObject({ status: "done" });
			const next = await root.submit({ type: "input", content: "next" }, context);
			expect(await next.wait(context)).toMatchObject({ status: "done" });
			expect(runs).toBe(1);
			expect(bodies).toHaveLength(6);
			expect(bodies[5]!.thinking?.type).toBe("enabled");
			expect(bodies[4]!.messages).toEqual(bodies[1]!.messages);
			expect(bodies[4]!.messages.at(-2)).toMatchObject({
				role: "assistant",
				content: [
					...(thinking === undefined ? [] : [{ type: "thinking", thinking: "plan", signature: "" }]),
					{ type: "tool_use", id: "work_1" },
				],
			});
			expect(bodies[4]!.messages.at(-1)).toMatchObject({
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "work_1" }],
			});
			expect(JSON.stringify(bodies[4]!.messages)).toContain("saved");
			const answers = (await allEntries(root))
				.flatMap((e) => e.model ?? [])
				.filter((m) => m.role === "assistant" && m.stopReason === "stop");
			expect(answers).toMatchObject([
				{ thinkingLevel: "off", diagnostics: [{ type: "thinking_replay_fallback" }] },
				{ thinkingLevel: "medium" },
			]);
		} finally {
			await harness.close(context);
		}
	});

	it.each([
		{ name: "原模型保留待执行的降级", nextModel: modelId, level: "off" },
		{ name: "换模型不继承旧模型的降级", nextModel: "deepseek-other", level: "medium" },
	])("退避期间重启：$name", async ({ nextModel, level }) => {
		const setup = chatSetup({
			api: "anthropic-messages",
			models: [
				{ id: modelId, reasoning: true },
				{ id: "deepseek-other", reasoning: true },
			],
		});
		setup.settings.retry = { maxRetries: 1, baseDelayMs: 60_000 };
		setup.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: `400 ${rejection}` }),
			fauxAssistantMessage("recovered"),
		]);
		const storage = new ControlledStorage();
		const { harness, root } = await openChat(storage, setup);
		await root.configure({ model: { provider: "faux", modelId }, thinkingLevel: "medium" }, context);
		const submission = await root.submit({ type: "input", content: "hello" }, context);
		await waitFor(async () => (await harness.snapshot(LiveDoc, root.id, context))?.generation?.retry !== undefined);
		if (nextModel !== modelId) await root.configure({ model: { provider: "faux", modelId: nextModel } }, context);
		await harness.close(context);
		setup.now = () => Date.now() + 120_000;
		const reopened = await openChat(storage.reopen(), setup);
		try {
			reopened.harness.resume();
			const original = await reopened.harness.submission(submission.id, context);
			expect(await original!.wait(context)).toMatchObject({ status: "done" });
			expect((await allEntries(reopened.root)).at(-1)?.model?.[0]).toMatchObject({
				model: nextModel,
				thinkingLevel: level,
			});
			expect(setup.faux.state.callCount).toBe(2);
		} finally {
			await reopened.harness.close(context);
		}
	});

	it.each([
		{ name: "降级后仍被拒绝", expected: ["medium", undefined] },
		{ name: "非 400 的相似错误", error: `503 ${rejection}`, expected: ["medium", "medium"] },
		{
			name: "另一种协议的字段",
			error: "400 The `reasoning_content` in the thinking mode must be passed back to the API.",
			expected: ["medium", "medium"],
		},
		{ name: "其他模型", id: "unrelated", expected: ["medium", "medium"] },
		{ name: "其他协议", api: "openai-completions", expected: ["medium", "medium"] },
		{ name: "普通上游错误", error: "503 unavailable", expected: ["medium", "medium"] },
		{ name: "思考预算错误", error: "400 thinking budget_tokens too small", expected: ["medium"] },
		{ name: "禁止关闭思考", required: true, expected: ["medium", "medium"] },
		{ name: "已关闭思考", off: true, expected: [undefined, undefined] },
		{ name: "禁用重试", disabled: true, expected: ["medium"] },
		{ name: "重试上限为零", zero: true, expected: ["medium"] },
	])("$name：不超出配置的重试次数", async ({ id = modelId, api, error, required, off, disabled, zero, expected }) => {
		const setup = setupGateway(id, api);
		if (required) setup.faux.getModel().thinkingLevelMap = { off: null };
		setup.settings.retry = { enabled: !disabled, maxRetries: zero ? 0 : 1, baseDelayMs: 1 };
		const seen: (string | undefined)[] = [];
		const reject = (_request: unknown, options?: SimpleStreamOptions) => {
			seen.push(options?.reasoning);
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: error ?? `400 ${rejection}` });
		};
		setup.faux.setResponses([reject, reject, reject]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await root.configure(
				{ model: { provider: "faux", modelId: id }, thinkingLevel: off ? "off" : "medium" },
				context,
			);
			const submission = await root.submit({ type: "input", content: "hello" }, context);
			expect(await submission.wait(context)).toMatchObject({
				status: "unanswered",
				reason: "model_error",
				detail: error ?? `400 ${rejection}`,
			});
			expect(seen).toEqual(expected);
		} finally {
			await harness.close(context);
		}
	});
});
