import { existsSync } from "node:fs";
import { join } from "node:path";
import { bool, int, nul, obj, opt, str, union } from "@earendil-works/pi-schema";
import {
	type AcceptsTable,
	type Context,
	constant,
	defineFacet,
	defineRegistry,
	forbidden,
	isOwner,
	isWorker,
	local,
	method,
	nativeOf,
	PluginError,
	principalKey,
	serveNative,
} from "@p2/app/v1";
import {
	clearSystemContexts,
	Hosts,
	hasSystemContexts,
	OwnerConnection,
	runSystemJob,
	Server,
	serverOf,
	WorkerInitValues,
} from "@p2/app/v1/server";
import { ModelConfig, ModelResources } from "../models/contract.ts";
import { Catalog, SessionLocked, SessionLocks } from "../sessions/contract.ts";
import { activate } from "./activation.ts";
import {
	AssessmentSchema,
	CapabilityLookup,
	CapabilityPrepare,
	CapabilityRequests,
	CapabilityTextStats,
	PrepareSchema,
	type Receipt,
	RequestId,
	RequestViewSchema,
	ResultAccess,
	type ResultEvent,
	type ResultPermission,
	SummarySchema,
	SystemControl,
} from "./contract.ts";
import type { Control } from "./control.ts";
import { deliver, drainWorker } from "./delivery.ts";
import { Dispatcher, limitsFrom } from "./dispatch.ts";
import { evaluateBoundary } from "./policy.ts";
import { RequestStore } from "./store.ts";

const identity = { session: str(), generation: int() };
const Archive = local("p2.capability-archive", {
	version: 4,
	params: {},
	members: {
		changes: int(),
		prepare: method(obj({ ...identity, input: PrepareSchema }), SummarySchema),
		allowed: method(obj({ ...identity, conversation: int({ minimum: 1 }) }), bool()),
		visible: bool(),
		assess: method(obj({ ...identity, input: AssessmentSchema }), SummarySchema),
		status: method(obj({ ...identity, id: RequestId }), SummarySchema),
		inspect: method(obj({ id: RequestId, session: opt(str()) }), union([RequestViewSchema, nul()])),
	},
});

type ControlAccess = {
	readonly control: Control | undefined;
	access: (session: string, event: ResultEvent, generation?: number) => ResultPermission;
};
const Controls = defineRegistry<ControlAccess, ControlAccess | undefined>("p2.system-control-native", { version: 2 });

