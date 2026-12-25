// Durable on Chord v2 (Node): contexts, and the Harness's registry read from the worker's Chord registries of
// extensions and their switches, with every tool's requirements checked (`tool-access.ts`).
import type { RegistryValue } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { getCurrentTools, type Context as ModelContext, normalizeContext } from "@earendil-works/pi-ai";
import {
	createRegistry,
	type DocumentReader,
	type Extension,
	ProviderDoc,
	type RegistryReader,
	type RegistrySnapshot,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { keyedRegistry } from "./chord.ts";
import { topLevelConversations } from "./main-conversation.ts";
import { sessionLock } from "./session-lock-doc.ts";
import { guardTool, type P2Tool } from "./tool-access.ts";

/**
 * A Durable call context: a Chord handler's or routine's `ctx` is one already; a bare signal gets the background
 * context cancelled with it.
 */
export const durableContext = (ctx: Context | AbortSignal): Context =>
	ctx instanceof AbortSignal ? withAbortSignal(ctx, BACKGROUND_CONTEXT) : ctx;

/**
 * Durable extensions every conversation of the worker may select, by name (host-lifetime objects contribute them). Their
 * tools declare their requirements (`P2Tool`).
 */
export const Extensions = keyedRegistry<Extension<P2Tool>>("p2.durable-extensions");

/**
 * Live switches of contributed extensions, by extension name: an extension whose switch reads `false` is left out of
 * Durable's registry, as if uninstalled, until it reads `true` again. Example: the `codemode` setting. A contributor
 * contributes a watchable record (`self.derive([setting], ([on]) => ({ codemode: on }))`), which the registry follows.
 */
export const ExtensionSwitches = keyedRegistry<boolean | undefined>("p2.extension-switches");

/** The code mode plugin's extension: its switch is on while the `codemode` setting is, absent without the plugin. */
const CODEMODE_EXTENSION = "codemode";

const licensed = { extension: "system-text-stats", tool: "text_stats" };
const protectedTools = new Map<string, readonly string[]>([
	["coding-tools", ["read", "write", "edit", "bash"]],
	["p2-session-title", ["rename_session"]],
	["subagent-tools", ["subagent", "staff", "delegate", "remember"]],
	["p2-subagent-team", ["team"]],
	["system-team", ["request_capability", "suggest_team_change"]],
	[licensed.extension, [licensed.tool]],
	["tool-search", ["tool_search"]],
]);

const matches = (tool: { name: string }) => tool.name === licensed.tool;

// 退出 local 或停发后，会话历史仍可能含有以前的声明。
export function hasLicensedTools(request: ModelContext) {
	return (
		!!request.tools?.some(matches) ||
		request.messages.some((message) => message.role === "system" && message.toolsAdded?.some(matches))
	);
}

/** 历史声明会被部分提供商原样重放；只过滤发送副本，不能改写 Durable 历史。 */
export async function licensedRequest(
	request: ModelContext,
	providerSession: string | undefined,
	registry: RegistryReader<P2Tool>,
	read: DocumentReader,
	context: Context,
): Promise<ModelContext> {
	if (!hasLicensedTools(request)) return request;
	const { messages } = normalizeContext(request);
	const current = getCurrentTools(messages).find(matches);
	const snapshot = registry.snapshot();
	const stats = snapshot.extension(licensed.extension)?.tools?.find(matches);
	// 普通原生插件可能使用相同的工具名；同名本身不能证明历史声明属于它。
	if (
		current &&
		!stats &&
		snapshot
			.tools()
			.some(
				({ tool }) =>
					matches(tool) &&
					tool.description === current.description &&
					JSON.stringify(tool.parameters) === JSON.stringify(current.parameters),
			)
	)
		return request;
	if (providerSession && current && !(await sessionLock(read, context))) {
		// ProviderDoc 在分支上重新生成；不能用当前选中的主对话替另一条并发请求授权。
		for (const id of await topLevelConversations(read, context)) {
			if ((await read.snapshot(ProviderDoc, id, context))?.sessionId !== providerSession) continue;
			const tool = registry.snapshot().extension(licensed.extension)?.tools?.find(matches);
			if (await tool?.mayOffer?.(id, context)) return request;
			break;
		}
	}
	return {
		messages: messages.map((message) => {
			if (message.role !== "system") return message;
			const { toolsAdded, toolsRemoved, ...rest } = message;
			if (!toolsAdded?.some(matches) && !toolsRemoved?.some(matches)) return message;
			const added = toolsAdded?.filter((tool) => !matches(tool));
			const removed = toolsRemoved?.filter((tool) => !matches(tool));
			return {
				...rest,
				...(added?.length ? { toolsAdded: added } : {}),
				...(removed?.length ? { toolsRemoved: removed } : {}),
			};
		}),
	};
}

function checkedTool(extension: string, tool: P2Tool, verify: () => Promise<void>): P2Tool {
	if (!protectedTools.get(extension)?.includes(tool.name)) throw new Error(`Unapproved protected tool: ${tool.name}`);
	const guarded = guardTool(tool);
	return {
		...guarded,
		execute: async (args, api, context) => {
			await verify();
			// 已提交的回执必须交还 Durable。下一次模型请求或工具调用会重新检查连接。
			return guarded.execute(args, api, context);
		},
	};
}

/**
 * Durable's registry over the worker's `Extensions` and `ExtensionSwitches`: a snapshot per (extensions, switched-off
 * set), made once and kept while the composition lives. Without code mode, deferred tools the model may call (MCP
 * tools, the terminal tool) are reachable only through `tool_search`, as pi falls back: it is installed then, once,
 * whichever plugins offer such tools; `subscribe` observes both registries' compositions (its
 * listener called inside the Chord batch that composed, so it only wakes the scheduler). `context` ends the
 * observations.
 */
export function durableRegistry(
	extensions: RegistryValue<ReadonlyMap<string, Extension<P2Tool>>>,
	switches: RegistryValue<ReadonlyMap<string, boolean | undefined>>,
	context: Context,
	verify?: () => Promise<void>,
): RegistryReader<P2Tool> {
	const snapshots = new WeakMap<ReadonlyMap<string, Extension<P2Tool>>, Map<string, RegistrySnapshot<P2Tool>>>();
	const snapshotOf = (
		table: ReadonlyMap<string, Extension<P2Tool>>,
		disabled: ReadonlySet<string>,
	): RegistrySnapshot<P2Tool> => {
		const key = [...disabled].sort().join("\n");
		const byKey = snapshots.get(table) ?? new Map<string, RegistrySnapshot<P2Tool>>();
		snapshots.set(table, byKey);
		let snapshot = byKey.get(key);
		if (snapshot === undefined) {
			const builder = createRegistry<P2Tool>();
			const installed = [...table].filter(([name]) => !disabled.has(name)).map(([, extension]) => extension);
			const install = (extension: Extension<P2Tool>) => {
				const tools = extension.tools?.map((tool) =>
					verify ? checkedTool(extension.name, tool, verify) : guardTool(tool),
				);
				builder.install(tools ? { ...extension, tools } : extension);
			};
			for (const extension of installed) install(extension);
			const codemode = table.has(CODEMODE_EXTENSION) && !disabled.has(CODEMODE_EXTENSION);
			const search = createToolSearchExtension();
			const deferred = installed.some((extension) =>
				extension.tools?.some((tool) => tool.deferred && (tool.callers?.includes("model") ?? true)),
			);
			if (!codemode && deferred && !table.has(search.name)) install(search);
			snapshot = builder.snapshot();
			byKey.set(key, snapshot);
		}
		return snapshot;
	};
	const off = (): Set<string> => new Set([...switches.value].filter(([, on]) => on === false).map(([name]) => name));
	return {
		snapshot: () => snapshotOf(extensions.value, off()),
		subscribe: (listener) => {
			const observer = {
				advance: (call: { readonly kind: string }) => {
					// A failed composition keeps the last snapshot: nothing to reconsider.
					if (call.kind === "value") listener();
				},
				end: () => {},
			};
			const observations = [extensions.observe(observer, context), switches.observe(observer, context)];
			return () => {
				for (const observation of observations) observation.detach();
			};
		},
	};
}
