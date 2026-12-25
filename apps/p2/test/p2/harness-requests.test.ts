// The Harness's `Models` proxy remembers each generation request by its terminal message (`HarnessParts.requestOf`):
// the message `afterResponse` hooks get must be the object `streamSimple().result()` resolved with. If Durable ever
// copied it, cache warming would stop (rather than warm the wrong request); this test makes that visible.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type AssistantMessage, getDeclaredTools, type Message, normalizeContext } from "@earendil-works/pi-ai";
import { defineExtension, type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { obj } from "@earendil-works/pi-schema";
import { BACKGROUND_CONTEXT, whenLive } from "@p2/app/v1";
import type { P2Tool } from "@p2/app/v1/worker";
import { createP2Models } from "../../plugins/models/models.ts";
import { textStatsTool } from "../../plugins/system-team/text-stats.ts";
import { createHost, defineFacet, Session } from "../../src/runtime/chord.ts";
import { Extensions } from "../../src/runtime/durable.ts";
import { openHostStore, sessionDirectory } from "../../src/runtime/host-dirs.ts";
import { HOST } from "../../src/runtime/principals.ts";
import { isolationConfig } from "../../src/runtime/system-execution.ts";
import {
	HarnessConfig,
	HarnessHost,
	HarnessNative,
	type HarnessParts,
	Liveness,
	type ModelRequest,
	SessionLocation,
	type WorkerInit,
	workerCore,
} from "../../src/runtime/worker.ts";
import { APP } from "./helpers.ts";
import { localFixture } from "./local-fixture.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

const real = { skip: !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 60000 };

async function statsHarness(
	t: TestContext,
	extensions: Record<string, Extension<P2Tool>>,
	business?: WorkerInit["business"],
) {
	const dataDir = mkdtempSync(join(tmpdir(), "p2-protected-turn-"));
	const store = await openHostStore(sessionDirectory(dataDir, "s1"), { outbox: false }, BACKGROUND_CONTEXT);
	const host = createHost({ address: Session({ id: "s1" }), principal: HOST, store, onError: console.error });
	const session = {
		id: "s1",
		cwd: business?.roots[0] ?? "/workspace",
		env: null,
		model: MODEL,
		thinkingLevel: "off",
	} as const;
	const init: WorkerInit = {
		app: APP,
		dataDir,
		fake: true,
		generation: 1,
		values: { session },
		...(business ? { business } : { isolation: isolationConfig(process.env.P2_TEST_SYSTEM_IMAGE!) }),
	};
	const core = workerCore(init, new Liveness(), new SessionLocation(session), store, (fn) =>
		host.root(fn, BACKGROUND_CONTEXT),
	);
	const models = createP2Models(true);
	const sent: Message[][] = [];
	const stream = models.streamSimple.bind(models);
	models.streamSimple = (...args) => {
		sent.push(normalizeContext(args[1]).messages);
		return stream(...args);
	};
	await host.load(
		[
			{ name: "@p2/core", facet: core },
			{
				name: "fixture",
				facet: defineFacet((_host, self) => {
					self.contribute(HarnessConfig, { default: { models: () => models, settings: () => ({}) } });
					self.contribute(Extensions, extensions);
				}),
			},
		],
		BACKGROUND_CONTEXT,
	);
	const holder = host.hold(HarnessHost, {}, BACKGROUND_CONTEXT);
	t.after(async () => {
		holder.release();
		await host.close(BACKGROUND_CONTEXT);
		await store.close(BACKGROUND_CONTEXT);
		rmSync(dataDir, { recursive: true, force: true });
	});
	await whenLive(holder);
	const parts = (await host.registry(HarnessNative, BACKGROUND_CONTEXT)).value!;
	parts.durable.resume();
	const root = await parts.durable.root(BACKGROUND_CONTEXT);
	const submit = async (content: string) => {
		await (await root.submit({ type: "input", content }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		await root.waitForIdle(BACKGROUND_CONTEXT);
	};
	return { root, parts, sent, submit };
}

test("已提交的工具结果保留，失联后不再请求下一轮模型", real, async (t) => {
	const tools = defineExtension({
		name: "coding-tools",
		tools: [
			{
				name: "bash",
				description: "fixture",
				parameters: obj({ command: { type: "string" } }),
				async execute() {
					const env = await parts.environments.at(parts.environments.session);
					assert.ok(env instanceof RemoteExecutionEnv);
					env.connection.close();
					return { output: [{ type: "text", text: "committed receipt" }] };
				},
			},
		],
	});
	const { root, parts, sent, submit } = await statsHarness(t, { "coding-tools": tools });
	await root.configure({ compaction: { keepRecentTokens: 1 } }, BACKGROUND_CONTEXT);
	await submit("hello");
	sent.length = 0;
	await submit("bash");
	const result = (await root.context(BACKGROUND_CONTEXT)).messages.find((m) => m.role === "toolResult");
	await root.compact(undefined, BACKGROUND_CONTEXT);
	await root.waitForIdle(BACKGROUND_CONTEXT);
	assert.deepEqual(
		{ calls: sent.length, receipt: result?.content },
		{ calls: 1, receipt: [{ type: "text", text: "committed receipt" }] },
	);
});

for (const mode of ["local", "protected"])
	test(
		`${mode} 请求已准备后撤权或许可查询失联，实际发给模型的历史中不再声明该工具`,
		mode === "protected" ? real : {},
		async (t) => {
			let permission = "allowed";
			const prepared: string[][] = [];
			const names = (messages: readonly Message[]) => getDeclaredTools(messages).map((tool) => tool.name);
			const tool = textStatsTool(async (conversation) => {
				if (permission === "offline") throw new Error("Disconnected");
				return conversation === 1 && permission === "allowed";
			});
			const { sent, submit } = await statsHarness(
				t,
				{
					"system-text-stats": { name: "system-text-stats", tools: [tool] },
					"coding-tools": {
						name: "coding-tools",
						tools: [{ name: "read", description: "fixture", parameters: obj({}), execute: async () => ({}) }],
						hooks: [
							hook(GenerationTask, {
								beforeRequest({ messages }) {
									prepared.push(names(messages));
									if (prepared.length === 2) permission = "revoked";
									return undefined;
								},
							}),
						],
					},
				},
				mode === "local" ? (await localFixture(t)).profile.business : undefined,
			);
			await submit("first");
			await submit("second");
			permission = "offline";
			await submit("third");
			permission = "allowed";
			await submit("fourth");
			assert.equal(prepared.length, 4);
			assert.ok(prepared.every((tools) => tools.includes("text_stats")));
			assert.deepEqual(
				sent.map((messages) => names(messages).includes("text_stats")),
				[true, false, false, true],
			);
			assert.ok(sent.every((messages) => names(messages).includes("read")));
		},
	);

test("同名的普通原生插件工具仍按原注册表提供", async (t) => {
	const ordinary = {
		name: "text_stats",
		description: "已注册的普通工具",
		parameters: obj({}),
		execute: async () => ({}),
	};
	const { sent, submit } = await statsHarness(
		t,
		{ ordinary: { name: "ordinary", tools: [ordinary] } },
		(await localFixture(t)).profile.business,
	);
	await submit("plain");
	assert.ok(
		getDeclaredTools(sent[0]).some((tool) => tool.name === "text_stats" && tool.description === ordinary.description),
	);
});

test("afterResponse hooks find the request that produced their message, once", async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "p2-harness-requests-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	let parts: HarnessParts | undefined;
	const seen: { message: AssistantMessage; request: ModelRequest | undefined; again: ModelRequest | undefined }[] = [];
	const probe = defineExtension({
		name: "probe",
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					const request = parts!.requestOf(message);
					seen.push({ message, request, again: parts!.requestOf(message) });
				},
			}),
		],
	});
	const facets = [
		defineFacet((_host, self) =>
			self.contribute(HarnessConfig, { default: { models: () => createP2Models(true), settings: () => ({}) } }),
		),
		defineFacet((_host, self) => self.contribute(Extensions, { probe })),
	];

	const store = await openHostStore(sessionDirectory(dataDir, "s1"), { outbox: false }, BACKGROUND_CONTEXT);
	const host = createHost({ address: Session({ id: "s1" }), principal: HOST, store, onError: console.error });
	const pluginValues = { isolation: false };
	const init: WorkerInit = {
		app: APP,
		dataDir,
		fake: true,
		generation: 1,
		values: { ...pluginValues, session: { id: "s1", cwd: dataDir, env: null, model: MODEL, thinkingLevel: "off" } },
	};
	const location = new SessionLocation({ cwd: dataDir, env: null });
	const core = workerCore(init, new Liveness(), location, store, (fn) => host.root(fn, BACKGROUND_CONTEXT));
	await host.load(
		[
			{ name: "@p2/core", facet: core },
			{ name: "models", facet: facets[0]! },
			{ name: "probe", facet: facets[1]! },
		],
		BACKGROUND_CONTEXT,
	);
	const holder = host.hold(HarnessHost, {}, BACKGROUND_CONTEXT);
	try {
		await whenLive(holder);
		parts = (await host.registry(HarnessNative, BACKGROUND_CONTEXT)).value!;
		const durable = parts.durable;
		durable.resume();
		// One user input: the fake model answers it in one request.
		const root = await durable.root(BACKGROUND_CONTEXT);
		await (await root.submit({ type: "input", content: "hello" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		await durable.waitForIdle(BACKGROUND_CONTEXT);
	} finally {
		holder.release();
		await host.close(BACKGROUND_CONTEXT);
		await store.close(BACKGROUND_CONTEXT);
	}

	assert.equal(seen.length, 1);
	const [{ message, request, again }] = seen as [(typeof seen)[number]];
	assert.equal(message.stopReason, "stop");
	assert.ok(request, "requestOf finds the message afterResponse got");
	assert.equal(again, undefined, "each response is taken once");
	assert.equal(request.model.provider, "faux");
	assert.equal(request.model.id, "faux-1");
	assert.deepEqual(
		request.messages.map((sent) => sent.role),
		["user"],
	);
	// Durable's options and the Harness's identity, without the attempt's own.
	assert.equal(typeof request.options.sessionId, "string");
	assert.ok(request.options.identity);
	assert.equal(request.options.signal, undefined);
	assert.equal(request.options.telemetry, undefined);
	assert.equal(request.options.onPayload, undefined);
});
