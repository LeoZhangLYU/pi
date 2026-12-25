// Prompt resources of a session: the app guide, AGENTS.md files (global and the project's) and skills, watched and
// reloaded without restarting the worker.
import * as nodePath from "node:path";
import { join } from "node:path";
import {
	type ConversationId,
	type DocumentReader,
	defineExtension,
	type PromptInput,
	ROOT_CONVERSATION_ID,
	section,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
	BACKGROUND_CONTEXT,
	type Context,
	canSend,
	defineFacet,
	defineRegistry,
	deriveTyped,
	forbidden,
	local,
	method,
	nativeOf,
	type Subscribable,
	serveNative,
	signalOf,
	untilAborted,
} from "@p2/app/v1";
import { remotePaths } from "@p2/app/v1/node";
import {
	Extensions,
	harnessOf,
	InputGates,
	isTopLevel,
	type Location,
	type SessionLocation,
	SkillCatalogue,
	sameLocation,
	sessionLock,
	workerOf,
} from "@p2/app/v1/worker";
import { isOneShot, memberOf, Subagents } from "../subagents/contract.worker.ts";
import { WECHAT_SESSION_ID } from "../wechat/contract.ts";
import { type LoadedPrompt, renderSkills } from "./context-files.ts";
import { PromptResources, type SkillInfo, type TemplateInfo } from "./contract.ts";
import { envFiles, promptObserver } from "./environment.ts";
import { expandPrompt, type SkillFile } from "./templates.ts";

/**
 * What the agent should know about the app it runs in, and where its private data lives (Pi Mobile's app guide,
 * adapted). `app` is p2's own directory (`WorkerInit.app`): its documentation and source, for questions about p2
 * itself. A remote session loads its skills from its environment's `~/.pi/p2/skills`.
 */
export function appGuide(app: string, dataDir: string, env?: string | null): string {
	const skills = env
		? `${JSON.stringify("~/.pi/p2/skills")} on the remote environment "${env}"`
		: JSON.stringify(join(dataDir, "skills"));
	return `You are running inside Pi (p2, the plugin-based Pi Mobile).
Application source and documentation: ${JSON.stringify(app)} (not the session cwd). For app changes, first read docs/handoff.md and docs/p2-notes.md there; plugins live in plugins/<name>/. Read them only when working on the app itself.
Private configuration/data: ${JSON.stringify(dataDir)}. Models: ${JSON.stringify(join(dataDir, "models.json"))}; settings: ${JSON.stringify(join(dataDir, "settings.json"))}; global instructions: ${JSON.stringify(join(dataDir, "AGENTS.md"))}; skills: ${skills}. Before editing, read ${JSON.stringify(join(app, "README.md"))}'s Configuration section and plugins/models/model-config.ts or src/runtime/settings.ts under the app directory. Valid configuration changes hot-reload; in-flight requests keep their captured configuration.
Keep auth.json, owner keys/tokens and session data private. Never print, publish or commit credentials.`;
}

type Loaded = { readonly prompt?: LoadedPrompt; readonly error?: string };
const EMPTY: LoadedPrompt = { agents: "", skills: "", fingerprint: "", skillFiles: [], templates: [] };

/** The prompt resources of one location: watched and loaded through its environment. */
type PromptLoads = {
	/** The latest valid load (empty before the first). */
	current: () => LoadedPrompt;
	/** Resolves after the first load (or its failure). */
	started: () => Promise<void>;
	/** Each load (or failure) is an event; a new subscriber gets the latest first. */
	loads: Subscribable<Loaded>;
	/** The environment its files are read through (skills, when invoked). */
	env: () => Promise<ExecutionEnv>;
	close: () => Promise<void>;
};

/** Where conversations find their prompt resources: the session's (following its moves) or their own location's. */
type PromptFiles = {
	readonly session: MovingPromptLoads;
	at: (location: Location) => PromptLoads;
	of: (id: ConversationId, context: Context, read?: DocumentReader) => Promise<PromptLoads>;
};

