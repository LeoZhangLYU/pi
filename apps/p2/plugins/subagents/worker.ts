import { setTimeout as sleep } from "node:timers/promises";
import type { Models } from "@earendil-works/pi-ai/models";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
	type Ctx,
	canSend,
	canView,
	contribute,
	defineFacet,
	defineRegistry,
	deriveTyped,
	expectVariant,
	forbidden,
	type Self,
	serveKeyed,
	serveNative,
	signalOf,
} from "@p2/app/v1";
import { ExtensionSwitches } from "@p2/app/v1/node";
import {
	CommitSignal,
	ConversationLocations,
	type ConversationPlacement,
	ConversationStops,
	Extensions,
	HarnessConfig,
	HarnessNative,
	harnessOf,
	locateConversation,
	McpCatalogue,
	McpTools,
	MemberGrants,
	mainConversation,
	ReadOnlyConversations,
	resolveDirectory,
	SkillCatalogue,
	TeamEventReader,
	TeamEvents,
	toolsByName,
	WorkerStarts,
	workerOf,
} from "@p2/app/v1/worker";
import { type Child, SubagentControl, Subagents, TeamWork } from "./contract.ts";
import {
	calledByModel,
	DelegationStopped,
	MemberRecordsRemoved,
	memberOf,
	oneShotMember,
	Subagents as Registry,
	readTeamEvents,
	roleOf,
} from "./contract.worker.ts";
import { teamFiles } from "./files.ts";
import { createTeamExtension, ensureHrManager, mcpGrant, type TeamDeps, teamPromptExtension } from "./member-tools.ts";
import { stoppedNotices } from "./team.ts";
import {
	bindPurge,
	bindRemovedHandlers,
	bindStoppedHandlers,
	enableScriptTools,
	ownLocation,
	placeSubagents,
	spawnEnvironments,
	startStop,
	teamExtension,
} from "./tools.ts";

const READ_ONLY = "One-shot agents are read-only";
const MEMBER_READ_ONLY =
	"Team members take no direct messages: ask the main agent, which gives them work (you can still stop them)";

/** Pushes the session's child list to the server, one push at a time, each reading the registry when it starts. */
class ChildReporter {
	readonly #report: (ctx: Ctx) => Promise<void>;
	#last: Promise<unknown> = Promise.resolve();
	constructor(report: (ctx: Ctx) => Promise<void>) {
		this.#report = report;
	}
	/** Resolves once the server committed a report read after every change made before this call. */
	push(ctx: Ctx): Promise<void> {
		const run = this.#last.then(() => this.#report(ctx));
		this.#last = run.catch(() => {});
		return run;
	}
}

/** The worker's child reporter, for methods that push what they changed (contributed by the tools' object). */
const ChildReports = defineRegistry<ChildReporter, ChildReporter | undefined>("p2.subagents.reports", { version: 1 });

/** The session's subagents and one-shot agents as the server's index lists them. */
async function childrenOf(durable: Harness, ctx: Ctx): Promise<Child[]> {
	const registry = await durable.snapshot(Registry, ROOT_CONVERSATION_ID, ctx);
	const children: Child[] = [];
	for (const [name, agent] of Object.entries(registry?.agents ?? {})) {
		const child = await durable.conversation(agent.conversationId, ctx);
		const latest = await child?.entries({}, 1, undefined, ctx);
		children.push({
			name,
			conversationId: agent.conversationId,
			model: agent.model,
			thinkingLevel: agent.thinkingLevel,
			tools: [...agent.tools],
			...(agent.location === undefined ? {} : { location: agent.location }),
			lastEntryId: latest?.items[0]?.id ?? 0,
			...(agent.archived ? { archived: true } : {}),
			role: roleOf(agent),
			...(agent.manager === undefined ? {} : { manager: agent.manager }),
			...(agent.duty ? { duty: agent.duty } : {}),
		});
	}
	for (const [callId, agent] of Object.entries(registry?.oneShots ?? {}))
		children.push({
			name: agent.label,
			kind: "agent",
			callId,
			conversationId: agent.conversationId,
			model: agent.model,
			thinkingLevel: agent.thinkingLevel,
			tools: [...agent.tools],
			lastEntryId: 0,
		});
	return children;
}

