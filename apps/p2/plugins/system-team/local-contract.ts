import { arr, bool, int, lit, nul, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { method, propertiesOf, remote, serverHost } from "@p2/app/v1";
import {
	ChangeSchema,
	Constraints,
	Objective,
	PreviewSchema,
	ReceiptSchema,
	roles,
	SummarySchema,
	Target,
	TaskSchema,
	TeamSchema,
	UUID,
} from "./contract.ts";

export const LocalProposal = obj({
	key: int({ minimum: 1 }),
	conversation: int({ minimum: 1 }),
	objective: Objective,
	constraints: Constraints,
	kind: lit("stats"),
});
export const LocalRequests = remote("p2.local-requests", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		worker: {
			methods: {
				propose: method(LocalProposal, SummarySchema),
				check: method(obj({ epoch: UUID, conversation: int({ minimum: 1 }) }), bool()),
			},
		},
	},
});
export const LocalChangeSchema = union([ChangeSchema, obj({ action: lit("start") })]);
export type LocalChange = Static<typeof LocalChangeSchema>;
const Budget = obj({ calls: int(), tokens: int(), usd: num(), timeoutMs: int(), destinations: arr(str()) });
const BudgetIssue = obj({ kind: oneOf(["model", "price", "route"]), role: oneOf(roles) });
export type LocalBudgetIssue = Static<typeof BudgetIssue>;
const Start = lit("start");
const Preview = obj({
	...propertiesOf(PreviewSchema),
	action: union([propertiesOf(PreviewSchema).action, Start]),
	budget: opt(Budget),
});
export const LocalReceiptSchema = obj({
	...propertiesOf(ReceiptSchema),
	action: union([propertiesOf(ReceiptSchema).action, Start]),
});
const View = obj({
	target: Target,
	revision: int(),
	team: TeamSchema,
	task: opt(TaskSchema),
	history: arr(LocalReceiptSchema),
	phase: opt(union([propertiesOf(TaskSchema).phase, lit("awaiting_budget")])),
	budget: opt(Budget),
	budgetIssue: opt(BudgetIssue),
	active: bool(),
	canStart: bool(),
});
export type LocalView = Static<typeof View>;
export type LocalPreview = Static<typeof Preview>;
export type LocalReceipt = Static<typeof LocalReceiptSchema>;
export const LocalControl = remote("p2.local-control", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { enabled: bool(), changes: int() },
			methods: {
				inspect: method(obj({ target: Target }), View),
				preview: method(
					obj({ target: Target, expectedRevision: int({ minimum: 1 }), change: LocalChangeSchema }),
					Preview,
				),
				confirm: method(obj({ previewId: UUID, operationId: UUID }), LocalReceiptSchema),
				receipt: method(obj({ operationId: UUID }), union([LocalReceiptSchema, nul()])),
				discard: method(obj({ previewId: UUID })),
			},
		},
	},
});
