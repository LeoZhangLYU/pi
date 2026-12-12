import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Mcp } from "../../plugins/mcp/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { type Child, SubagentControl, Subagents } from "../../plugins/subagents/contract.ts";
import { Workspace } from "../../plugins/workspace/contract.ts";
import { startServer } from "../../src/hosts/server.ts";
import type { Host, RefIn } from "../../src/runtime/chord.ts";
import { type Fixture, failureOf, hire, holdIn, startFixture, until } from "./helpers.ts";

const MCP_FIXTURE = fileURLToPath(new URL("../fixtures/mcp-server.mjs", import.meta.url));

const texts = (view: ConversationView | null | undefined): string[] =>
	(view?.entries ?? []).flatMap((entry) =>
		(entry.model ?? []).flatMap((message) =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
		),
	);
const result = (view: ConversationView | null | undefined, action: string): ToolResultMessage | undefined =>
	(view?.entries ?? [])
		.flatMap((entry) => entry.model ?? [])
		.findLast(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" &&
				message.toolName === "subagent" &&
				(message.details as { action?: string } | undefined)?.action === action,
		);

describe("subagents (fake provider)", () => {
	let fixture: Fixture;
	let owner: Host;
	let sessions: RefIn<typeof Sessions, "owner">;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;
	let status: RefIn<typeof SessionStatus, "reader">;
	let session: string;
	let child: Child;
	/** The executor `helper` in the server's index (the session also lists its HR manager). */
	const helper = (value: Record<string, Child[]> | undefined): Child | undefined =>
		value?.[session]?.find((each) => each.name === "helper");
	/** Waits until the main agent's turn ended (a report starts one). */
	const mainIdle = () => until(chat.view, (view) => !(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run);
	const hrReports = (view: ConversationView | null | undefined) =>
		texts(view).filter((text) => text.startsWith("[answered, no reply needed] Echo: staff ")).length;
	/**
	 * Sends a prompt that has the HR manager do something, and waits for its report and the main agent's turn on it: the
	 * fake provider answers only the last message of a turn, so the next prompt must not join that turn.
	 */
	const askHr = async (prompt: string, requestId: string) => {
		const before = hrReports(chat.view.value);
		await chat.send({ text: prompt, requestId }, BACKGROUND_CONTEXT);
		await until(chat.view, (view) => hrReports(view) > before);
		await mainIdle();
	};

	before(async () => {
		fixture = await startFixture({ idleMs: 1500, allowedHosts: ["share.test"] });
		owner = fixture.browser();
		sessions = await holdIn(owner, Sessions, {}, "owner");
		session = (await sessions.create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT)).id;
		chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		children = await holdIn(owner, Subagents, {}, "reader");
		status = await holdIn(owner, SessionStatus, {}, "reader");
	});
	after(async () => {
		await fixture?.close();
	});

	it("rejects invalid models without creating a member", async () => {
		await chat.send({ text: "subagent-bad", requestId: "bad" }, BACKGROUND_CONTEXT);
		// The resident HR manager's `staff hire` fails on the model, in its own conversation.
		const listed = await until(
			children.children,
			(value) => value?.[session]?.some((each) => each.role === "hr") === true,
		);
		const hr = listed![session]!.find((each) => each.role === "hr")!;
		const sub = await holdIn(owner, Chat, { session, conversation: hr.conversationId }, "participant");
		await until(sub.view, (view) => texts(view).some((text) => text.includes("Unknown model nope/missing")));
		sub.release();
		assert.deepEqual(
			(await until(children.children, (value) => value !== undefined))?.[session]?.map((each) => each.name),
			["hr"],
		);
	});

	it("hires a configured executor through the HR manager and reports its answer once", async () => {
		await chat.send({ text: "subagent", requestId: "spawn" }, BACKGROUND_CONTEXT);
		const view = await until(chat.view, (value) =>
			texts(value).some(
				(text) => text.startsWith("[answered, no reply needed]") && text.includes("Echo: hello helper"),
			),
		);
		// The first work goes out with `send` (the fake main agent's follow-up to the HR manager's report).
		const sent = result(view, "send");
		assert.equal(sent?.isError, false);
		assert.deepEqual(
			{ ...(sent?.details as object), conversationId: undefined },
			{
				action: "send",
				name: "helper",
				conversationId: undefined,
				model: "faux/faux-1",
				thinkingLevel: "off",
				tools: ["read"],
				skills: [],
				mcp: [],
				role: "executor",
				// The previous test's request to the HR manager was #1, this test's #2, the first work #3.
				delegation: 3,
				// It was idle: the work started its turn.
				delivery: "start",
			},
		);
		const listed = await until(
			children.children,
			(value) => value?.[session]?.some((each) => each.name === "helper") === true,
		);
		child = listed![session]!.find((each) => each.name === "helper")!;
		assert.ok(child.conversationId > 1);
		assert.equal(child.role, "executor");
		assert.equal(child.manager, undefined);
		await chat.send({ text: "subagent-answer", requestId: "answer" }, BACKGROUND_CONTEXT);
		const answered = await until(chat.view, (value) => Boolean(result(value, "answer")));
		assert.deepEqual(result(answered, "answer")?.content, [{ type: "text", text: "Echo: hello helper" }]);
		const reports = texts(answered).filter(
			(text) => text.startsWith("[answered, no reply needed]") && text.includes("Echo: hello helper"),
		);
		assert.equal(reports.length, 1);
	});

	it("configures through the HR manager and opens a child's independent transcript", async () => {
		await chat.send({ text: "subagent-configure", requestId: "configure" }, BACKGROUND_CONTEXT);
		await until(children.children, (value) => helper(value)?.tools.join() === "bash,artifact");
		const sub = await holdIn(owner, Chat, { session, conversation: child.conversationId }, "participant");
		const view = await until(sub.view, (value) => texts(value).includes("Echo: hello helper"));
		// The sidebar lists the chosen tools; the agent also has `team` (`scope: "subagent"`), offered from the start.
		const agent = view?.docs["pi.agent"] as { tools: string[]; modelTools: { add: string[] } };
		assert.deepEqual(agent.tools, ["bash", "artifact", "remember", "team"]);
		assert.deepEqual(agent.modelTools.add, ["remember", "team"]);
		// The main agent is the team's only entry: a member takes no message or configuration from the browser.
		await assert.rejects(
			sub.configure({ model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }, BACKGROUND_CONTEXT),
			/Team members take no direct messages/,
		);
		await assert.rejects(
			sub.send({ text: "direct child message", requestId: "direct" }, BACKGROUND_CONTEXT),
			/Team members take no direct messages/,
		);
		sub.release();
		const missing = owner.hold(Chat, { session, conversation: 999 }, BACKGROUND_CONTEXT);
		// A failed open leaves its holders waiting (the conversation may appear): the failure names the cause.
		assert.match((await failureOf(missing)).message, /Unknown conversation/);
		missing.release();
	});

	it("archives and restores through the HR manager (hidden from status); the browser cannot", async () => {
		// The previous test's answer of the helper is reported first.
		await until(chat.view, (view) => texts(view).some((text) => text.includes("Echo: hello helper")));
		await mainIdle();
		await askHr("subagent-archive", "archive");
		await until(children.children, (value) => helper(value)?.archived === true);
		await chat.send({ text: "subagent-status", requestId: "status" }, BACKGROUND_CONTEXT);
		const view = await until(chat.view, (value) => Boolean(result(value, "status")));
		const roster = (result(view, "status")?.content[0] as { text: string }).text;
		assert.ok(roster.includes("1 archived (status with a name shows one)."), roster);
		assert.ok(!roster.includes("helper:"), "an archived member is listed only by name");
		await mainIdle();
		await askHr("subagent-restore", "restore");
		await until(children.children, (value) => helper(value)?.archived === undefined);
		// The browser archives nothing: the main agent asks the HR manager.
		const control = owner.hold(SubagentControl, { session }, BACKGROUND_CONTEXT);
		await assert.rejects(
			control.archive({ conversation: child.conversationId, archived: true }, BACKGROUND_CONTEXT),
			/Ask the main agent/,
		);
		control.release();
		// Archiving stops the child's work first.
		const sub = await holdIn(owner, Chat, { session, conversation: child.conversationId }, "participant");
		const work = { action: "send", name: "helper", message: "slow archived" };
		await chat.send({ text: `subagent ${JSON.stringify(work)}`, requestId: "slow-archived" }, BACKGROUND_CONTEXT);
		await until(status.statuses, (value) => value?.[session]?.busy.includes(child.conversationId) === true);
		await mainIdle();
		await askHr("subagent-archive", "archive-busy");
		await until(status.statuses, (value) => value?.[session]?.busy.includes(child.conversationId) === false);
		await until(children.children, (value) => helper(value)?.archived === true);
		// Sending to it again brings it back.
		await chat.send({ text: "subagent-send", requestId: "send-archived" }, BACKGROUND_CONTEXT);
		await until(children.children, (value) => helper(value)?.archived === undefined);
		// The archive stopped its slow work: that is told once, in front of the next message.
		await until(sub.view, (value) =>
			texts(value).some((text) => text.startsWith("Echo: Your last work") && text.endsWith("hello again")),
		);
		// Its answer is reported, and the main agent's turn on it ended, before the next test sends.
		await until(chat.view, (view) => texts(view).some((text) => text.includes("hello again")));
		await mainIdle();
		sub.release();
	});

	it("keeps child work alive through main Stop and compatible reload", async () => {
		const sub = await holdIn(owner, Chat, { session, conversation: child.conversationId }, "participant");
		const work = { action: "send", name: "helper", message: "slow child" };
		await chat.send({ text: `subagent ${JSON.stringify(work)}`, requestId: "slow" }, BACKGROUND_CONTEXT);
		await until(status.statuses, (value) => value?.[session]?.busy.includes(child.conversationId) === true);
		await chat.stop(BACKGROUND_CONTEXT);
		await fixture.server.reload(["subagents"]);
		await until(sub.view, (value) => texts(value).some((text) => text.startsWith("Echo: slow child")), 30_000);
		sub.release();
	});

	it("retains sidebar children without keeping a worker alive, then reopens Durable history", async () => {
		chat.release();
		// The released Chats linger 30 s on the worker, which keeps it alive (Chord's activity counts lingering objects).
		await until(status.statuses, (value) => value?.[session]?.running === false, 60_000);
		const listed = await until(children.children, (value) => helper(value)?.lastEntryId !== undefined);
		assert.equal(helper(listed)?.name, "helper");
		chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		await until(chat.view, (view) => texts(view).some((text) => text.startsWith("[answered, no reply needed]")));
		await chat.send({ text: "subagent-answer", requestId: "answer-again" }, BACKGROUND_CONTEXT);
		await until(chat.view, (view) => texts(view).some((text) => text.startsWith("Echo: slow child")));
		await until(status.statuses, (value) => value?.[session]?.tasks === 0);
	});

	it("loads persisted sidebar children after server restart without starting a worker", async () => {
		await fixture.server.close();
		const restarted = await startServer({
			dataDir: fixture.dataDir,
			port: fixture.server.port,
			fake: true,
			web: false,
		});
		try {
			const client = fixture.browser();
			const list = await holdIn(client, Subagents, {}, "reader");
			const value = await until(list.children, (value) => Boolean(value?.[session]?.length));
			assert.equal(helper(value)?.name, "helper");
			const statuses = await until(
				(await holdIn(client, SessionStatus, {}, "reader")).statuses,
				(value) => value !== undefined,
			);
			assert.equal(statuses?.[session]?.running ?? false, false);
			await client.close(BACKGROUND_CONTEXT);
		} finally {
			await restarted.close();
		}
	});
});