export default defineFacet((host, self) => {
	host.serve(ChildReports, { compose: (table) => table[0]?.value });
	serveKeyed(host, DelegationStopped);
	serveKeyed(host, MemberRecordsRemoved);
	// The plugin's own hook: whoever gave stopped work hears of it (other plugins add theirs).
	self.contribute(DelegationStopped, { subagents: stoppedNotices });
	// Subagents spawned without a cwd and one-shot agents follow the session: the opening Harness gets this (without a
	// Harness dependency) and moves them with it. Only a subagent's own registry `location` keeps it elsewhere.
	self.contribute(ConversationLocations, {
		subagents: {
			place: (harness, _session, values, context) =>
				placeSubagents(harness, spawnEnvironments(values.subagentLocations, values.session.env ?? null), context),
			own: ownLocation,
		} satisfies ConversationPlacement,
	});
	// Who answers to a member, for the base (a member's file tools stay out of p2's private data): the registry's members,
	// and the members whose scripts run one-shot agents (a one-shot keeps its member's boundaries). Contributed by this
	// facet; absent without the plugin, no conversation is a member.
	self.contribute(MemberGrants, {
		subagents: async (read, conversationId, context) => {
			if (!read) return undefined;
			const registry = await read.snapshot(Registry, ROOT_CONVERSATION_ID, context);
			if (!registry) return undefined;
			return memberOf(registry, conversationId)?.[0] ?? oneShotMember(registry, conversationId);
		},
	});
	contribute(host, "p2.subagent-tools", (self) => {
		const harness = harnessOf(self);
		const worker = workerOf(self);
		const files = teamFiles(worker().init.dataDir, worker().init.values.session.id);
		const harnessValue = self.registry(HarnessNative);
		const config = self.registry(HarnessConfig);
		const feed = self.get(Subagents, {});
		const skills = self.registry(SkillCatalogue);
		const servers = self.registry(McpCatalogue);
		const tools = self.registry(McpTools);
		// Durable phases capture their tool registration, while model choices come from the live model observer.
		const models = new Proxy({} as Models, {
			get: (_target, key) => {
				const current = config.value.get("default")?.models();
				if (!current) throw new Error("No model configuration");
				const value: unknown = Reflect.get(current, key, current);
				return typeof value === "function" ? value.bind(current) : value;
			},
		});
		// The worker's tools by name, with what they declare: which ones an agent may give to its subagents.
		const extensions = self.registry(Extensions);
		const access = () => toolsByName(extensions.value);
		// A hired member's own location is on the session's machine: where the session works now.
		const team: TeamDeps = {
			models,
			locator: {
				locate: (conversationId, read, context) => locateConversation(harnessValue, conversationId, context, read),
				directory: (target, from, context) => resolveDirectory(harness().environments, target, from, context),
				sandbox: (location) => harness().environments.sandbox(location.env),
			},
			access,
			files,
			// Grants are checked against the plugins that know the names: the prompt plugin's loaded skills, the MCP
			// plugin's owner servers and their tools. Without those plugins the catalogue is undefined (no check) and
			// no server's tools resolve (a member keeps nothing of MCP).
			skills: async (location, context) => {
				for (const catalogue of skills.value.values()) return await catalogue(location, context);
				return undefined;
			},
			mcpServers: async (context) => {
				for (const catalogue of servers.value.values()) return await catalogue(context);
				return undefined;
			},
			mcpTools: async (server, context) => {
				for (const lookup of tools.value.values()) return await lookup(server, context);
				return undefined;
			},
			// Members start from the main agent's model, thinking level and tools, whoever hires or configures them.
			main: async (context) => {
				const durable = harness().durable;
				const main = await durable.conversation(await mainConversation(durable, context), context);
				if (!main) throw new Error("The main conversation is gone");
				return main.agent(context);
			},
		};
		const extension = createTeamExtension(team);
		// The HR manager is resident: made at the session's first start, so the team always has the member that staffs it.
		self.contribute(WorkerStarts, { subagents: (ctx) => ensureHrManager(team, harness().durable, ctx) });
		const prompts = teamPromptExtension(files);
		self.contribute(Extensions, {
			[extension.name]: extension,
			[teamExtension.name]: teamExtension,
			[prompts.name]: prompts,
		});
		// The tools behind code mode, as the Harness's registry installs them (switched-off extensions left out).
		const scriptTools = self.derive(
			[self.registry(Extensions), self.registry(ExtensionSwitches)],
			([extensions, switches]) =>
				[...extensions]
					.filter(([name]) => switches.get(name) !== false)
					.flatMap(([, each]) =>
						(each.tools ?? []).filter((tool) => !calledByModel(tool)).map((tool) => tool.name),
					)
					.sort(),
		);
		self.on(scriptTools, async ({ value }, ctx) => {
			await enableScriptTools(
				harness().durable,
				value,
				access(),
				(agent, context) => mcpGrant(agent.mcp ?? [], team, context),
				ctx,
			);
		});
		// The stop flow tells the hooks which work it stopped; the HR manager's flow reads them here (a Harness task has no
		// access to Chord registries).
		const stoppedHooks = self.registry(DelegationStopped);
		bindStoppedHandlers(() => [...stoppedHooks.value.values()]);
		// The delete flow erases a member's records through the worker's store, then lets derived copies (the search
		// index) drop theirs.
		bindPurge((conversationId, ctx) => worker().purgeConversations(conversationId, ctx));
		const removedHooks = self.registry(MemberRecordsRemoved);
		bindRemovedHandlers(() => [...removedHooks.value.values()]);
		// A team member stops through its team's flow (Stop and the owner's stop button both come here), which also ends
		// and reports the work given to it.
		self.contribute(ConversationStops, {
			subagents: async (conversation, ctx) => {
				const durable = harness().durable;
				const registry = await durable.snapshot(Registry, ROOT_CONVERSATION_ID, ctx);
				const member = registry ? memberOf(registry, conversation) : undefined;
				if (!member) return false;
				const id = await durable.commit((tx) => startStop(tx, { member: member[0], by: "owner" }), ctx);
				await durable.waitForTask(id, ctx);
				return true;
			},
		});
		// A one-shot agent belongs to the script waiting for its answer; a team member works for the main agent, the team's
		// only entry: either can be read and stopped, not steered.
		self.contribute(ReadOnlyConversations, {
			subagents: async (conversation, ctx) => {
				const registry = await harness().durable.snapshot(Registry, ROOT_CONVERSATION_ID, ctx);
				if (Object.values(registry?.oneShots ?? {}).some((agent) => agent.conversationId === conversation))
					return READ_ONLY;
				return Object.values(registry?.agents ?? {}).some((agent) => agent.conversationId === conversation)
					? MEMBER_READ_ONLY
					: undefined;
			},
		});
		// Only the sidebar orders by activity, and it lists no one-shot agents: their entries do not report.
		const oneShots = new Set<number>();
		const commits = self.open(
			async () =>
				new CommitSignal(harness().durable, (publication) =>
					publication.changes.some(
						(change) =>
							(change.type === "document" && change.record.kind === Registry.definition.kind) ||
							(change.type === "entry" &&
								change.value.conversationId !== ROOT_CONVERSATION_ID &&
								!oneShots.has(change.value.conversationId)),
					),
				),
			(signal) => signal.close(),
		);
		const reporter = new ChildReporter(async (ctx) => {
			const children = await childrenOf(harness().durable, ctx);
			for (const child of children) if (child.kind === "agent") oneShots.add(child.conversationId);
			await expectVariant(feed, "reporter").report({ children }, ctx);
		});
		self.contribute(ChildReports, reporter);
		// What the agent changes on its own (a spawn, a subagent's messages moving it up the list) is pushed after each
		// commit that touches it; methods push their own changes before they answer (`SubagentControl.archive`).
		self.onLive(async (ctx) => {
			const signal = commits.value;
			const aborted = signalOf(ctx);
			while (!aborted.aborted) {
				const seen = signal.version;
				try {
					await reporter.push(ctx);
					await signal.next(seen, aborted);
				} catch (error) {
					if (aborted.aborted) return;
					console.error("p2 subagents: report failed, retrying:", error);
					await sleep(1000, undefined, { signal: aborted }).catch(() => {});
				}
			}
		});
	});

	function followTeam(self: Self) {
		const harness = harnessOf(self);
		return self.follow(async (observer, ctx) => {
			const durable = harness().durable;
			const observed = await durable.observeDoc(Registry, ROOT_CONVERSATION_ID, observer, ctx);
			if (observed !== undefined) return observed;
			// No member yet: the document is absent, and an absent address cannot be followed. Create it empty.
			await durable.commit(async (tx) => {
				await tx.doc(Registry, ROOT_CONVERSATION_ID);
			}, ctx);
			return durable.observeDoc(Registry, ROOT_CONVERSATION_ID, observer, ctx);
		});
	}
	serveNative(host, TeamEventReader);
	self.contribute(TeamEventReader, readTeamEvents);
	host.serve(TeamEvents, (_params, self) => ({
		recent: deriveTyped(self, [followTeam(self)], ([value]) => value.completions ?? []),
	}));
	host.serve(TeamWork, ({ session }, principal, self) => {
		if (!canView(principal, session)) throw forbidden("viewers only");
		const registry = followTeam(self);
		return {
			variant: "reader",
			members: {
				delegations: deriveTyped(self, [registry], ([value]) =>
					Object.values(value.delegations ?? {})
						.toSorted((a, b) => b.id - a.id)
						.map(({ parent: _parent, unanswered: _unanswered, ...delegation }) => delegation),
				),
			},
		};
	});

	// Kept for pages opened before the team (a Chord contract cannot lose a method): the main agent is the team's only
	// entry, so nobody archives a member here; the HR manager does, when the main agent asks it to.
	host.serve(SubagentControl, ({ session }, principal) => {
		if (!canSend(principal, session)) throw forbidden("participants only");
		return {
			variant: "participant",
			members: {
				archive: () => {
					throw forbidden("Ask the main agent to have the HR manager archive or restore a member");
				},
			},
		};
	});
});
