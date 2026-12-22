// 管理参数仅在所有者连接上传输；模型建议不包含确认凭据或服务器分配的成员 ID。
import { arr, bool, int, lit, nul, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { evolve, method, PlanSchema, propertiesOf, Reasons, remote, SnapshotSchema, serverHost } from "@p2/app/v1";

export const roles = ["manager", "developer", "reviewer", "operator"] as const;
const Role = oneOf(roles);
export type Role = Static<typeof Role>;
export const UUID = str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
export const Target = union([lit("defaults"), UUID]);
const Id = union([Role, UUID]);
const Name = str({ minLength: 1, maxLength: 48, pattern: "^[^\\s\\x00-\\x1f][^\\x00-\\x1f]*$" });
const Model = union([nul(), str({ pattern: "^[a-zA-Z0-9_.-]+/[^\\s]+$", maxLength: 240 })]);
const Skills = arr(str({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" }), { maxItems: 16, uniqueItems: true });
const Tools = arr(oneOf(["read", "write", "edit", "bash"]), { maxItems: 4, uniqueItems: true });
const Prompt = str({ maxLength: 4000 });
const Manager = union([Id, nul()]);
const MemberSchema = obj({
	id: Id,
	role: Role,
	name: Name,
	enabled: bool(),
	reportsTo: Manager,
	model: Model,
	prompt: Prompt,
	skills: Skills,
	tools: Tools,
});
export type Member = Static<typeof MemberSchema>;
export const caps: Record<Role, Member["tools"]> = {
	manager: [],
	developer: ["read", "write", "edit", "bash"],
	reviewer: ["read"],
	operator: ["read"],
};
const Revision = int({ minimum: 1 });
export const TeamSchema = obj({
	revision: Revision,
	members: arr(MemberSchema, { maxItems: 32 }),
	assignments: obj({ manager: Id, developer: Id, reviewer: Id, operator: Id }),
});
export type Team = Static<typeof TeamSchema>;
const Active = obj({ epoch: Revision, role: Role, id: Id, kind: oneOf(["work", "external"]) });
const Review = obj({
	memberId: Id,
	attempt: Revision,
	digest: str({ pattern: "^[a-f0-9]{64}$" }),
	passed: bool(),
	tests: int({ minimum: 0, maximum: 100 }),
});
const WorkHistory = obj({
	role: Role,
	memberId: Id,
	attempt: Revision,
	state: oneOf(["running", "completed", "rejected", "interrupted"]),
	machine: opt(str()),
	model: str(),
	epoch: Revision,
	policyRevision: Revision,
	checkpointRef: int(),
	version: Revision,
	name: Name,
	at: int(),
	tools: Tools,
	reason: opt(Reasons),
	digest: opt(str()),
	tests: opt(int()),
	calls: int({ minimum: 0 }),
	tokens: int({ minimum: 0 }),
	usd: num({ minimum: 0 }),
});
export const WorkSchema = obj({
	projectId: str({ minLength: 1 }),
	conversation: int({ minimum: 1 }),
	version: Revision,
	objective: str({ minLength: 1, maxLength: 1000 }),
	constraints: arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 8 }),
	tool: lit("text_stats"),
	next: Role,
	plan: opt(PlanSchema),
	attempt: int({ minimum: 0 }),
	rework: int({ minimum: 0, maximum: 2 }),
	checkpointRef: int({ minimum: 0 }),
	artifacts: arr(SnapshotSchema, { maxItems: 32 }),
	current: opt(str({ pattern: "^[a-f0-9]{64}$" })),
	review: opt(Review),
	history: arr(WorkHistory, { maxItems: 128 }),
	calls: int({ minimum: 0 }),
	tokens: int({ minimum: 0 }),
	usd: num({ minimum: 0 }),
	reason: opt(Reasons),
	clearedThrough: opt(Revision),
});
export type Work = Static<typeof WorkSchema>;
const TaskV1 = obj({
	id: UUID,
	revision: Revision,
	epoch: Revision,
	teamRevision: Revision,
	slots: arr(MemberSchema, { maxItems: 4 }),
	control: oneOf(["auto", "manual"]),
	phase: oneOf(["waiting", "paused", "cancelled"]),
	note: str({ maxLength: 1000 }),
	checkpoint: str({ maxLength: 2000 }),
	active: opt(Active),
	pending: opt(oneOf(["stop", "reconcile"])),
});
const TaskV2 = obj({
	...propertiesOf(TaskV1),
	phase: oneOf(["waiting", "working", "reviewing", "awaiting_owner", "paused", "cancelled"]),
	work: opt(WorkSchema),
});
export const TaskSchema = obj({
	...propertiesOf(TaskV1),
	phase: oneOf([
		"waiting",
		"working",
		"reviewing",
		"awaiting_owner",
		"applying",
		"verifying",
		"awaiting_activation",
		"ready",
		"revoked",
		"rejected",
		"paused",
		"cancelled",
	]),
	work: opt(WorkSchema),
});
export type Task = Static<typeof TaskSchema>;
const configuration = { model: opt(Model), prompt: opt(Prompt), skills: opt(Skills), tools: opt(Tools) };
const changes = [
	obj({ action: lit("add"), role: Role, name: Name, ...configuration }),
	obj({
		action: lit("edit"),
		id: Id,
		name: opt(Name),
		enabled: opt(bool()),
		reportsTo: opt(Manager),
		...configuration,
	}),
	obj({ action: lit("remove"), id: Id }),
	obj({ action: oneOf(["assign", "reassign"]), role: Role, id: Id }),
	obj({ action: oneOf(["reset", "takeover", "pause", "return", "cancel"]) }),
	obj({ action: lit("note"), text: str({ minLength: 1, maxLength: 1000, pattern: "\\S" }) }),
] as const;
const ChangeV1 = union([...changes]);
const ChangeV2 = union([...changes, obj({ action: lit("clear") })]);
export const capabilityActions = ["grant_text_stats", "revoke_text_stats", "reject_text_stats"] as const;
export const ChangeSchema = union([
	...changes,
	obj({ action: lit("clear") }),
	obj({ action: oneOf(capabilityActions) }),
]);
export type Change = Static<typeof ChangeSchema>;
export const DraftSchema = obj({
	target: Target,
	action: oneOf(["takeover", "pause", "return", "cancel", "reassign", "assign", "edit", "add", "remove", "reset"]),
	role: opt(Role),
	member: opt(Name),
	name: opt(Name),
	...configuration,
});
export type Draft = Static<typeof DraftSchema>;
export const PreviewInput = obj({ target: Target, expectedRevision: Revision, change: ChangeSchema });
export type Proposal = Static<typeof PreviewInput>;
const actions = [
	"takeover",
	"pause",
	"return",
	"cancel",
	"reset",
	"add",
	"edit",
	"remove",
	"assign",
	"reassign",
	"note",
] as const;
const ActionV2 = oneOf([...actions, "clear"]);
const Action = oneOf([...actions, "clear", ...capabilityActions]);
export const PreviewSchema = obj({
	previewId: UUID,
	target: Target,
	revision: Revision,
	action: Action,
	diff: arr(obj({ field: str(), before: str(), after: str() })),
	impact: str(),
	affected: arr(UUID),
	expiresAt: int(),
});
export type Preview = Static<typeof PreviewSchema>;
const ConfirmV1 = obj({ previewId: UUID, operationId: UUID });
export const ConfirmInput = obj({ ...propertiesOf(ConfirmV1), receiptVersion: opt(union([lit(1), lit(2), lit(3)])) });
export type Confirmation = Static<typeof ConfirmInput>;
export const ReceiptSchema = obj({
	operationId: UUID,
	target: Target,
	revision: Revision,
	action: Action,
	actor: str(),
	fields: arr(str()),
	members: arr(Id),
	at: int(),
});
export type Receipt = Static<typeof ReceiptSchema>;
const ViewSchema = obj({
	target: Target,
	revision: Revision,
	team: TeamSchema,
	task: opt(TaskSchema),
	history: arr(ReceiptSchema),
});
export type ControlView = Static<typeof ViewSchema>;
const ActionV1 = oneOf(actions);
const ReceiptV1 = obj({ ...propertiesOf(ReceiptSchema), action: ActionV1 });
const ViewV1 = obj({ ...propertiesOf(ViewSchema), task: opt(TaskV1), history: arr(ReceiptV1) });
export const SystemControlV1 = remote("p2.system-control", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { enabled: bool() },
			methods: {
				inspect: method(obj({ target: Target }), ViewV1),
				preview: method(
					obj({ target: Target, expectedRevision: Revision, change: ChangeV1 }),
					obj({ ...propertiesOf(PreviewSchema), action: ActionV1 }),
				),
				confirm: method(ConfirmV1, ReceiptV1),
				receipt: method(obj({ operationId: UUID }), union([ReceiptV1, nul()])),
				discard: method(obj({ previewId: UUID })),
			},
		},
	},
});

const ReceiptV2 = obj({ ...propertiesOf(ReceiptSchema), action: ActionV2 });
const ViewV2 = obj({ ...propertiesOf(ViewSchema), task: opt(TaskV2), history: arr(ReceiptV2) });
export const SystemControlV2 = evolve(SystemControlV1, (e) =>
	e
		.addState("owner", "changes", int())
		.result("inspect", ViewV2)
		.args("preview", obj({ target: Target, expectedRevision: Revision, change: ChangeV2 }))
		.result("preview", obj({ ...propertiesOf(PreviewSchema), action: ActionV2 }))
		.result("confirm", ReceiptV2)
		.result("receipt", union([ReceiptV2, nul()])),
);
export const SystemControl = evolve(SystemControlV2, (e) =>
	e
		.result("inspect", ViewSchema)
		.args("preview", PreviewInput)
		.result("preview", PreviewSchema)
		.args("confirm", ConfirmInput)
		.result("confirm", ReceiptSchema)
		.result("receipt", union([ReceiptSchema, nul()])),
);
