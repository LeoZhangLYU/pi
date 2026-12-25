import { arr, bool, int, lit, nul, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { evolve, method, param, propertiesOf, Reasons, remote, serverHost, sessionHost } from "@p2/app/v1";

import { TaskSchema, UUID } from "./control-contract.ts";

export * from "./control-contract.ts";

export const RequestId = UUID;
export const Objective = str({ minLength: 1, maxLength: 1000, pattern: "\\S" });
export const Constraints = arr(str({ minLength: 1, maxLength: 200, pattern: "\\S" }), { maxItems: 8 });
export const ToolName = str({ pattern: "^[a-zA-Z0-9_-]{1,128}$" });
const Route = oneOf(["direct", "codemode", "tool_search"]);
const requirement = { objective: Objective, constraints: Constraints, tool: opt(ToolName) };
export const AssessmentSchema = obj({
	key: int({ minimum: 1 }),
	conversation: int({ minimum: 1 }),
	...requirement,
	route: opt(Route),
});
export type Assessment = Static<typeof AssessmentSchema>;

export const SummarySchema = obj({
	id: RequestId,
	phase: oneOf(["available", "unconfirmed"]),
	route: opt(Route),
	revision: int({ minimum: 1 }),
	summary: str(),
	nextAction: str(),
	steps: arr(obj({ member: str(), role: str(), phase: str(), approach: str(), evidence: str() })),
});
export type Summary = Static<typeof SummarySchema>;

export function summaryText(result: Summary): string {
	return `${result.id} [${result.phase}] ${result.summary} ${result.nextAction}`;
}

export const RequestSchema = obj({ ...requirement, assessment: SummarySchema, createdAt: int() });
export type RequestRecord = Static<typeof RequestSchema>;

export const CapabilityRequests = remote("p2.capability-requests", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		worker: {
			methods: {
				assess: method(AssessmentSchema, SummarySchema),
				status: method(obj({ id: RequestId }), SummarySchema),
			},
		},
	},
});

export const PrepareSchema = obj({
	key: int({ minimum: 1 }),
	conversation: int({ minimum: 1 }),
	objective: Objective,
	constraints: Constraints,
	tool: lit("text_stats"),
});
export type Preparation = Static<typeof PrepareSchema>;
export const CapabilityPrepare = remote("p2.capability-prepare", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		worker: { methods: { prepare: method(PrepareSchema, SummarySchema) } },
	},
});

export const CapabilityTextStats = remote("p2.capability-text-stats", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		worker: {
			state: { enabled: bool() },
			methods: { allowed: method(obj({ conversation: int({ minimum: 1 }) }), bool()) },
		},
	},
});
export const VerifyTextStats = remote("p2.verify-text-stats", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		server: {
			methods: {
				verify: method(
					obj({ conversation: int({ minimum: 1 }) }),
					obj({ count: int({ minimum: 0 }), generation: int({ minimum: 1 }) }),
				),
			},
		},
	},
});

const EventKey = { requestId: RequestId, eventId: UUID };
const ResultPhase = oneOf(["ready", "cancelled", "rejected", "revoked", "paused"]);
export const RESULT_ENTRY = "p2.capability-result";
export const ResultData = obj({
	requestId: RequestId,
	phase: ResultPhase,
	count: opt(int({ minimum: 0 })),
	reason: opt(Reasons),
});
export const ResultEventSchema = obj({
	...EventKey,
	reason: opt(Reasons),
	conversation: int({ minimum: 1 }),
	continuationId: int({ minimum: 1 }),
	phase: ResultPhase,
});
export type ResultEvent = Static<typeof ResultEventSchema>;
const ResultReceiptSchema = obj({
	...EventKey,
	generation: int({ minimum: 1 }),
	state: oneOf(["received", "inactive", "deferred", "retry"]),
});
export type ResultReceipt = Static<typeof ResultReceiptSchema>;
export const CapabilityResult = remote("p2.capability-result", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		server: {
			methods: {
				deliver: method(ResultEventSchema, ResultReceiptSchema),
				drain: method(obj(EventKey), obj({ ...EventKey, generation: int({ minimum: 1 }) })),
			},
		},
	},
});
const Permission = oneOf(["resume", "notify", "inactive", "retry"]);
export type ResultPermission = Static<typeof Permission>;
export const ResultAccess = remote("p2.capability-result-access", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: { worker: { methods: { check: method(ResultEventSchema, Permission), wake: method() } } },
});

export const CapabilityLookupV1 = remote("p2.capability-lookup", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { visible: bool() },
			methods: { inspect: method(obj({ id: RequestId, session: opt(str()) }), union([RequestSchema, nul()])) },
		},
	},
});
export const RequestViewSchema = obj({
	...propertiesOf(RequestSchema),
	progress: opt(obj({ phase: propertiesOf(TaskSchema).phase, pending: bool(), suspended: bool() })),
});
export type RequestView = Static<typeof RequestViewSchema>;
export const CapabilityLookupV2 = evolve(CapabilityLookupV1, (e) =>
	e.addState("owner", "updates", int()).result("inspect", union([RequestViewSchema, nul()])),
);
export const CapabilityLookup = evolve(CapabilityLookupV2, (e) =>
	e.addState(
		"owner",
		"local",
		obj({ mode: oneOf(["off", "observe", "local", "suspended"]), reason: str(), web: bool() }),
	),
);
