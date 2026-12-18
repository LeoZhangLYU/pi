// Member-level isolation (fake provider): a team member starts with no skills and no owner MCP servers unless the HR
// manager grants it some, and a member's file tools stay out of p2's data directory (the main agent's do not).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { PromptResources } from "../../plugins/prompt/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { type Child, Subagents } from "../../plugins/subagents/contract.ts";
import type { RefIn } from "../../src/runtime/chord.ts";
import { type Fixture, holdIn, startFixture, until } from "./helpers.ts";

/** The system sections in effect: the latest value of each, replayed from the system messages. */
function sections(view: ConversationView | null | undefined): Record<string, string> {
	const result: Record<string, string> = {};
	for (const entry of view?.entries ?? []) {
		for (const message of entry.model ?? []) {
			if (message.role !== "system" || !("sections" in message)) continue;
			for (const [key, value] of Object.entries(
				(message as { sections?: Record<string, string | null> }).sections ?? {},
			)) {
				if (value === null) delete result[key];
				else result[key] = value;
			}
		}
	}
	return result;
}

/** The tool results named `name` in `view`. */
function toolResults(view: ConversationView | null | undefined, name: string): ToolResultMessage[] {
	return (view?.entries ?? [])
		.flatMap((entry) => entry.model ?? [])
		.filter((message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === name);
}

const text = (message: ToolResultMessage | undefined) =>
	(message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

describe("member-level isolation (fake provider)", () => {
	let fixture: Fixture;
	let chat: RefIn<typeof Chat, "participant">;
	let children: RefIn<typeof Subagents, "reader">;
	let session: string;
	let sent = 0;
	let hr: RefIn<typeof Chat, "participant"> | undefined;

	const results = (view: ConversationView | null | undefined) => toolResults(view, "subagent");
	/** Sends `subagent <json>` as the owner and waits for that call's result. */
	const subagent = async (call: object): Promise<ToolResultMessage> => {
		const before = results(chat.view.value).length;
		await chat.send(
			{ text: `subagent ${JSON.stringify(call)}`, requestId: `isolation-${++sent}` },
			BACKGROUND_CONTEXT,
		);
		return results(await until(chat.view, (view) => results(view).length > before)).at(-1)!;
	};
	/** Has the HR manager run `staff <args>` (the main agent asks it to) and returns that call's result. */
	const staff = async (args: object): Promise<ToolResultMessage> => {
		const count = toolResults(hr?.view.value, "staff").length;
		await subagent({ action: "hire", message: `staff ${JSON.stringify(args)}` });
		if (!hr) {
			const listed = await until(
				children.children,
				(value) => value?.[session]?.some((each) => each.role === "hr") === true,
			);
			hr = await holdIn(
				fixture.browser(),
				Chat,
				{ session, conversation: listed![session]!.find((each) => each.role === "hr")!.conversationId },
				"participant",
			);
		}
		return toolResults(await until(hr.view, (view) => toolResults(view, "staff").length > count), "staff").at(-1)!;
	};
	const member = (value: Record<string, Child[]> | undefined, name: string): Child | undefined =>
		value?.[session]?.find((each) => each.name === name);
	/** A member's conversation held as a participant. */
	const memberChat = async (name: string): Promise<RefIn<typeof Chat, "participant">> => {
		const listed = await until(children.children, (value) => Boolean(member(value, name)));
		return holdIn(
			fixture.browser(),
			Chat,
			{ session, conversation: member(listed, name)!.conversationId },
			"participant",
		);
	};
	/** Gives `name` a message and waits until its answer ended. */
	const give = async (sub: RefIn<typeof Chat, "participant">, name: string, message: string) => {
		const before = sub.view.value?.entries.length ?? 0;
		await subagent({ action: "send", name, message });
		return until(
			sub.view,
			(value) =>
				(value?.entries.length ?? 0) > before && !(value?.docs["pi.live"] as { run?: unknown } | undefined)?.run,
		);
	};

	before(async () => {
		fixture = await startFixture();
		await writeFile(join(fixture.dataDir, "AGENTS.md"), "Global rule.");
		for (const [name, description] of [
			["deploy", "Deploys."],
			["audit", "Audits."],
		]) {
			await mkdir(join(fixture.dataDir, "skills", name), { recursive: true });
			await writeFile(
				join(fixture.dataDir, "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${description}\n---\nRun ${name}.`,
			);
		}
		const owner = fixture.browser();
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

	it("hires a member with no skills and no MCP servers unless it is granted them", async () => {
		const hired = await staff({ action: "hire", name: "plain", role: "executor", duty: "helps" });
		assert.equal(hired.isError, false, text(hired));
		assert.deepEqual((hired.details as { skills?: string[] }).skills, []);
		assert.deepEqual((hired.details as { mcp?: string[] }).mcp, []);
		const sub = await memberChat("plain");
		const view = await give(sub, "plain", "hi");
		// No grants: the member's prompt has no `<available_skills>` (the main agent's lists both).
		assert.doesNotMatch(sections(view).skills ?? "", /<available_skills>/);
		assert.ok(
			sections(chat.view.value)?.skills?.includes("<available_skills>"),
			"the main agent's prompt lists them",
		);
		sub.release();
	});

	it("shows a member only the skills it is granted, in its prompt and in /skill:", async () => {
		const configured = await staff({ action: "configure", name: "plain", skills: ["deploy"] });
		assert.equal(configured.isError, false, text(configured));
		assert.deepEqual((configured.details as { skills?: string[] }).skills, ["deploy"]);
		const sub = await memberChat("plain");
		const view = await give(sub, "plain", "again");
		const skills = sections(view).skills ?? "";
		assert.match(skills, /<name>deploy<\/name>/);
		assert.doesNotMatch(skills, /<name>audit<\/name>/);
		// `/skill:` expands only what it is granted: a granted name, then an ungranted one (left as typed).
		const resources = await holdIn(
			fixture.browser(),
			PromptResources,
			{ session, conversation: member(children.children.value, "plain")!.conversationId },
			"participant",
		);
		const expanded = await resources.expand({ text: "/skill:deploy go" }, BACKGROUND_CONTEXT);
		assert.equal(expanded.skill?.name, "deploy");
		assert.match(expanded.text, /Run deploy\./);
		assert.deepEqual(await resources.expand({ text: "/skill:audit now" }, BACKGROUND_CONTEXT), {
			text: "/skill:audit now",
		});
		resources.release();
		sub.release();
	});

	it("refreshes an open skill list on grants and revocations without a file change", async () => {
		const resources = await holdIn(
			fixture.browser(),
			PromptResources,
			{ session, conversation: member(children.children.value, "plain")!.conversationId },
			"participant",
		);
		try {
			await until(resources.skills, (skills) => skills.some((skill) => skill.name === "deploy"));
			for (const skills of [["audit", "deploy"], ["audit", "audit"], []]) {
				const expected = [...new Set(skills)];
				const changed = await staff({ action: "configure", name: "plain", skills });
				assert.equal(changed.isError, false, text(changed));
				await until(resources.skills, (list) => list.length === expected.length, 5000);
				assert.deepEqual(resources.skills.value.map((skill) => skill.name).sort(), expected);
			}
		} finally {
			resources.release();
		}
	});

	it("checks project skills at the new or retained member location", async () => {
		const cwd = join(fixture.workspace, "other");
		const directory = join(cwd, ".pi", "skills", "local-only");
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, "SKILL.md"),
			"---\nname: local-only\ndescription: Local only.\n---\nLocal instructions.",
		);
		const name = "local";
		const skills = ["local-only"];
		const hired = await staff({ action: "hire", name, role: "executor", duty: "helps", cwd, skills });
		assert.equal(hired.isError, false, text(hired));
		const configured = await staff({ action: "configure", name, skills });
		assert.equal(configured.isError, false, text(configured));
		const sub = await memberChat(name);
		const view = await give(sub, name, "hi");
		assert.match(sections(view).skills ?? "", /<name>local-only<\/name>/);
		const refused = await staff({ action: "configure", name, followSession: true, skills });
		assert.match(text(refused), /Unknown skills: local-only/);
		sub.release();
	});

	it("denies a member's file tools the data directory; the main agent reads it", async () => {
		const sub = await memberChat("plain");
		const reading = async (path: string) => {
			const count = toolResults(sub.view.value, "read").length;
			await subagent({ action: "send", name: "plain", message: `read ${JSON.stringify({ path })}` });
			return toolResults(await until(sub.view, (value) => toolResults(value, "read").length > count), "read").at(-1);
		};
		const denied = await reading(join(fixture.dataDir, "auth.json"));
		assert.equal(denied?.isError, true, text(denied));
		assert.match(text(denied) ?? "", /private|permission/i);
		// The member's own team directory and the shared skills are the exceptions.
		const own = await reading(join(fixture.dataDir, "sessions", session, "team", "plain", "AGENTS.md"));
		assert.equal(own?.isError, false, text(own));
		const skill = await reading(join(fixture.dataDir, "skills", "deploy", "SKILL.md"));
		assert.equal(skill?.isError, false, text(skill));
		assert.match(text(skill) ?? "", /Run deploy\./);
		// The main agent is no member: its own read of the same file works.
		const count = toolResults(chat.view.value, "read").length;
		await chat.send(
			{ text: `read ${JSON.stringify({ path: join(fixture.dataDir, "auth.json") })}`, requestId: "read-auth" },
			BACKGROUND_CONTEXT,
		);
		const main = toolResults(await until(chat.view, (value) => toolResults(value, "read").length > count), "read").at(
			-1,
		);
		assert.notEqual(main?.isError, true, text(main));
		sub.release();
	});

	it("keeps a fixed member's open resources at its directory when the session moves away", async () => {
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const status = await holdIn(owner, SessionStatus, {}, "reader");
		const cwd = join(fixture.workspace, "other");
		await until(status.statuses, (value) => value?.[session]?.tasks === 0);
		const root = await holdIn(owner, PromptResources, { session, conversation: 1 }, "participant");
		const hasLocal = (skills: readonly { name: string }[]) => skills.some((skill) => skill.name === "local-only");
		await sessions.relocate({ id: session, cwd, env: null }, BACKGROUND_CONTEXT);
		await until(root.skills, hasLocal);
		const resources = await holdIn(
			owner,
			PromptResources,
			{
				session,
				conversation: member(children.children.value, "local")!.conversationId,
			},
			"participant",
		);
		try {
			await until(resources.skills, (list) => list.some((skill) => skill.name === "local-only"));
			await sessions.relocate({ id: session, cwd: fixture.workspace, env: null }, BACKGROUND_CONTEXT);
			await until(root.skills, (skills) => !hasLocal(skills) && skills.length > 0);
			await writeFile(
				join(cwd, ".pi", "skills", "local-only", "SKILL.md"),
				"---\nname: local-only\ndescription: Updated.\n---\nNew instructions.",
			);
			await until(resources.skills, (list) => list.some((skill) => skill.description === "Updated."), 6000);
		} finally {
			root.release();
			resources.release();
			sessions.release();
			status.release();
		}
	});
});