// Pi Mobile 24e3fccdd: spawn takes a cwd (e.g. a git worktree the main agent created first).
describe("a subagent spawned with its own cwd (fake provider)", () => {
	let fixture: Fixture;
	before(async () => {
		fixture = await startFixture();
	});
	after(async () => {
		await fixture?.close();
	});

	it("runs its tools there, and its workspace view and uploads follow", async () => {
		const project = await realpath(fixture.workspace);
		await mkdir(join(project, "worktree"));
		await writeFile(join(project, "worktree", "marker.txt"), "inside\n");
		const owner = fixture.browser();
		const session = (await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: project }, BACKGROUND_CONTEXT))
			.id;
		const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		const children = await holdIn(owner, Subagents, {}, "reader");
		// The HR manager places members (its calls and their results are in its own conversation).
		const staff = (args: object, requestId: string) =>
			chat.send(
				{
					text: `subagent ${JSON.stringify({ action: "hire", message: `staff ${JSON.stringify(args)}` })}`,
					requestId,
				},
				BACKGROUND_CONTEXT,
			);
		const member = { role: "executor", duty: "helps" };
		let hr: RefIn<typeof Chat, "participant"> | undefined;
		const hrView = async () => {
			if (hr) return hr;
			const listed = await until(
				children.children,
				(value) => value?.[session]?.some((each) => each.role === "hr") === true,
			);
			const found = listed![session]!.find((each) => each.role === "hr")!;
			hr = await holdIn(owner, Chat, { session, conversation: found.conversationId }, "participant");
			return hr;
		};

		// A missing directory fails the hire and creates nothing.
		await staff({ action: "hire", name: "bad", ...member, cwd: "missing" }, "missing");
		await until((await hrView()).view, (view) =>
			texts(view).some((text) => text.includes("cwd missing is not an existing directory")),
		);
		await staff({ action: "hire", name: "file", ...member, cwd: "worktree/marker.txt" }, "file");
		await until((await hrView()).view, (view) =>
			texts(view).some((text) => text.includes("cwd worktree/marker.txt is not an existing directory")),
		);
		assert.deepEqual(
			(await until(children.children, (value) => value !== undefined))?.[session]?.map((each) => each.name),
			["hr"],
		);

		// A relative cwd resolves against the session's (the HR manager follows it).
		const agent = await hire(chat, children, session, {
			name: "wt",
			cwd: "worktree",
			tools: ["bash"],
			message: "bash",
		});
		assert.deepEqual(
			agent.location,
			{ cwd: join(project, "worktree"), env: null },
			"the sidebar listing carries the subagent's own location",
		);
		// Only the HR manager places a member; configure places it again (here where it is).
		await staff({ action: "configure", name: "wt", tools: ["bash"], cwd: "worktree" }, "configure");
		await until((await hrView()).view, (value) => texts(value).includes("Configured wt."));
		await chat.send(
			{ text: `subagent ${JSON.stringify({ action: "status" })}`, requestId: "status" },
			BACKGROUND_CONTEXT,
		);
		const status = await until(chat.view, (value) => Boolean(result(value, "status")));
		assert.ok(
			(result(status, "status")?.content[0] as { text: string }).text.includes(
				` · in ${join(project, "worktree")} · helps`,
			),
		);

		// Its bash ran in the worktree.
		const sub = await holdIn(owner, Chat, { session, conversation: agent.conversationId }, "participant");
		const child = await until(sub.view, (value) =>
			(value?.entries ?? []).some((entry) => entry.model?.some((message) => message.role === "toolResult")),
		);
		const pwd = (child?.entries ?? [])
			.flatMap((entry) => entry.model ?? [])
			.find((message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "bash");
		assert.match(pwd?.content.map((part) => (part.type === "text" ? part.text : "")).join() ?? "", /\/worktree\s*$/);
		sub.release();

		// The workspace panel of each viewed conversation lists its own working directory.
		const list = async (conversation: number) => {
			const workspace = owner.hold(Workspace, { session, conversation }, BACKGROUND_CONTEXT);
			try {
				const listing = await workspace.query({ kind: "list", path: "" }, BACKGROUND_CONTEXT);
				assert(listing.kind === "list");
				return listing.entries.map((entry) => entry.name);
			} finally {
				workspace.release();
			}
		};
		assert.deepEqual(await list(agent.conversationId), ["marker.txt"]);
		assert.deepEqual(await list(1), ["worktree"]);

		// An upload in the subagent's view lands in its directory.
		const upload = await fixture.http(
			`/workspace-upload?${new URLSearchParams({ session, conversation: String(agent.conversationId), path: "", name: "up.txt" })}`,
			{ method: "POST", headers: { Origin: `http://127.0.0.1:${fixture.server.port}` }, body: "uploaded" },
		);
		assert.equal(upload.status, 200, upload.body);
		assert.equal(await readFile(join(project, "worktree", "up.txt"), "utf8"), "uploaded");
		hr?.release();
		chat.release();
		children.release();
	});
});