/** Watches the files at `at` (through `environment`) and loads them. */
function promptLoads(
	dataDir: string,
	at: Location,
	environment: Promise<ExecutionEnv>,
	hostTemplates: boolean,
): PromptLoads {
	let current = EMPTY;
	let closed = false;
	const listeners = new Set<(loaded: Loaded) => void>();
	let latest: Loaded | undefined;
	const publish = (loaded: Loaded): void => {
		latest = loaded;
		if (loaded.prompt) current = loaded.prompt;
		for (const listener of [...listeners]) listener(loaded);
	};
	const remote = at.env;
	const observer = environment.then((env) =>
		promptObserver({
			env,
			hostTemplates,
			directory: dataDir,
			cwd: at.cwd,
			paths: async () => (env instanceof RemoteExecutionEnv ? remotePaths(env.connection) : nodePath),
			skillsRoot: async () =>
				remote
					? await env.absolutePath("~/.pi/p2/skills", BACKGROUND_CONTEXT).then((result) => {
							if (!result.ok) throw new Error(result.error.message);
							return result.value;
						})
					: join(dataDir, "skills"),
			promptsRoot: async () =>
				remote
					? await env.absolutePath("~/.pi/p2/prompts", BACKGROUND_CONTEXT).then((result) => {
							if (!result.ok) throw new Error(result.error.message);
							return result.value;
						})
					: join(dataDir, "prompts"),
			...(remote ? { remote } : {}),
			fallbackMs: remote ? 30_000 : 2000,
			apply: (prompt, error) => publish({ ...(prompt ? { prompt } : {}), ...(error ? { error } : {}) }),
		}),
	);
	// Not awaited by the resource: the object (and its registrations) go live at once; input waits on the gate.
	const started = observer
		.then((value) => (closed ? undefined : value.start()))
		.catch((error: unknown) => {
			publish({ error: `Could not watch prompt resources (${error instanceof Error ? error.message : error})` });
		});
	return {
		started: () => started,
		current: () => current,
		env: () => environment,
		loads: {
			subscribe: (listener) => {
				listeners.add(listener);
				if (latest !== undefined) listener(latest);
				return () => listeners.delete(listener);
			},
		},
		close: async () => {
			closed = true;
			await (await observer.catch(() => undefined))?.close();
		},
	};
}

/** The session's prompt resources, which move with the session (`move`, from the `Prompt` object's routine). */
type MovingPromptLoads = PromptLoads & {
	/**
	 * Loads them anew at `at` (from the new cwd, on the new machine) when `version` is a newer move; resolves once the
	 * old location's watches closed.
	 */
	move(at: Location, version: number): Promise<void>;
};

/**
 * The prompt resources of the session's current location: loaded for the location it is at, and loaded anew after
 * each move. `loads` follows the current location's loads.
 */
function movingPromptLoads(location: SessionLocation, open: (at: Location) => PromptLoads): MovingPromptLoads {
	const listeners = new Set<(loaded: Loaded) => void>();
	let latest: Loaded | undefined;
	const forward = (loaded: Loaded): void => {
		latest = loaded;
		for (const listener of [...listeners]) listener(loaded);
	};
	// Only the current loads publish: a superseded observer may still report (a reload on the old machine's connection,
	// which the move closes after this) while it closes.
	const follow = (loads: PromptLoads) =>
		loads.loads.subscribe((loaded) => {
			if (inner === loads) forward(loaded);
		});
	let version = location.version;
	let inner = open(location.value);
	let unsubscribe = follow(inner);
	return {
		current: () => inner.current(),
		started: () => inner.started(),
		env: () => inner.env(),
		loads: {
			subscribe: (listener) => {
				listeners.add(listener);
				if (latest !== undefined) listener(latest);
				return () => listeners.delete(listener);
			},
		},
		move: async (at, moved) => {
			if (moved <= version) return;
			version = moved;
			const previous = inner;
			unsubscribe();
			inner = open(at);
			unsubscribe = follow(inner);
			await previous.close().catch((error: unknown) => console.error("p2 prompt: closing old watches:", error));
		},
		close: async () => {
			unsubscribe();
			await inner.close();
		},
	};
}

