// Tool requirements (`src/runtime/tool-access.ts`) and the tools an agent gives its subagents and one-shot agents
// (`plugins/subagents/contract.worker.ts`): checked before each call, resolved from the caller's own tools.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AgentDoc,
	type ConversationId,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	type Tx,
} from "@earendil-works/pi-durable";
import type { SessionLock } from "@p2/app/v1";
import {
	CODEMODE_TOOL,
	oneShotMember,
	resolveTools,
	type Subagent,
	Subagents,
	stillGiven,
} from "../../plugins/subagents/contract.worker.ts";
import { refreshedTools } from "../../plugins/subagents/member-tools.ts";
import { enableScriptTools } from "../../plugins/subagents/tools.ts";
import { textStatsTool } from "../../plugins/system-team/text-stats.ts";
import { requestTool } from "../../plugins/system-team/tool.ts";
import { guardTool, type P2Tool } from "../../src/runtime/tool-access.ts";

const tool = (name: string, fields: Partial<P2Tool> = {}): P2Tool => ({
	name,
	description: name,
	parameters: { type: "object" },
	execute: async () => ({ output: [{ type: "text", text: `${name} ran` }] }),
	...fields,
});
const context = {} as never;

/**
 * A call's API in conversation `conversationId`, whose run placed one input with `data`; `lock`: the session's lock.
 */
const api = (conversationId: number, data: unknown, lock?: SessionLock): ToolExecutionApi =>
	({
		conversationId,
		snapshot: async (doc: { definition: { kind: string } }) =>
			doc.definition.kind === "pi.live"
				? { run: { inputs: [1] } }
				: doc.definition.kind === "p2.session-lock" && lock
					? { lock }
					: undefined,
		commit: async (change: (tx: Tx) => unknown) =>
			change({
				submission: async () => ({ type: "input", entry: 1 }),
				entry: async () => ({ id: 1, kind: "p2.input", data }),
			} as unknown as Tx),
	}) as unknown as ToolExecutionApi;
const owner = { author: { kind: "owner", id: "owner", name: "Owner" }, text: "x", attachments: [] };
const guest = { author: { kind: "guest", id: "g", name: "Guest" }, text: "x", attachments: [] };
const text = (result: ToolExecutionResult) => {
	const [first] = result.output ?? [];
	return first?.type === "text" ? first.text : undefined;
};

