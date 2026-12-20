// MCP tools as Durable tools, exposed as pi exposes them by default: one tool per tool of the session's servers, named as
// pi names them (`mcp__<server>__<tool>`), callable only from code mode scripts (or loaded through `tool_search` while
// code mode is off), calling the server's instance where the calling conversation works; and the `mcp_servers` prompt
// section, through which the model learns of the servers.

import type { JsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	type DocumentReader,
	defineExtension,
	type Extension,
	section,
} from "@earendil-works/pi-durable";
import {
	type CallToolResult,
	createMcpToolName,
	limitMcpContent,
	mcpNamespace,
	normalizeMcpInputSchema,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import type { Context } from "@p2/app/v1";
import type { McpServerOf, P2Tool } from "@p2/app/v1/worker";
import { type Instance, MCP_EXTENSION, type McpTool, signInLink } from "./contract.ts";

/** One tool of one server. */
export type ServerTool = { readonly server: string; readonly tool: McpTool };

/**
 * How the model reaches MCP tools, as pi's exposures: `codemode` (pi's default) from code mode scripts, which find them
 * with `searchTools()`; `tool_search` (pi's `deferred`, its fallback without code mode) by loading them with
 * `tool_search`, then calling them directly.
 */
export type McpReach = "codemode" | "tool_search";

/**
 * What the MCP extension offers: the session's servers by name, those waiting for the owner to sign in, their tools,
 * and how the model reaches them.
 */
export type McpOffer = {
	readonly servers: readonly string[];
	readonly signIn: readonly string[];
	readonly tools: readonly ServerTool[];
	readonly reach: McpReach;
	/** The servers a project's `.pi/mcp.json` brought (never filtered by a member's grants). */
	readonly projectServers?: readonly string[];
};

/** A call of `server`'s `tool` for conversation `conversationId` (its documents read through `read`). */
export type McpCall = (
	request: {
		readonly conversationId: ConversationId;
		readonly read: DocumentReader;
		readonly server: string;
		readonly tool: string;
		readonly args: Record<string, unknown>;
	},
	context: Context,
) => Promise<CallToolResult>;

/** The tools of `servers` by server and tool name; a server with instances at several locations lists a tool once. */
export function serverTools(servers: readonly Instance[]): ServerTool[] {
	const tools = new Map<string, ServerTool>();
	for (const instance of servers)
		for (const tool of instance.tools) {
			const key = JSON.stringify([instance.server, tool.name]);
			if (!tools.has(key)) tools.set(key, { server: instance.server, tool });
		}
	const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	return [...tools.values()].sort((a, b) => order(a.server, b.server) || order(a.tool.name, b.tool.name));
}

/** The servers of `instances` by name, each once (a server may have instances at several locations). */
export function serverNames(instances: readonly Instance[]): string[] {
	return [...new Set(instances.map((instance) => instance.server))].sort();
}

/** The servers of `instances` waiting for a sign-in, by name. */
export function signInNames(instances: readonly Instance[]): string[] {
	return serverNames(instances.filter((instance) => instance.status === "sign-in"));
}

/**
 * What a member's grants are read from: a prompt request's input or a tool call's API. Both carry the conversation and
 * its committed-document reader.
 */
export type MemberGrantRead = { readonly conversationId: ConversationId; readonly read: DocumentReader };

/**
 * The Durable extension offering `offer`'s tools, each calling through `call`, and the `mcp_servers` section. As in pi
 * (and Codex), every tool whose name sanitizes to one another tool's also gets pi's hash suffix, so no tool's name
 * depends on the order of the list and a new tool renames only those it collides with.
 */
export function createMcpExtension(
	{ servers, signIn, tools, reach, projectServers }: McpOffer,
	call: McpCall,
	memberMcp?: (input: MemberGrantRead, context: Context) => Promise<readonly string[] | undefined>,
): Extension<P2Tool> {
	const names = mcpToolNames(tools);
	const listing = serversSection(servers, signIn, reach);
	const project = new Set(projectServers ?? []);
	// A team member sees the owner servers it is granted; project servers of its location are never filtered.
	const granted = async (input: MemberGrantRead, context: Context): Promise<ReadonlySet<string> | undefined> => {
		const allowed = await memberMcp?.(input, context);
		return allowed === undefined ? undefined : new Set(allowed);
	};
	return defineExtension<P2Tool>({
		name: MCP_EXTENSION,
		tools: tools.map((entry) => {
			const name = names.get(toolKey(entry.server, entry.tool.name));
			if (name === undefined) throw new Error(`No name for MCP tool ${entry.server}/${entry.tool.name}`);
			const source = project.has(entry.server) ? "project" : "owner";
			return toolRegistration(name, entry, reach, call, { server: entry.server, source }, granted);
		}),
		sections:
			listing === undefined
				? []
				: [
						section(MCP_SERVERS_SECTION, async (input, context) => {
							const allowed = await granted(input, context);
							if (allowed === undefined) return listing;
							const kept = servers.filter((server) => project.has(server) || allowed.has(server));
							const waiting = signIn.filter((server) => project.has(server) || allowed.has(server));
							return serversSection(kept, waiting, reach);
						}),
					],
	});
}

/** The key a `ServerTool`'s name is looked up by, as `mcpToolNames` makes it. */
const toolKey = (server: string, tool: string): string => JSON.stringify([server, tool]);

/**
 * The name each tool is registered under, with pi's collision hash suffixes (a name two tools sanitize to, or one too
 * long, gets one), by `server`/`tool` as `toolKey` makes it: the extension's registration and `McpTools`'s lookup (a
 * member's server grant) must agree, so both come from here.
 */
export function mcpToolNames(tools: readonly ServerTool[]): Map<string, string> {
	const plain = new Map<string, number>();
	for (const { server, tool } of tools) {
		const name = createMcpToolName(server, tool.name);
		plain.set(name, (plain.get(name) ?? 0) + 1);
	}
	const assigned = new Set<string>();
	const names = new Map<string, string>();
	for (const entry of tools) {
		const name = createMcpToolName(
			entry.server,
			entry.tool.name,
			(candidate) => (plain.get(candidate) ?? 0) > 1 || assigned.has(candidate),
		);
		assigned.add(name);
		names.set(toolKey(entry.server, entry.tool.name), name);
	}
	return names;
}

/** The names `server`'s tools are registered under: `mcpToolNames` for the entries of one server (a member's grant). */
export function mcpToolNamesOf(server: string, tools: readonly ServerTool[]): Set<string> {
	const names = mcpToolNames(tools);
	const kept = new Set<string>();
	for (const entry of tools) {
		if (entry.server !== server) continue;
		const name = names.get(toolKey(entry.server, entry.tool.name));
		if (name !== undefined) kept.add(name);
	}
	return kept;
}

/** The section listing the servers whose tools are not declared to the model, as pi's. */
export const MCP_SERVERS_SECTION = "mcp_servers";

/**
 * Characters of the whole section, as in pi: when the server lines do not fit, the last servers are left out and
 * counted in a closing line.
 */
const MAX_SERVERS_SECTION_CHARS = 4096;

/**
 * The `mcp_servers` section, as pi renders it for servers without a description: each server's namespace and how its
 * tools are reached; for a server waiting for a sign-in, the link the user signs in with. Undefined without servers.
 */
function serversSection(servers: readonly string[], signIn: readonly string[], reach: McpReach): string | undefined {
	if (servers.length === 0) return undefined;
	const intro =
		reach === "codemode"
			? "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts."
			: "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.";
	const lines = servers.map((server) =>
		signIn.includes(server)
			? `- ${mcpNamespace(server)} (${reach}; needs a sign-in, no tools yet: the user signs in from the MCP panel in p2's sidebar or at ${signInLink(server)} on p2)`
			: `- ${mcpNamespace(server)} (${reach})`,
	);
	const find = reach === "codemode" ? "searchTools()" : "tool_search";
	const omitted = (count: number) =>
		count > 0 ? [`- … ${count} more server${count === 1 ? "" : "s"}; find their tools with ${find}`] : [];
	const render = (kept: number) => [intro, ...lines.slice(0, kept), ...omitted(lines.length - kept)].join("\n");
	let kept = lines.length;
	while (kept > 0 && render(kept).length > MAX_SERVERS_SECTION_CHARS) kept--;
	return render(kept);
}

/**
 * One MCP tool as a Durable tool (not replay-safe: an interrupted call is not repeated). Deferred either way, so the
 * `codemode` section leaves it out; for `codemode` only other tools (scripts) may call it, so `tool_search` never
 * offers it to the model either. Only turns the owner started may call it: the owner's accounts are behind the servers.
 * A member's owner-server grant is checked here too: the tool set already excludes ungranted servers, and a call that
 * arrives anyway (a rewritten tool array, a stale script) is refused.
 */
function toolRegistration(
	name: string,
	{ server, tool }: ServerTool,
	reach: McpReach,
	call: McpCall,
	mcp: McpServerOf,
	granted: (input: MemberGrantRead, context: Context) => Promise<ReadonlySet<string> | undefined>,
): P2Tool {
	const title = tool.title ?? tool.annotations?.title;
	return {
		name,
		description: tool.description?.trim() || title || `MCP tool ${tool.name} from server ${server}`,
		parameters: normalizeMcpInputSchema(tool.inputSchema),
		deferred: true,
		origin: "owner",
		mcp,
		...(reach === "codemode" ? { callers: ["tools" as const] } : {}),
		...(tool.outputSchema === undefined ? {} : { structuredOutputSchema: tool.outputSchema }),
		async execute(args, api, context) {
			if (mcp.source === "owner") {
				const allowed = await granted({ read: api, conversationId: api.conversationId }, context);
				if (allowed !== undefined && !allowed.has(server))
					return {
						output: [{ type: "text", text: `MCP server ${server} is not granted to this member` }],
						isError: true,
						details: { server, tool: tool.name },
					};
			}
			// Durable checked `args` against `parameters`, an object schema; its type cannot follow a runtime schema.
			const result = await call(
				{
					conversationId: api.conversationId,
					read: api,
					server,
					tool: tool.name,
					args: args as Record<string, unknown>,
				},
				context,
			);
			const content = toLlmContent(result);
			if (result.isError && !content.some((block) => block.type === "text" && block.text.trim() !== ""))
				content.push({ type: "text", text: `MCP tool ${server}/${tool.name} returned an error` });
			const limited = await limitMcpContent(content);
			// Structured output only for a tool that declares its schema (Durable checks it), error results too. The
			// server's JSON arrived as JSON; the type says `unknown` only because MCP allows any value.
			const structured =
				tool.outputSchema !== undefined && result.structuredContent !== undefined
					? { structuredOutput: result.structuredContent as JsonValue }
					: {};
			return {
				output: limited.content,
				isError: result.isError === true,
				details: { server, tool: tool.name },
				...structured,
			};
		},
	};
}