/** The session's prompt resources by location (worker, host-internal); its files are the `PromptFilesNative`. */
const Prompt = local("p2.prompt", {
	// 4: the files are a native.
	version: 4,
	params: {},
	members: {
		/** Expands `/template args` and `/skill:name args` where `conversation` works (see `PromptResources.expand`). */
		expand: method(obj({ text: str(), conversation: num() }), obj({ text: str(), skill: opt(obj({ name: str() })) })),
	},
});

/** The open `Prompt`'s files (the native it contributes), for `PromptResources`. */
const PromptFilesNative = defineRegistry<PromptFiles, PromptFiles | undefined>("p2.prompt-files", { version: 1 });

/** The templates and skills of a load, as `PromptResources` shows them. */
function listedOf(loaded: LoadedPrompt): { templates: TemplateInfo[]; skills: SkillInfo[] } {
	return {
		templates: loaded.templates.map(({ name, description, argumentHint, source }) => ({
			name,
			description,
			...(argumentHint ? { argumentHint } : {}),
			source,
		})),
		skills: loaded.skillFiles.map(({ name, description }) => ({ name, description })),
	};
}

/**
 * The skills of `loaded` whose names `granted` lists: what a team member may use (its section and `/skill:`). A locked
 * session's view (`project`) already has only the project's skills; the grant narrows that further, never widens it.
 */
const grantedSkills = (loaded: { skillFiles: SkillFile[] }, granted: ReadonlySet<string>): SkillFile[] =>
	loaded.skillFiles.filter((skill) => granted.has(skill.name));

/**
 * What the WeChat bot session's main agent must know about the channel: the bot forwards every answer it writes with
 * text to the owner's WeChat, so a turn that only processes team messages has to end without text.
 */
const WECHAT_BOT_GUIDE = [
	"This conversation is the owner's WeChat: the bot sends every non-empty answer you write here to the owner's WeChat automatically.",
	"- Answer with no text when a turn has nothing the owner needs (a team message you are just processing): an empty answer is not sent. Never write acknowledgements, receipts, or notes about duplicate deliveries.",
	"- Write a result for the owner once, as the final answer of that work; do not repeat it in later answers.",
	"- After you hand work to a member, end the turn with no text: its answer arrives as a message and starts a new turn. Do not sleep or wait inside a run, and do not poll with subagent answer unless no report arrived.",
].join("\n");