describe("tool requirements", () => {
	it("runs tools without requirements unchanged", () => {
		const plain = tool("read");
		assert.equal(guardTool(plain), plain);
		const subagentOnly = tool("team", { scope: "subagent" });
		assert.equal(guardTool(subagentOnly), subagentOnly);
	});

	it("refuses an owner-only tool in a turn the owner did not start, and a main-only tool outside the main conversation", async () => {
		const owned = guardTool(tool("ports", { origin: "owner", scope: "main" }));
		assert.equal(text(await owned.execute({}, api(1, owner), context)), "ports ran");
		assert.match(text(await owned.execute({}, api(1, guest), context)) ?? "", /needs a turn the owner started/);
		// Conversation 2 is no top-level conversation (no `/tree` branches): a subagent's.
		assert.match(text(await owned.execute({}, api(2, owner), context)) ?? "", /works only in the session's main/);
		const anywhere = guardTool(tool("location_envs", { origin: "owner" }));
		assert.equal(text(await anywhere.execute({}, api(2, owner), context)), "location_envs ran");
	});

	it("非所有者发起的轮次不能提交申请或查询进度", async () => {
		const requests = guardTool(requestTool(async () => assert.fail("未授权的调用不应到达服务端")));
		for (const args of [
			{ action: "assess", objective: "OCR" },
			{ action: "status", id: "00000000-0000-0000-0000-000000000000" },
		]) {
			assert.match(
				text(await requests.execute(args, api(1, guest), context)) ?? "",
				/needs a turn the owner started/,
			);
		}
	});

	it("in a locked session, the lock decides an owner-only tool for everyone, the owner too", async () => {
		const lock: SessionLock = { mcp: [], projectMcp: false, instructions: false, capabilities: ["ports"] };
		const ports = guardTool(tool("ports", { origin: "owner", locked: "ports" }));
		const conversations = guardTool(tool("conversations", { origin: "owner", locked: "conversations" }));
		const reload = guardTool(tool("reload_plugins", { origin: "owner", locked: "never" }));
		const location = guardTool(tool("location_envs", { origin: "owner" }));
		assert.equal(text(await ports.execute({}, api(1, guest, lock), context)), "ports ran", "picked: guests too");
		assert.match(
			text(await conversations.execute({}, api(1, owner, lock), context)) ?? "",
			/not among the resources/,
		);
		assert.match(text(await reload.execute({}, api(1, owner, lock), context)) ?? "", /not available in a locked/);
		assert.equal(text(await location.execute({}, api(1, guest, lock), context)), "location_envs ran", "pass");
	});
});

describe("tools given to agents", () => {
	const registered = [
		tool("read"),
		tool("bash"),
		tool("codemode", { callers: ["model"] }),
		tool("agent", { callers: ["tools"] }),
		tool("mcp__files__echo", { callers: ["tools"], deferred: true, origin: "owner" }),
		tool("powershell", { deferred: true }),
		tool("subagent", { scope: "main" }),
		tool("rename_session", { scope: "main" }),
		tool("team", { deferred: true, scope: "subagent" }),
		tool("staff", { deferred: true, scope: "hr" }),
		tool("delegate", { deferred: true, scope: "manager" }),
		tool("remember", { deferred: true, scope: "subagent" }),
	];
	const access = new Map(registered.map((each) => [each.name, each]));
	const pick = (...names: string[]) => registered.filter((each) => names.includes(each.name));
	// The main agent: its model is offered these, `powershell` and the members' own tools are deferred, scripts call the
	// rest.
	const caller = {
		tools: pick("read", "bash", "codemode", "subagent", "rename_session"),
		deferred: pick("powershell", "team", "staff", "delegate", "remember"),
		callable: pick(
			"read",
			"bash",
			"agent",
			"mcp__files__echo",
			"subagent",
			"rename_session",
			"powershell",
			"team",
			"staff",
			"delegate",
			"remember",
		),
	};
	const names = (tools: readonly ToolRegistration[]) => tools.map((each) => each.name);

	it("文本统计不向业务成员、一次性 Agent 或非所有者开放", async () => {
		const stats = textStatsTool(async () => assert.fail("不应请求许可"));
		const registered = new Map(access).set(stats.name, stats);
		const withStats = { ...caller, tools: [...caller.tools, stats] };
		for (const role of ["executor", "one-shot"] as const) {
			const choice = resolveTools(withStats, registered, undefined, [], role);
			assert(typeof choice !== "string");
			assert.ok(!names(choice.tools).includes(stats.name));
			assert.equal(typeof resolveTools(withStats, registered, [stats.name], [], role), "string");
		}
		const guarded = guardTool(stats);
		assert.match(
			text(await guarded.execute({ text: "x" }, api(1, guest), context)) ?? "",
			/needs a turn the owner started/,
		);
		assert.match(
			text(await guarded.execute({ text: "x" }, api(2, owner), context)) ?? "",
			/works only in the session's main/,
		);
	});

	it("gives a subagent every tool its caller may give by default, with the script-only ones and team", () => {
		const choice = resolveTools(caller, access, undefined, [], "executor");
		assert(typeof choice !== "string");
		assert.deepEqual(choice.chosen, ["read", "bash", "codemode", "powershell"]);
		assert.deepEqual(names(choice.tools), [
			"read",
			"bash",
			"codemode",
			"powershell",
			"agent",
			"mcp__files__echo",
			"team",
			"remember",
		]);
		// Deferred tools stay deferred; `team` and `remember` are offered from the start.
		assert.deepEqual(names(choice.loaded), ["team", "remember"]);
	});

	it("narrows to the named tools in their order; named deferred ones are offered from the start", () => {
		const choice = resolveTools(caller, access, ["powershell", "read", "read"], ["powershell", "read"], "one-shot");
		assert(typeof choice !== "string");
		assert.deepEqual(choice.chosen, ["powershell", "read"]);
		// No code mode: no script-only tools; a one-shot agent gets no `team`.
		assert.deepEqual(names(choice.tools), ["powershell", "read"]);
		assert.deepEqual(names(choice.loaded), ["powershell"]);
	});

	it("gives each role its own tools: the HR manager staff, a manager delegate, an executor neither", () => {
		const own = (kind: "hr" | "manager" | "executor") => {
			const choice = resolveTools(caller, access, [], [], kind);
			assert(typeof choice !== "string");
			return { tools: names(choice.tools), loaded: names(choice.loaded) };
		};
		assert.deepEqual(own("hr"), { tools: ["team", "staff", "remember"], loaded: ["team", "staff", "remember"] });
		assert.deepEqual(own("manager"), {
			tools: ["team", "delegate", "remember"],
			loaded: ["team", "delegate", "remember"],
		});
		assert.deepEqual(own("executor"), { tools: ["team", "remember"], loaded: ["team", "remember"] });
		// Code mode never brings a role's tools along with the script-only ones.
		const coder = resolveTools(caller, access, ["codemode"], [], "executor");
		assert(typeof coder !== "string");
		assert.deepEqual(names(coder.tools), ["codemode", "agent", "mcp__files__echo", "team", "remember"]);
	});

	it("refuses session-level, member-only, script-only and unknown tools", () => {
		for (const name of ["subagent", "rename_session", "team", "staff", "delegate", "remember", "agent", "bogus"]) {
			const refused = resolveTools(caller, access, ["read", name], [], "executor");
			assert.equal(typeof refused, "string", name);
			assert.match(
				refused as string,
				new RegExp(
					`^Unknown tools: ${name}\\. Choose from the main agent's tools: read, bash, codemode, powershell\\.$`,
				),
			);
		}
	});

	it("gives only what a limited caller has", () => {
		const limited = { tools: pick("read"), deferred: [], callable: pick("read") };
		const choice = resolveTools(limited, access, undefined, [], "one-shot");
		assert(typeof choice !== "string");
		assert.deepEqual(names(choice.tools), ["read"]);
		assert.equal(typeof resolveTools(limited, access, ["bash"], [], "one-shot"), "string");
	});

	it("leaves an owner MCP server's tools out unless a member's grants name them; project servers always pass", () => {
		const registered = [
			tool("read"),
			tool("codemode", { callers: ["model"] }),
			tool("mcp__files__echo", { callers: ["tools"], deferred: true, mcp: { server: "files", source: "owner" } }),
			tool("mcp__repo__search", { callers: ["tools"], deferred: true, mcp: { server: "repo", source: "project" } }),
		];
		const access = new Map(registered.map((each) => [each.name, each]));
		const byName = (...wanted: string[]) => registered.filter((each) => wanted.includes(each.name));
		const caller = {
			tools: byName("read", "codemode"),
			deferred: [],
			callable: byName("read", "codemode", "mcp__files__echo", "mcp__repo__search"),
		};
		// No grants the server: its tools are nowhere, not chosen and not script-only with code mode.
		const unGranted = resolveTools(caller, access, undefined, [], "executor", { allowed: new Set() });
		assert(typeof unGranted !== "string");
		assert.deepEqual(names(unGranted.tools), ["read", "codemode", "mcp__repo__search"]);
		assert.equal(
			typeof resolveTools(caller, access, ["mcp__files__echo"], [], "executor", { allowed: new Set() }),
			"string",
		);
		// Granted by tool name (what a server grant resolves to): chosen and stub script-only alike pass.
		const allowed = new Set(["mcp__files__echo"]);
		const granted = resolveTools(caller, access, undefined, [], "executor", { allowed });
		assert(typeof granted !== "string");
		assert.deepEqual(names(granted.tools), ["read", "codemode", "mcp__files__echo", "mcp__repo__search"]);
		// No grants at all (the main agent, a one-shot agent): nothing is filtered.
		const unlimited = resolveTools(caller, access, undefined, [], "executor");
		assert(typeof unlimited !== "string");
		assert.ok(names(unlimited.tools).includes("mcp__files__echo"));
	});

	it("rewrites a member's stored tools to drop owner MCP tools its grants no longer name", async () => {
		const docs = tool("mcp__docs__search", {
			callers: ["tools"],
			deferred: true,
			mcp: { server: "docs", source: "owner" },
		});
		const withDocs = new Map([...access, [docs.name, docs]]);
		const member = {
			conversationId: 7 as ConversationId,
			model: "faux/faux-1",
			thinkingLevel: "off",
			tools: [CODEMODE_TOOL],
			reported: [],
		} satisfies Subagent;
		const stored: Record<number, { tools?: string[] }> = {
			7: { tools: ["read", CODEMODE_TOOL, "mcp__files__echo", "mcp__docs__search", "mcp__repo__search"] },
		};
		let commits = 0;
		const harness = {
			snapshot: async (token: unknown, conversationId?: number) =>
				token === Subagents
					? { agents: { parser: member }, reporters: {} }
					: token === AgentDoc
						? stored[conversationId ?? -1]
						: undefined,
			commit: async (change: (tx: unknown) => unknown) => {
				commits++;
				await change({
					doc: async (token: unknown, conversationId: number) =>
						token === AgentDoc ? stored[conversationId] : undefined,
				});
			},
		};
		const install = ["agent", "mcp__files__echo", "mcp__docs__search"];
		const grants = async () => new Set(["mcp__files__echo"]);
		await enableScriptTools(harness as never, install, withDocs, grants, context);
		// A member from before the grants (or after a server's tools changed): the ungranted owner tool leaves the
		// stored array; the granted one and the project's stay, and the installed script tools are added.
		assert.deepEqual(stored[7]?.tools, ["read", CODEMODE_TOOL, "mcp__files__echo", "mcp__repo__search", "agent"]);
		assert.equal(commits, 1);
		// An array that already matches is not rewritten.
		await enableScriptTools(harness as never, install, withDocs, grants, context);
		assert.equal(commits, 1);
	});

	it("keeps a granted owner server's model-callable tools in a member's set (tool_search reach)", () => {
		const reachable = tool("mcp__files__echo", { deferred: true, mcp: { server: "files", source: "owner" } });
		const project = tool("mcp__repo__search", { deferred: true, mcp: { server: "repo", source: "project" } });
		const scriptOnly = tool("mcp__other__run", {
			callers: ["tools"],
			deferred: true,
			mcp: { server: "other", source: "owner" },
		});
		const local = new Map([
			...access,
			[reachable.name, reachable],
			[project.name, project],
			[scriptOnly.name, scriptOnly],
		]);
		const caller = { tools: pick("read"), deferred: [reachable, project], callable: [scriptOnly] };
		const member = {
			conversationId: 8 as ConversationId,
			model: "faux/faux-1",
			thinkingLevel: "off",
			tools: ["read"],
			reported: [],
		};
		// The grant names the server: its model-callable tools join the member's set (tool_search offers them).
		assert.deepEqual(stillGiven(caller, local, member, { allowed: new Set([reachable.name]) }), [
			"read",
			"mcp__files__echo",
		]);
		const renamed = { ...member, tools: ["read", "mcp__files__old"] };
		const replacement = refreshedTools(caller, local, renamed, new Set([reachable.name]));
		assert.ok(replacement && typeof replacement !== "string");
		assert.deepEqual(replacement.chosen, ["read", reachable.name]);
		assert.equal(
			refreshedTools(caller, local, { ...member, tools: replacement.chosen }, new Set([reachable.name])),
			undefined,
		);
		// No grant: nothing is added, and a name the grants no longer allow is dropped.
		assert.deepEqual(stillGiven(caller, local, member, { allowed: new Set() }), ["read"]);
		assert.deepEqual(
			stillGiven(caller, local, { ...member, tools: ["read", "mcp__files__echo"] }, { allowed: new Set() }),
			["read"],
		);
		// A non-member (no grants) is left as it is; script-only MCP tools stay the scripts' (code mode adds them).
		assert.deepEqual(stillGiven(caller, local, member, undefined), ["read"]);
	});

	it("links a script's one-shot agent to the member that started it", () => {
		const oneShot = (conversationId: number, member?: string) => ({
			conversationId: conversationId as ConversationId,
			label: "x",
			model: "faux/faux-1",
			thinkingLevel: "off",
			tools: [],
			...(member === undefined ? {} : { member }),
		});
		const state = { oneShots: { "call/c1": oneShot(9, "plain"), "call/c2": oneShot(10) } };
		assert.equal(oneShotMember(state, 9), "plain");
		// The main agent's one-shots carry no member, and a conversation that is no one-shot has none.
		assert.equal(oneShotMember(state, 10), undefined);
		assert.equal(oneShotMember(state, 11), undefined);
	});
});
