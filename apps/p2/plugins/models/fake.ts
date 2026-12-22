// The fake provider of demo and test mode (P2_FAKE, `startServer({ fake: true })`): prompts that make the faux model
// call a tool (SCRIPTED and the `<tool> <json>` forms), a fired scheduled task handed to its manager, one-shot agents'
// sample answers, compaction summaries, and echoes otherwise.
import { appendFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { type CreateModelsOptions, createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { SENDER_PREFIX } from "@p2/app/v1";

// Fake-mode prompts that make the faux model call one tool; anything else is echoed.
const SCRIPTED: Record<string, () => ReturnType<typeof fauxToolCall>> = {
	tool: () => fauxToolCall("read", { path: "fixture.txt" }),
	write: () => fauxToolCall("write", { path: "created.txt", content: "before\n" }),
	edit: () => fauxToolCall("edit", { path: "created.txt", edits: [{ oldText: "before", newText: "after" }] }),
	bash: () => fauxToolCall("bash", { command: "pwd" }),
	"send-file": () => fauxToolCall("send_file", { path: "created.txt" }),
	artifact: () =>
		fauxToolCall("artifact", {
			name: "demo",
			title: "Demo artifact",
			type: "html",
			content: "<!doctype html><title>Demo</title><h1>Artifact demo</h1>",
		}),
	// Staffing goes through the HR manager: the main agent asks it to hire, and the fake HR manager runs the `staff`
	// call its request spells out (`staff <json>`). With `greet`, the main agent then gives the new member its first
	// work (`hello <name>`) once the HR manager reports (see `greeting`), as the one-call spawn it replaces did.
	subagent: () => hire({ name: "helper", thinkingLevel: "high", tools: ["read"], greet: true }),
	"subagent-configure": () =>
		askHr({
			action: "configure",
			name: "helper",
			model: "faux/faux-1",
			thinkingLevel: "high",
			tools: ["bash", "artifact"],
		}),
	"subagent-second": () => hire({ name: "second", tools: ["read"], greet: true }),
	"subagent-answer": () => fauxToolCall("subagent", { action: "answer", name: "helper" }),
	"subagent-send": () => fauxToolCall("subagent", { action: "send", name: "helper", message: "hello again" }),
	"subagent-archive": () => askHr({ action: "archive", name: "helper" }),
	"subagent-restore": () => askHr({ action: "restore", name: "helper" }),
	"subagent-status": () => fauxToolCall("subagent", { action: "status" }),
	"subagent-bad": () => hire({ name: "bad", model: "nope/missing" }),
	// Code mode: a script whose nested calls are two tools (codemode plugin).
	codemode: () =>
		fauxToolCall("codemode", {
			code: [
				'const written = await tools.bash({ command: "echo first >> codemode.log; printf written" }).then((result) => result.output);',
				'const read = await tools.read({ path: "codemode.log" });',
				'text("bash: " + written);',
				"return read;",
			].join("\n"),
		}),
	// Code mode across a worker restart: the slow middle call is interrupted, the script catches it and continues.
	"codemode-restart": () =>
		fauxToolCall("codemode", {
			code: [
				'const one = (await tools.bash({ command: "echo one >> codemode.log; printf one" })).output;',
				"let two;",
				// SIGKILL 不会终止独立进程组里的命令。先记录启动，再用 sleep 替换 shell，避免重启后补写日志。
				'try { two = (await tools.bash({ command: "echo two >> codemode-starts.log && printf two && exec sleep 5" })).output; }',
				'catch (error) { two = "two failed: " + error.message; }',
				'const three = (await tools.bash({ command: "echo three >> codemode.log; printf three" })).output;',
				'return [one, two, three].join(" | ");',
			].join("\n"),
		}),
	"slow-tool": () => fauxToolCall("bash", { command: "printf tool-running; sleep 4; printf tool-finished" }),
};

/** The system prompt of a one-shot agent (plugins/agent) ends its instructions with its schema on this line's end. */
const ONE_SHOT_SCHEMA = "matching this JSON Schema, without prose or code fences:\n";

/** The main agent asks the HR manager to run `staff <call>`: the fake HR manager makes exactly that call. */
const askHr = (call: object) => fauxToolCall("subagent", { action: "hire", message: `staff ${JSON.stringify(call)}` });

/** What `staff hire` takes, plus `greet`: the first work the main agent gives the member once it is hired. */
export type FakeHire = { name: string; greet?: boolean | string } & Record<string, unknown>;

/** The main agent asks the HR manager to hire an executor `member` (a name and what else `staff hire` takes). */
const hire = (member: FakeHire) => askHr({ action: "hire", role: "executor", duty: "helps", ...member });

/**
 * The main agent's next call after the HR manager's report of a hire with `greet`: it gives the new member its first
 * work, `greet` itself when it is text, else `hello <name>`. The report is the fake HR manager's echo of its request
 * (`Echo: staff <json>`).
 */
function greeting(text: string): ReturnType<typeof fauxToolCall> | undefined {
	const report = /^\[answered, no reply needed\] Echo: staff (\{.*\})$/s.exec(text);
	if (!report) return undefined;
	try {
		const call = JSON.parse(report[1]!) as { action?: string; name?: string; greet?: boolean | string };
		if (call.action !== "hire" || !call.greet || !call.name) return undefined;
		const message = typeof call.greet === "string" ? call.greet : `hello ${call.name}`;
		return fauxToolCall("subagent", { action: "send", name: call.name, message });
	} catch {
		return undefined;
	}
}

/** A scheduled task firing into the main conversation: the main agent hands the prompt to the manager it names. */
function firedTask(text: string): ReturnType<typeof fauxToolCall> | undefined {
	const trigger = /^\[定时任务\] [^\n]*\n\n([\s\S]+)\n\n请把这件事交给团队里的经理「(.+?)」/.exec(text);
	return trigger === null
		? undefined
		: fauxToolCall("subagent", { action: "send", name: trigger[2]!, message: trigger[1]! });
}

/** The text of a user message, without the sender block in front. */
function userText(message: Message | undefined): string {
	if (message?.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	const first = message.content[0];
	const parts =
		first?.type === "text" && first.text.startsWith(SENDER_PREFIX) ? message.content.slice(1) : message.content;
	return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** A one-shot agent's answer schema, from its conversation's system messages. */
function oneShotSchema(messages: readonly Message[]): unknown {
	for (const message of messages) {
		if (message.role !== "system") continue;
		const texts = [
			typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""),
			...Object.values(message.sections ?? {}).flatMap((section) => (section ? [section] : [])),
		];
		for (const text of texts) {
			const at = text.indexOf(ONE_SHOT_SCHEMA);
			if (at >= 0) return JSON.parse(text.slice(at + ONE_SHOT_SCHEMA.length).split("\n")[0] ?? "null");
		}
	}
	return undefined;
}

/**
 * A small value matching a JSON Schema: the first enum value, every property, one array item, empty strings and
 * minimums. Enough for code mode workflow scripts to run end to end in fake mode (docs/workflows.md).
 */
function sampleOf(schema: unknown): unknown {
	if (typeof schema !== "object" || schema === null) return null;
	const spec = schema as Record<string, unknown>;
	if (Array.isArray(spec.enum)) return spec.enum[0];
	if ("const" in spec) return spec.const;
	switch (spec.type) {
		case "object":
			return Object.fromEntries(
				Object.entries((spec.properties ?? {}) as Record<string, unknown>).map(([key, value]) => [
					key,
					sampleOf(value),
				]),
			);
		case "array":
			return spec.maxItems === 0 ? [] : [sampleOf(spec.items)];
		case "string":
			return "x".repeat(typeof spec.minLength === "number" ? spec.minLength : 0);
		case "integer":
		case "number":
			return typeof spec.minimum === "number" ? spec.minimum : 0;
		case "boolean":
			return false;
		default:
			return null;
	}
}

// Explicit demo/test mode. Responses depend on committed input, not a volatile
// queue position, so reopening an interrupted request is deterministic.
// Tests set P2_FAKE_REQUESTS (via workerEnv) to a file that receives each request's messages as one JSON line.
export function createFakeModels(options: CreateModelsOptions = {}) {
	const requests = process.env.P2_FAKE_REQUESTS;
	const models = createModels(options);
	const faux = fauxProvider({ api: "p2-faux", tokensPerSecond: 200, tokenSize: { min: 4, max: 4 } });
	models.setProvider({
		...faux.provider,
		streamSimple(model, context, options) {
			if (requests) {
				const messages = context.messages.map((message) => ({
					role: message.role,
					content:
						typeof message.content === "string"
							? message.content
							: message.content.map((part) =>
									part.type === "image" ? { type: "image", mimeType: part.mimeType } : part,
								),
				}));
				appendFileSync(requests, `${JSON.stringify(messages)}\n`);
			}
			faux.appendResponses([
				(transcript) => {
					// A compaction's summarization request reads a transcript in its user message: answer with a short
					// structured summary. Echoing the request back would stream the whole serialized conversation (minutes
					// at the faux rate) while a blocking threshold compaction holds the run.
					const summarize = transcript.messages.some(
						(message) =>
							message.role === "system" &&
							(typeof message.content === "string" ? message.content : "").startsWith(
								"You are a context summarization assistant",
							),
					);
					if (summarize)
						return fauxAssistantMessage([
							fauxText(
								[
									"## Goal",
									"Continue the conversation; earlier history was summarized.",
									"",
									"## Progress",
									"### Done",
									"- [x] Everything before this point.",
									"",
									"## Next Steps",
									"1. Continue from the newest messages.",
								].join("\n"),
							),
						]);
					const text = userText(transcript.messages.findLast((message) => message.role === "user"));
					const systemPrompt = transcript.messages.find((message) => message.role === "system");
					const systemText =
						systemPrompt?.role === "system"
							? typeof systemPrompt.content === "string"
								? systemPrompt.content
								: systemPrompt.content.map((part) => part.text).join("")
							: "";
					const systemRole = /^P2_SYSTEM_TEAM_ROLE=(manager|operator|developer|reviewer)/.exec(systemText)?.[1];
					if (systemRole) {
						const answer =
							systemRole === "manager"
								? {
										kind: "plan",
										plan: {
											operator: "Confirm this scope",
											developer: "Prepare one Unicode sample",
											reviewer: "Verify the frozen sample",
										},
									}
								: systemRole === "operator"
									? { kind: "scope", applicable: true }
									: systemRole === "developer"
										? { kind: "sample", sample: "A😀", expected: 2 }
										: { kind: "review", passed: true };
						return fauxAssistantMessage([fauxText(JSON.stringify(answer))]);
					}
					if (text.startsWith("empty-result ")) {
						if (text === "empty-result delegate" && transcript.messages.at(-1)?.role === "user")
							return fauxAssistantMessage(
								[fauxToolCall("delegate", { action: "send", name: "runner", message: "slow-tool" })],
								{ stopReason: "toolUse" },
							);
						if (text === "empty-result read" && transcript.messages.at(-1)?.role === "user")
							return fauxAssistantMessage([SCRIPTED.tool!()], { stopReason: "toolUse" });
						return fauxAssistantMessage(text === "empty-result whitespace" ? [fauxText(" \n")] : []);
					}
					if (text.startsWith("[补交结果]")) {
						const previous = userText(transcript.messages.filter((message) => message.role === "user").at(-2));
						if (previous === "empty-result twice" || previous === "empty-result delegate")
							return fauxAssistantMessage([]);
						if (previous === "empty-result tool")
							return fauxAssistantMessage([SCRIPTED.write!()], { stopReason: "toolUse" });
						if (previous === "empty-result slow")
							return fauxAssistantMessage([fauxText("waiting ".repeat(2000))]);
						return fauxAssistantMessage([fauxText(`Result: ${previous}`)]);
					}
					// `model-error`: the model request fails, for the error paths (`run_failed` notices and failure forwarding).
					if (text === "model-error")
						return fauxAssistantMessage([], { stopReason: "error", errorMessage: "fixture model error" });
					// A one-shot agent answers a small value matching its schema, unless its task is a `json …` or `slow…`
					// test prompt (exact answers, retries with non-JSON echoes, a long stream to stop).
					const schema = oneShotSchema(transcript.messages);
					const task = userText(transcript.messages.find((message) => message.role === "user"));
					if (schema !== undefined && !task.startsWith("json ") && !task.startsWith("slow"))
						return fauxAssistantMessage([fauxText(JSON.stringify(sampleOf(schema)))]);
					// `steps`: a turn as real models make them: thinking and a call, words and another call, thinking and the
					// answer (the transcript's stability tests).
					if (text === "steps") {
						const asked = transcript.messages.findLastIndex((message) => message.role === "user");
						const results = transcript.messages
							.slice(asked + 1)
							.filter((message) => message.role === "toolResult").length;
						if (results === 0)
							return fauxAssistantMessage(
								[
									fauxThinking(`Planning the steps. ${"Looking at the files first. ".repeat(12)}`),
									fauxToolCall("read", { path: "fixture.txt" }),
								],
								{ stopReason: "toolUse" },
							);
						if (results === 1)
							return fauxAssistantMessage(
								[
									fauxText(`The first read is done. ${"Reading it once more to be sure. ".repeat(6)}`),
									fauxToolCall("read", { path: "fixture.txt" }),
								],
								{ stopReason: "toolUse" },
							);
						return fauxAssistantMessage([
							fauxThinking(`Wrapping up. ${"Both reads agree. ".repeat(12)}`),
							fauxText(`Echo: steps. ${"Both reads show the same text, so the file is stable. ".repeat(8)}`),
						]);
					}
					// `inline-steps`: a call, an inline artifact, another call, the answer (the artifact shows in place, between
					// two wheels).
					if (text === "inline-steps") {
						const asked = transcript.messages.findLastIndex((message) => message.role === "user");
						const results = transcript.messages
							.slice(asked + 1)
							.filter((message) => message.role === "toolResult").length;
						const steps = [
							() => fauxToolCall("read", { path: "fixture.txt" }),
							() =>
								fauxToolCall("artifact", {
									name: "steps",
									title: "Steps",
									type: "markdown",
									content: "# Between the calls\n\nShown where it was made.",
									inline: true,
								}),
							() => fauxToolCall("read", { path: "fixture.txt" }),
						];
						const next = steps[results];
						if (next) return fauxAssistantMessage([next()], { stopReason: "toolUse" });
						return fauxAssistantMessage([fauxText("Echo: inline-steps. The artifact is above.")]);
					}
					// `poll-race`: the main agent gives the manager a slow job and keeps its run going. The test takes the
					// answer with a steer (`subagent answer`) once it saw the settle's report queued, so the withdrawal and
					// not the report is what ends the run.
					if (text === "poll-race") {
						const asked = transcript.messages.findLastIndex((message) => message.role === "user");
						const results = transcript.messages
							.slice(asked + 1)
							.filter((message) => message.role === "toolResult").length;
						if (results === 0)
							return fauxAssistantMessage(
								[fauxToolCall("subagent", { action: "send", name: "lead", message: "slow-tool" })],
								{ stopReason: "toolUse" },
							);
						// Short waits, repeated: the steer is placed at the next tool boundary, so the claim follows soon
						// after the test sends it, however slow the host.
						return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2" })], {
							stopReason: "toolUse",
						});
					}
					// A section that changed during the run (tools loaded by `tool_search`) adds a system message after the result.
					const last = transcript.messages.findLast((message) => message.role !== "system");
					if (last?.role !== "toolResult") {
						// A fake manager's `delegates [<json>, …]`: one `delegate` call each, in one turn.
						if (text.startsWith("delegates "))
							return fauxAssistantMessage(
								[
									fauxText("Running delegate."),
									...(JSON.parse(text.slice("delegates ".length)) as Parameters<typeof fauxToolCall>[1][]).map(
										(args) => fauxToolCall("delegate", args),
									),
								],
								{ stopReason: "toolUse" },
							);
						const call =
							firedTask(text) ??
							(Object.hasOwn(SCRIPTED, text)
								? SCRIPTED[text]?.()
								: greeting(text)
									? greeting(text)
									: // The team's members make the call their work spells out: the fake HR manager `staff <json>`, a fake
										// manager `delegate <json>`.
										text.startsWith("staff ")
										? fauxToolCall("staff", JSON.parse(text.slice("staff ".length)))
										: text.startsWith("delegate ")
											? fauxToolCall("delegate", JSON.parse(text.slice("delegate ".length)))
											: text.startsWith("conversations ")
												? fauxToolCall("conversations", JSON.parse(text.slice("conversations ".length)))
												: text.startsWith("rename-session ")
													? fauxToolCall("rename_session", { title: text.slice("rename-session ".length) })
													: text.startsWith("ports ")
														? fauxToolCall("ports", JSON.parse(text.slice("ports ".length)))
														: text.startsWith("schedule ")
															? fauxToolCall("schedule", JSON.parse(text.slice("schedule ".length)))
															: // `codemode <script>` runs that script (the bare `codemode` above is a fixed one).
																text.startsWith("codemode ")
																? fauxToolCall("codemode", { code: text.slice("codemode ".length) })
																: text.startsWith("subagent ")
																	? fauxToolCall(
																			"subagent",
																			JSON.parse(text.slice("subagent ".length)),
																		)
																	: text.startsWith("team ")
																		? fauxToolCall("team", JSON.parse(text.slice("team ".length)))
																		: /^(artifact|history_(search|read|handoff)|location_(envs|dirs|move)|tool_search|terminal|remember|read|request_capability|suggest_team_change|text_stats|mcp__\w+) \{/.test(
																					text,
																				)
																			? fauxToolCall(
																					text.slice(0, text.indexOf(" ")),
																					JSON.parse(text.slice(text.indexOf(" ") + 1)),
																				)
																			: undefined);
						if (call)
							return fauxAssistantMessage(
								[fauxText(text === "tool" ? "Reading fixture." : `Running ${call.name}.`), call],
								{ stopReason: "toolUse" },
							);
					}
					return fauxAssistantMessage([
						fauxThinking("private-thinking-sentinel"),
						// `json <text>` answers exactly `<text>` (code mode's one-shot agents parse it).
						fauxText(
							text.startsWith("json ")
								? text.slice("json ".length)
								: text.startsWith("slow")
									? `Echo: ${text} ${"streaming ".repeat(300)}`
									: `Echo: ${text}`,
						),
					]);
				},
			]);
			return faux.provider.streamSimple(model, context, options);
		},
	});
	return models;
}