function priorReceipt(r: Receipt) {
	const { action, ...rest } = r;
	return action === "grant_text_stats" || action === "revoke_text_stats" || action === "reject_text_stats"
		? null
		: { ...rest, action };
}
function legacyReceipt(r: Receipt) {
	const { action, ...rest } = r;
	return action === "clear" ||
		action === "grant_text_stats" ||
		action === "revoke_text_stats" ||
		action === "reject_text_stats"
		? null
		: { ...rest, action };
}
const accepts: AcceptsTable<typeof SystemControl> = {
	2: {
		methods: {
			inspect: {
				result: ({ task, history, ...view }) => {
					const prior = history.flatMap((r) => priorReceipt(r) ?? []);
					if (!task) return { ...view, history: prior };
					const { phase, ...rest } = task;
					return {
						...view,
						history: prior,
						task: {
							...rest,
							phase:
								phase === "waiting" ||
								phase === "working" ||
								phase === "reviewing" ||
								phase === "awaiting_owner" ||
								phase === "cancelled"
									? phase
									: "paused",
						},
					};
				},
			},
			preview: {
				args: (old) => old,
				result: ({ action, ...rest }) => {
					if (action === "grant_text_stats" || action === "revoke_text_stats" || action === "reject_text_stats")
						throw forbidden("Unsupported action");
					return { ...rest, action };
				},
			},
			confirm: {
				args: (args) => ({ ...args, receiptVersion: 2 }),
				result: (r) => {
					const prior = priorReceipt(r);
					if (!prior) throw forbidden("Unsupported receipt");
					return prior;
				},
			},
			receipt: { result: (r) => r && priorReceipt(r) },
		},
	},
	1: {
		methods: {
			inspect: {
				result: ({ task, history, ...view }) => {
					const prior = history.flatMap((item) => legacyReceipt(item) ?? []);
					if (!task) return { ...view, history: prior };
					const { work: _work, phase, ...rest } = task;
					return {
						...view,
						history: prior,
						task: {
							...rest,
							phase:
								phase === "cancelled" || phase === "paused"
									? phase
									: phase !== "waiting" && phase !== "working" && phase !== "reviewing"
										? "paused"
										: "waiting",
						},
					};
				},
			},
			preview: {
				args: (old) => old,
				result: ({ action, ...rest }) => {
					if (
						action === "clear" ||
						action === "grant_text_stats" ||
						action === "revoke_text_stats" ||
						action === "reject_text_stats"
					)
						throw forbidden("Unsupported action");
					return { ...rest, action };
				},
			},
			confirm: {
				args: (args) => ({ ...args, receiptVersion: 1 }),
				result: (r) => {
					const old = legacyReceipt(r);
					if (!old) throw forbidden("Unsupported receipt");
					return old;
				},
			},
			receipt: { result: (r) => r && legacyReceipt(r) },
		},
	},
};
export default defineFacet((host, self) => {
	serveNative(host, Controls);
	const protectedMode = process.env.P2_SYSTEM_TEAM === "protected";
	const active = protectedMode && (process.env.P2_SYSTEM_TEAM_ACTIVE ?? "1") === "1";
	const enabled = process.env.P2_SYSTEM_TEAM === "observe" || active;
	self.contribute(WorkerInitValues, { capabilityRequests: () => enabled });
	host.serve(Archive, (_params, self) => {
		const server = self.get(Server, {});
		const natives = serverOf(self);
		const resources = protectedMode ? nativeOf(self, ModelResources, "Models") : undefined;
		const config = protectedMode ? self.get(ModelConfig, {}) : undefined;
		const locks = protectedMode ? self.get(SessionLocks, {}) : undefined;
		const catalog = protectedMode ? self.get(Catalog, {}) : undefined;
		const limits = protectedMode ? limitsFrom() : undefined;
		const changed = self.writable(0);
		const changes = self.derive([changed], ([n]) => n);
		const notify = () => changed.set(changed.value + 1);
		function permitted(session: string, conversation: number) {
			const row = catalog?.sessions.value.find((s) => s.id === session);
			return (
				!!locks &&
				!locks.locks.value[session] &&
				row?.archivedAt === null &&
				row.main === conversation &&
				evaluateBoundary(natives().execution?.admission).mode === "protected"
			);
		}
		function permittedTopLevel(session: string, conversation: number) {
			const row = catalog?.sessions.value.find((s) => s.id === session);
			return (
				!!locks &&
				!locks.locks.value[session] &&
				row?.archivedAt === null &&
				(row.main === conversation ||
					conversation === 1 ||
					row.branches.some((branch) => branch.conversation === conversation)) &&
				evaluateBoundary(natives().execution?.admission).mode === "protected"
			);
		}
		function select(ref: string | null) {
			const summary = config?.summary.value;
			if (!summary || summary.errors.length) return;
			const choice = summary.defaultModel;
			const selected = ref ?? (choice && `${choice.provider}/${choice.modelId}`);
			if (!selected || (server.info.value.fake && !selected.startsWith("faux/"))) return;
			return summary.models.some((m) => `${m.provider}/${m.modelId}` === selected) ? selected : undefined;
		}
		let dispatcher: Dispatcher | undefined;
		const visible = self.writable(false);
		const store = self.open(
			async () => {
				const path = join(server.info.value.dataDir, "capability-requests.sqlite");
				const existing = existsSync(path);
				visible.set(enabled || existing);
				const execution = natives().execution;
				if (limits && resources && execution && evaluateBoundary(execution.admission).mode === "protected") {
					const dataDir = server.info.value.dataDir;
					const db = new RequestStore(path, {
						model: (ref) => !!select(ref),
						changed: notify,
						hasContexts: (project, id) => hasSystemContexts(dataDir, project, id),
						clear: (project, id) => clearSystemContexts(dataDir, project, id),
						canGrant: (task) => !!task.work && permitted(task.work.projectId, task.work.conversation),
						canUse: (session, conversation) => active && permittedTopLevel(session, conversation),
					});
					if (!active) return { path, db };
					dispatcher = new Dispatcher(db.control!, {
						limits,
						model: select,
						permitted,
						run: (job, meter, ctx) =>
							runSystemJob({ dataDir, execution, models: resources().resources.models }, job, meter, ctx),
					});
					return { path, db };
				}
				return { path, db: existing ? new RequestStore(path) : undefined };
			},
			({ db }) => db?.close(),
		);
		function access(session: string, event: ResultEvent, generation?: number): ResultPermission {
			const row = catalog?.sessions.value.find((s) => s.id === session);
			if (!active || !row || row.archivedAt !== null || !locks || locks.locks.value[session]) return "retry";
			if (row.main !== event.conversation) return "inactive";
			if (evaluateBoundary(natives().execution?.admission).mode !== "protected") return "retry";
			return store.value.db?.control?.delivery(session, event, generation) ?? "retry";
		}
		if (active && limits && catalog && locks && config) {
			const hosts = self.get(Hosts, {});
			self.contribute(SessionLocked, {
				"system-team": async (session, ctx) => {
					await store.value.db?.control?.results.drainSession(session, (issued) =>
						drainWorker(issued, natives(), hosts.workers.value[session], ctx),
					);
				},
			});
			const wake = self.derive([changes, catalog.sessions, locks.locks], ([revision, sessions, locked]) => ({
				revision,
				sessions,
				locked,
			}));
			self.on(wake, async (_, ctx) => {
				const queue = store.value.db?.control?.results;
				if (queue) await deliver(queue, access, (session) => natives().workers.generation(session), ctx);
			});
			for (let lane = 0; lane < limits.jobs; lane++)
				self.on(changes, async (_event, ctx) => {
					await dispatcher?.pump(ctx);
				});
			self.on(changes, async (_, ctx) => {
				const control = store.value.db?.control;
				if (control) await activate(control, ctx, (session) => natives().workers.generation(session));
			});
			const revalidate = async () => dispatcher?.revalidate();
			self.on(locks.locks, revalidate);
			let known: Set<string> | undefined;
			self.on(catalog.sessions, async ({ value }) => {
				dispatcher?.revalidate();
				const current = new Set(value.map((s) => s.id));
				if (!known || [...known].some((id) => !current.has(id)))
					store.value.db?.control?.removeMissingSessions(current);
				known = current;
			});
			self.on(config.summary, revalidate);
		}
		self.contribute(Controls, {
			access,
			get control() {
				return store.value.db?.control;
			},
		});
		function current(session: string, generation: number) {
			if (!generation || natives().workers.generation(session) !== generation) throw forbidden("Expired worker");
			if (!enabled) throw forbidden("Capability requests disabled");
			if (protectedMode && evaluateBoundary(natives().execution?.admission).mode !== "protected")
				throw forbidden("Missing isolation evidence");
			return store.value;
		}
		return {
			changes,
			prepare: async ({ session, generation, input }) => {
				const { db } = current(session, generation);
				if (!db?.control || !dispatcher || !permitted(session, input.conversation))
					throw forbidden("Protected main conversation required");
				const summary = db.prepare(session, input);
				notify();
				return summary;
			},
			allowed: async ({ session, generation, conversation }) =>
				current(session, generation).db?.control?.allowed(session, conversation) ?? false,
			visible: self.derive([visible], ([value]) => value),
			assess: async ({ session, generation, input }) => {
				const archive = current(session, generation);
				archive.db ??= new RequestStore(archive.path);
				return archive.db.assess(session, input);
			},
			status: async ({ session, generation, id }) => {
				const db = current(session, generation).db;
				const found = db?.inspect(id, session);
				if (!found) throw new PluginError("not_found", "Unknown request");
				return db?.control?.status(found.assessment) ?? found.assessment;
			},
			inspect: async ({ id, session }) => {
				const db = store.value.db;
				const record = db?.inspect(id, session);
				if (!record) return null;
				return db?.view(record, !active) ?? record;
			},
		};
	});
	host.serve(
		SystemControl,
		(_params, principal, self) => {
			if (!isOwner(principal) || principal.access === "relay") throw forbidden("Direct owners only");
			const archive = self.get(Archive, {});
			const natives = serverOf(self);
			const hosts = self.get(Hosts, {});
			const controls = nativeOf(self, Controls, "System control");
			function authorize(ctx: Context) {
				const connection = ctx.value(OwnerConnection);
				const control = controls().control;
				if (
					!connection ||
					connection.aborted ||
					ctx.abortSignal?.aborted ||
					!protectedMode ||
					!control ||
					evaluateBoundary(natives().execution?.admission).mode !== "protected"
				)
					throw forbidden("Protected owner connection required");
				return { control, caller: { actor: principalKey(principal), connection } };
			}
			return {
				variant: "owner",
				members: {
					enabled: constant(active),
					changes: archive.changes,
					inspect: async ({ target }, ctx) => authorize(ctx).control.inspect(target),
					preview: async (input, ctx) => {
						if (!active) throw forbidden("System team suspended");
						const { control, caller } = authorize(ctx);
						return control.preview(caller, input);
					},
					confirm: async (input, ctx) => {
						if (!active) throw forbidden("System team suspended");
						const { control, caller } = authorize(ctx);
						return control.confirm(caller, input, async (issued) => {
							await drainWorker(issued, natives(), hosts.workers.value[issued.session], ctx);
							authorize(ctx);
						});
					},
					receipt: async ({ operationId }, ctx) => {
						const { control, caller } = authorize(ctx);
						return control.receipt(caller, operationId);
					},
					discard: async ({ previewId }, ctx) => {
						const { control, caller } = authorize(ctx);
						control.discard(caller, previewId);
						return null;
					},
				},
			};
		},
		{ accepts },
	);
	host.serve(ResultAccess, (_params, principal, self) => {
		if (!active || !isWorker(principal)) throw forbidden("Protected worker required");
		self.get(Archive, {});
		const controls = nativeOf(self, Controls, "System control");
		const natives = serverOf(self);
		const { session, generation } = principal;
		function current() {
			if (!generation || natives().workers.generation(session) !== generation) throw forbidden("Expired worker");
			return controls();
		}
		return {
			variant: "worker",
			members: {
				check: async (event) => current().access(session, event, generation),
				wake: async () => {
					current().control?.results.wake(session);
					return null;
				},
			},
		};
	});
	host.serve(CapabilityPrepare, (_params, principal, self) => {
		if (!active || !isWorker(principal)) throw forbidden("Protected worker required");
		const archive = self.get(Archive, {});
		const { session, generation } = principal;
		return {
			variant: "worker",
			members: { prepare: (input, ctx) => archive.prepare({ session, generation, input }, ctx) },
		};
	});
	host.serve(CapabilityTextStats, (_params, principal, self) => {
		if (!active || !isWorker(principal)) throw forbidden("Protected worker required");
		const archive = self.get(Archive, {});
		const locks = self.get(SessionLocks, {}),
			catalog = self.get(Catalog, {}),
			natives = serverOf(self),
			controls = nativeOf(self, Controls, "System control");
		const { session, generation } = principal;
		return {
			variant: "worker",
			members: {
				enabled: self.derive(
					[archive.changes, locks.locks, catalog.sessions],
					() => natives().workers.generation(session) === generation && !!controls().control?.allowed(session, 1),
				),
				allowed: ({ conversation }, ctx) => archive.allowed({ session, generation, conversation }, ctx),
			},
		};
	});
	host.serve(CapabilityRequests, (_params, principal, self) => {
		if (!enabled || !isWorker(principal)) throw forbidden("Worker requests are disabled or unavailable");
		const archive = self.get(Archive, {});
		const { session, generation } = principal;
		return {
			variant: "worker",
			members: {
				assess: (input, ctx) => archive.assess({ session, generation, input }, ctx),
				status: ({ id }, ctx) => archive.status({ session, generation, id }, ctx),
			},
		};
	});
	host.serve(
		CapabilityLookup,
		(_params, principal, self) => {
			if (!isOwner(principal)) throw forbidden("Owners only");
			const archive = self.get(Archive, {});
			return {
				variant: "owner",
				members: {
					visible: archive.visible,
					updates: archive.changes,
					inspect: (args, ctx) => archive.inspect(args, ctx),
				},
			};
		},
		{
			accepts: {
				1: {
					methods: {
						inspect: {
							result: (value) => {
								if (!value) return null;
								const { progress: _, ...original } = value;
								return original;
							},
						},
					},
				},
			},
		},
	);
});