describe("subagents with code mode (fake provider)", () => {
	let fixture: Fixture;
	let owner: Host;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;
	let session: string;
	let sent = 0;
	/** Sends `subagent <args>` and waits for that call's result. */
	const subagent = async (args: object): Promise<ToolResultMessage> => {
		const count = results(chat.view.value).length;
		await chat.send(
			{ text: `subagent ${JSON.stringify(args)}`, requestId: `codemode-${++sent}` },
			BACKGROUND_CONTEXT,
		);
		return results(await until(chat.view, (view) => results(view).length > count)).at(-1)!;
	};
	let hr: RefIn<typeof Chat, "participant"> | undefined;
	const staffResults = (view: ConversationView | null | undefined) =>
		(view?.entries ?? [])
			.flatMap((entry) => entry.model ?? [])
			.filter(
				(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "staff",
			);
	/** Has the HR manager run `staff <args>` (the main agent asks it to) and returns that call's result. */
	const staff = async (args: object): Promise<ToolResultMessage> => {
		const count = staffResults(hr?.view.value).length;
		await chat.send(
			{
				text: `subagent ${JSON.stringify({ action: "hire", message: `staff ${JSON.stringify(args)}` })}`,
				requestId: `codemode-${++sent}`,
			},
			BACKGROUND_CONTEXT,
		);
		if (!hr) {
			const listed = await until(
				children.children,
				(value) => value?.[session]?.some((each) => each.role === "hr") === true,
			);
			const found = listed![session]!.find((each) => each.role === "hr")!;
			hr = await holdIn(owner, Chat, { session, conversation: found.conversationId }, "participant");
		}
		return staffResults(await until(hr.view, (view) => staffResults(view).length > count)).at(-1)!;
	};
	/** Waits until `name`'s answer was reported and the main agent's turn on it ended, so it cannot race a later send. */
	const reported = (name: string) =>
		until(
			chat.view,
			(view) =>
				texts(view).includes(`<sender kind="subagent" name="${name}"/>`) &&
				!(view?.docs["pi.live"] as { run?: unknown } | undefined)?.run,
		);
	/** The prompt sections in effect at the end of the conversation: its system messages replayed in order. */
	const sections = (view: ConversationView | null | undefined): Record<string, string> => {
		const current: Record<string, string> = {};
		for (const entry of view?.entries ?? [])
			for (const message of entry.model ?? []) {
				if (message.role !== "system") continue;
				for (const [key, value] of Object.entries(message.sections ?? {})) {
					if (value === null) delete current[key];
					else current[key] = value;
				}
			}
		return current;
	};
	/** Sends probes until the worker applied the settings file (its observer is asynchronous). */
	const settle = async (ready: (view: ConversationView) => boolean): Promise<ConversationView> => {
		for (let attempt = 0; attempt < 20; attempt++) {
			const count = chat.view.value?.entries.length ?? 0;
			await chat.send({ text: `probe ${attempt}`, requestId: `codemode-${++sent}` }, BACKGROUND_CONTEXT);
			const view = await until(
				chat.view,
				(value) =>
					(value?.entries.length ?? 0) > count + 1 &&
					!(value?.docs["pi.live"] as { run?: unknown } | undefined)?.run,
			);
			if (ready(view!)) return view!;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		throw new Error("the worker never applied the settings change");
	};
	const results = (view: ConversationView | null | undefined) =>
		(view?.entries ?? [])
			.flatMap((entry) => entry.model ?? [])
			.filter(
				(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "subagent",
			);
	const text = (message: ToolResultMessage | undefined) =>
		(message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

	before(async () => {
		fixture = await startFixture();
		await writeFile(join(fixture.workspace, "marker.txt"), "inside\n");
		owner = fixture.browser();
		session = (
			await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT)
		).id;
		chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		children = await holdIn(owner, Subagents, {}, "reader");
	});
	after(async () => {
		hr?.release();
		await fixture?.close();
	});

	it("validates tools against the caller's own, session-level ones excluded", async () => {
		const member = { action: "hire", role: "executor", duty: "helps" };
		const bad = await staff({ ...member, name: "bad", tools: ["codemode", "bogus"] });
		assert.equal(bad.isError, true);
		assert.match(text(bad), /^Unknown tools: bogus\. Choose from the main agent's tools: .*\bcodemode\b/);
		const main = await staff({ ...member, name: "bad", tools: ["subagent", "rename_session"] });
		assert.match(text(main), /^Unknown tools: subagent, rename_session\. /);
		const chosen = await staff({ ...member, name: "chosen", tools: ["bash", "codemode"] });
		assert.deepEqual((chosen.details as { tools?: string[] }).tools, ["bash", "codemode"]);
		await subagent({ action: "send", name: "chosen", message: "x" });
		await reported("chosen");
	});

	it("gives all the caller's tools by default; a script calls its tools and the tools behind code mode", async () => {
		// The subagent's script reads with a coding tool, then starts one-shot agents (`agent` is script-only:
		// `callers: ["tools"]`), which may get code mode too, but not the tools that work only in the main conversation.
		const script = [
			'const read = await tools.read({ path: "marker.txt" });',
			'const answer = await tools.agent({ prompt: \'json {"n":1}\', schema: { type: "object" } });',
			'const nested = await tools.agent({ prompt: \'json {"n":2}\', schema: { type: "object" }, tools: ["codemode", "read"] });',
			"let refused;",
			'try { await tools.agent({ prompt: "x", schema: {}, tools: ["subagent"] }); } catch (error) { refused = String(error.message ?? error); }',
			"return { read, answer, nested, refused };",
		].join("\n");
		const hired = await staff({ action: "hire", name: "coder", role: "executor", duty: "writes scripts" });
		assert.equal(hired.isError, false, text(hired));
		const given = (hired.details as { tools?: string[] }).tools ?? [];
		for (const each of ["read", "bash", "codemode", "history_search", "location_move"])
			assert.ok(given.includes(each), each);
		for (const each of ["subagent", "rename_session", "team", "agent"]) assert.ok(!given.includes(each), each);
		await subagent({ action: "send", name: "coder", message: `codemode ${script}` });
		const listed = await until(children.children, (value) =>
			Boolean(value?.[session]?.some((each) => each.name === "coder")),
		);
		const coder = listed![session]!.find((each) => each.name === "coder")!;
		const sub = await holdIn(owner, Chat, { session, conversation: coder.conversationId }, "participant");
		const view = await until(sub.view, (value) =>
			(value?.entries ?? []).some((entry) =>
				entry.model?.some((message) => message.role === "toolResult" && message.toolName === "codemode"),
			),
		);
		const ran = (view?.entries ?? [])
			.flatMap((entry) => entry.model ?? [])
			.find(
				(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "codemode",
			);
		assert.equal(ran?.isError, false, text(ran));
		const output = text(ran);
		assert.match(output, /^Script completed/);
		const value = JSON.parse(output.slice(output.indexOf("{"))) as {
			read: string;
			answer: unknown;
			nested: unknown;
			refused: string;
		};
		assert.match(value.read, /inside/);
		assert.deepEqual(value.answer, { n: 1 });
		assert.deepEqual(value.nested, { n: 2 });
		assert.match(value.refused, /^Unknown tools: subagent\. Choose from your own tools: /);
		// The script-only tools were enabled by name before the script started; the model is still offered its choice.
		const tools = (sub.view.value?.docs["pi.agent"] as { tools: string[] }).tools;
		assert.ok(tools.includes("agent"), tools.join());
		await reported("coder");
		await until(children.children, (value) =>
			Boolean(value?.[session]?.find((each) => each.name === "coder")?.tools.includes("codemode")),
		);
		sub.release();
	});

	it("reaches only the MCP servers it is granted, also ones installed after the spawn", async () => {
		// The server connects after `coder` was spawned: the worker adds its tools to the subagent's tool list, for the
		// servers a member's grants name (none yet: the tool is not offered, as in a fresh member).
		await writeFile(
			join(fixture.dataDir, "mcp.json"),
			JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [MCP_FIXTURE] } } }),
		);
		const mcp = await holdIn(owner, Mcp, {}, "owner");
		await until(mcp.instances, (instances) => instances.some((item) => item.status === "connected"));
		const coder = (await until(children.children, (value) => Boolean(value?.[session]?.length)))![session]!.find(
			(each) => each.name === "coder",
		)!;
		const sub = await holdIn(owner, Chat, { session, conversation: coder.conversationId }, "participant");
		const scripts = () =>
			(sub.view.value?.entries ?? [])
				.flatMap((entry) => entry.model ?? [])
				.filter(
					(message): message is ToolResultMessage =>
						message.role === "toolResult" && message.toolName === "codemode",
				);
		const run = async (script: string) => {
			const before = scripts().length;
			await subagent({ action: "send", name: "coder", message: `codemode ${script}` });
			await until(sub.view, () => scripts().length > before);
			return scripts().at(-1);
		};
		const denied = await run('return await tools.mcp__files__echo({ text: "before" });');
		assert.equal(denied?.isError, true);
		assert.match(text(denied), /mcp__files__echo does not exist/);
		await reported("coder");
		// Granted through the HR manager: the server's tools enter the member's tool set.
		const granted = await staff({ action: "configure", name: "coder", mcp: ["files"] });
		assert.equal(granted.isError, false, text(granted));
		assert.deepEqual((granted.details as { mcp?: string[] }).mcp, ["files"]);
		const ran = await run('return await tools.mcp__files__echo({ text: "from coder" });');
		assert.equal(ran?.isError, false, text(ran));
		assert.match(text(ran), /echo: from coder$/);
		await reported("coder");
		sub.release();
		mcp.release();
	});

	it("leaves code mode out while the codemode setting is off, and refuses choosing it", async () => {
		await writeFile(join(fixture.dataDir, "settings.json"), JSON.stringify({ codemode: false }));
		await settle((view) => sections(view).codemode === undefined);
		const member = { action: "hire", role: "executor", duty: "helps" };
		const refused = await staff({ ...member, name: "off", tools: ["codemode"] });
		assert.equal(refused.isError, true);
		assert.match(text(refused), /^Unknown tools: codemode\. Choose from the main agent's tools: /);
		const plain = await staff({ ...member, name: "plain" });
		const given = (plain.details as { tools?: string[] }).tools ?? [];
		assert.ok(given.includes("read") && !given.includes("codemode"), given.join());
	});
});
