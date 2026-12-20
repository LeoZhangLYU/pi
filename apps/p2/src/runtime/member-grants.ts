// What the base and other plugins need to know about team members' grants (skills and owner MCP servers, by name): the
// subagents plugin contributes the member lookup, and the prompt and MCP plugins contribute the catalogues the staff tool
// validates grants against. A conversation that is no team member (the main agent, `/tree` branches, one-shot agents)
// has no grants: it sees everything.

import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import { keyedRegistry } from "./chord.ts";
import type { Location } from "./location.ts";

/**
 * The name of the team member conversation `conversationId` belongs to, or undefined when it belongs to no member (the
 * main agent, a `/tree` branch, a one-shot agent). The subagents plugin contributes it (key `subagents`); without the
 * plugin no conversation is a member.
 */
export const MemberGrants =
	keyedRegistry<
		(read: DocumentReader | undefined, conversationId: number, context: Context) => Promise<string | undefined>
	>("p2.member-grants");

/** The skills a session's conversations can be granted, by name; `undefined` when they cannot be read now. */
export const SkillCatalogue =
	keyedRegistry<(location: Location | undefined, context: Context) => Promise<readonly string[] | undefined>>(
		"p2.skill-catalogue",
	);

/** The owner MCP servers that can be granted, by name; `undefined` when they cannot be read now. */
export const McpCatalogue =
	keyedRegistry<(context: Context) => Promise<readonly string[] | undefined>>("p2.mcp-catalogue");

/**
 * The tool names the owner MCP server `server` is registered under here (pi's collision suffixes included); `undefined`
 * when the plugin cannot say now. What a member's server grant resolves to (`TeamDeps.mcpTools`).
 */
export const McpTools =
	keyedRegistry<(server: string, context: Context) => Promise<ReadonlySet<string> | undefined>>("p2.mcp-tools");