export default defineFacet((host) => {
	serveNative(host, PromptFilesNative);
	host.serve(Prompt, (_params, self) => {
		const worker = workerOf(self);
		const harness = harnessOf(self);
		const filesResource = self.open(
			async () => {
				const environments = harness().environments;
				const dataDir = worker().init.dataDir;
				const open = (at: Location): PromptLoads =>
					promptLoads(dataDir, at, environments.at(at), !!worker().init.business && at.env === null);
				const session = movingPromptLoads(worker().location, open);
				const own = new Map<string, PromptLoads>();
				const files: PromptFiles = {
					session,
					of: async (id, context, read) => {
						const at = await environments.locate(id, context, read);
						return sameLocation(at, environments.session) ? session : files.at(at);
					},
					// 固定目录的订阅不能复用会随主会话迁移的观察器，即使当前路径相同。
					at: (at) => {
						const key = JSON.stringify([at.env, at.cwd]);
						let loads = own.get(key);
						if (!loads) {
							loads = open(at);
							own.set(key, loads);
						}
						return loads;
					},
				};
				return {
					files,
					close: async () => {
						await Promise.all([session.close(), ...[...own.values()].map((loads) => loads.close())]);
					},
				};
			},
			(value) => value.close(),
		);
		// The session's resources follow its moves (one committed while the files opened included).
		self.onLive(async (ctx) => {
			const location = worker().location;
			const session = filesResource.value.files.session;
			for (;;) {
				// Listening before moving: a move committed while the old watches close is not missed.
				const moved = location.next(signalOf(ctx));
				moved.catch(() => {}); // The abort ends this routine below.
				await session.move(location.value, location.version);
				await moved;
			}
		});
		// Load failures of the session's resources go to the worker's log (they also leave the last good load in use).
		self.onLive(async (ctx) => {
			const stop = filesResource.value.files.session.loads.subscribe(({ error }) => {
				if (error !== undefined) console.error(`p2 prompt: ${error}`);
			});
			try {
				await untilAborted(ctx);
			} finally {
				stop();
			}
		});
		self.contribute(PromptFilesNative, {
			get session() {
				return filesResource.value.files.session;
			},
			at: (location) => filesResource.value.files.at(location),
			of: (id, context, read) => filesResource.value.files.of(id, context, read),
		});
		/**
		 * The latest load where the conversation works. On this machine its first load is awaited (the session's is
		 * the input gate's); a remote one loads in the background, so an offline host does not block a turn.
		 */
		const loaded = async (input: PromptInput, context: Context): Promise<LoadedPrompt> => {
			const loads = await filesResource.value.files.of(input.conversationId, context, input.read);
			if (!(await harness().environments.locate(input.conversationId, context, input.read)).env)
				await loads.started();
			return loads.current();
		};
		/** What the conversation's prompt shows: a locked session gets the global instructions only when picked. */
		const visible = async (input: PromptInput, context: Context) => {
			const current = await loaded(input, context);
			const lock = await sessionLock(input.read, context);
			return lock && !lock.instructions ? (current.project ?? current) : current;
		};
		/**
		 * The skills a team member may use (`Subagents` grants): by name. `undefined` for a conversation that is no team
		 * member (the main agent, `/tree` branches, one-shot agents): it sees every skill.
		 */
		const memberSkills = async (input: PromptInput, context: Context): Promise<ReadonlySet<string> | undefined> => {
			const registry = await input.read.snapshot(Subagents, ROOT_CONVERSATION_ID, context);
			if (!registry || isOneShot(registry, input.conversationId)) return undefined;
			const member = memberOf(registry, input.conversationId);
			return member === undefined ? undefined : new Set(member[1].skills ?? []);
		};
		/**
		 * What the conversation's prompt shows: a locked session gets the global instructions only when picked; a team
		 * member only the skills it is granted, within what the lock leaves.
		 */
		const shownSkills = async (input: PromptInput, context: Context): Promise<string> => {
			const current = await visible(input, context);
			const granted = await memberSkills(input, context);
			return granted === undefined ? current.skills : renderSkills(grantedSkills(current, granted));
		};
		// Sections are rendered for every generation, for the conversation's location: they read its latest load.
		const extension = defineExtension({
			name: "p2-prompt",
			sections: [
				section("app", async (input, context) =>
					appGuide(
						worker().init.app,
						worker().init.dataDir,
						(await harness().environments.locate(input.conversationId, context, input.read)).env,
					),
				),
				section("wechat-bot", async (input, context) =>
					worker().init.values.session.id === WECHAT_SESSION_ID &&
					(await isTopLevel(input.read, input.conversationId, context))
						? WECHAT_BOT_GUIDE
						: undefined,
				),
				section("agents-md", async (input, context) => (await visible(input, context)).agents || undefined, {
					tag: false,
				}),
				section("skills", async (input, context) => (await shownSkills(input, context)) || undefined, {
					tag: false,
				}),
			],
		});
		self.contribute(Extensions, { [extension.name]: extension });
		// The skills a session's conversations can be granted, by name: every loaded skill (the `disable-model-invocation`
		// ones included: `/skill:` invokes those). Nothing loaded yet is unknown, not empty: a remote-location session
		// loads behind its first turn, and the staff tool skips the check rather than refusing a valid name.
		self.contribute(SkillCatalogue, {
			prompt: async (location) => {
				const files = filesResource.value.files;
				const loads = location ? files.at(location) : files.session;
				if (!(location ?? worker().location.value).env) await loads.started();
				const current = loads.current();
				return current.fingerprint === "" ? undefined : current.skillFiles.map((skill) => skill.name);
			},
		});
		// A session's first message waits for its instructions (the first load).
		self.contribute(InputGates, {
			prompt: () => (worker().location.value.env ? Promise.resolve() : filesResource.value.files.session.started()),
		});
		return {
			// Skill files are read when invoked, through the conversation's environment (local or remote); a team member
			// expands only the skills it is granted (an ungranted name stays as typed, as an unknown one does).
			expand: async ({ text, conversation }, ctx) => {
				const loads = await filesResource.value.files.of(conversation as ConversationId, ctx);
				const current = loads.current();
				const registry = await harness().durable.snapshot(Subagents, ROOT_CONVERSATION_ID, ctx);
				const member =
					registry && !isOneShot(registry, conversation) ? memberOf(registry, conversation) : undefined;
				const skills =
					member === undefined ? current.skillFiles : grantedSkills(current, new Set(member[1].skills ?? []));
				const environment = await loads.env();
				const paths =
					environment instanceof RemoteExecutionEnv ? await remotePaths(environment.connection) : nodePath;
				const files = envFiles(environment, paths);
				const expanded = await expandPrompt(text, current.templates, skills, (skill) => files.readText(skill.path));
				return expanded.skill
					? { text: expanded.text, skill: { name: expanded.skill.name } }
					: { text: expanded.text };
			},
		};
	});

	// Participants see the templates and skills where the conversation works and expand with them (viewers cannot send).
	host.serve(PromptResources, ({ session, conversation }, principal, self) => {
		if (!canSend(principal, session)) throw forbidden("participants only");
		const prompt = self.get(Prompt, {});
		const files = nativeOf(self, PromptFilesNative, "The prompt files");
		const harness = harnessOf(self);
		const followed = self.follow(async (observer, ctx) => {
			const resources = files();
			const initial = await resources.of(conversation as ConversationId, ctx);
			const watch =
				conversation === ROOT_CONVERSATION_ID
					? undefined
					: await harness().durable.watchDoc(Subagents, ROOT_CONVERSATION_ID, ctx);
			const member = watch && memberOf(watch.value, conversation)?.[1];
			let loads = member ? (member.location ? resources.at(member.location) : resources.session) : initial;
			let grants = member ? new Set(member.skills ?? []) : undefined;
			const listed = () => {
				const loaded = loads.current();
				return listedOf(grants ? { ...loaded, skillFiles: grantedSkills(loaded, grants) } : loaded);
			};
			const publish = () => {
				const value = listed();
				observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, BACKGROUND_CONTEXT);
			};
			const subscribe = (source: PromptLoads) => {
				let fingerprint = source.current().fingerprint;
				return source.loads.subscribe(({ prompt }) => {
					if (!prompt || source !== loads || prompt.fingerprint === fingerprint) return;
					fingerprint = prompt.fingerprint;
					publish();
				});
			};
			let stop = subscribe(loads);
			if (watch && member) {
				watch.start(async (call) => {
					if (call.kind !== "value") return;
					const next = memberOf(call.value, conversation)?.[1];
					const skills = new Set(next?.skills ?? []);
					const source = next?.location ? resources.at(next.location) : resources.session;
					if (source === loads && grants?.size === skills.size && [...skills].every((name) => grants?.has(name)))
						return;
					grants = skills;
					if (source !== loads) {
						stop();
						loads = source;
						stop = subscribe(source);
					}
					publish();
				});
				void watch.closed.then((end) => {
					if (end.kind === "failed" || end.kind === "listener_error") observer.end(end);
				});
			} else if (watch) void watch.stop();
			return {
				value: listed(),
				detach: () => {
					stop();
					void watch?.stop();
				},
			};
		});
		return {
			variant: "participant",
			members: {
				templates: deriveTyped(self, [followed], ([value]) => value.templates),
				skills: deriveTyped(self, [followed], ([value]) => value.skills),
				expand: ({ text }, ctx) => prompt.expand({ text, conversation }, ctx),
			},
		};
	});
});
