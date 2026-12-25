// 首个受限方案只接受结构化数据，不接收模型生成的命令或安装指令。
import { bool, int, lit, obj, oneOf, type Static, str, union } from "@earendil-works/pi-schema";

const brief = str({ minLength: 1, maxLength: 300, pattern: "\\S" });
export const PlanSchema = obj({ operator: brief, developer: brief, reviewer: brief });
const sample = {
	sample: str({ minLength: 1, maxLength: 120, pattern: "^[^\\x00]+$" }),
	expected: int({ minimum: 1, maximum: 120 }),
};
export const JobAnswers = {
	manager: union([obj({ kind: lit("plan"), plan: PlanSchema }), obj({ kind: lit("pause") })]),
	operator: obj({ kind: lit("scope"), applicable: bool() }),
	developer: union([obj({ kind: lit("sample"), ...sample }), obj({ kind: lit("pause") })]),
	reviewer: obj({ kind: lit("review"), passed: bool() }),
};
export const SnapshotSchema = obj({
	taskId: str(),
	projectId: str(),
	conversation: int({ minimum: 1 }),
	version: int({ minimum: 1 }),
	memberId: str(),
	attempt: int({ minimum: 1 }),
	...sample,
	digest: str({ pattern: "^[a-f0-9]{64}$" }),
});
export const jobTools = { manager: [], operator: ["read"], developer: ["read", "write"], reviewer: ["read"] } as const;
export type JobAnswer = Static<(typeof JobAnswers)[keyof typeof JobAnswers]>;
export type Snapshot = Static<typeof SnapshotSchema>;
export type RunKey = {
	epoch: string;
	requestId: string;
	step: string;
	generation: number;
	attempt: number;
	memberId: string;
};
export type SystemJob = {
	projectId: string;
	taskId: string;
	conversation: number;
	version: number;
	memberId: string;
	role: keyof typeof JobAnswers;
	attempt: number;
	epoch: number;
	policyRevision: number;
	checkpointRef: number;
	model: string;
	tools: string[];
	system: string;
	input: string;
	artifact?: Snapshot;
};
export type JobOutcome =
	| Static<typeof JobAnswers.manager>
	| Static<typeof JobAnswers.operator>
	| Static<typeof JobAnswers.developer>
	| (Static<typeof JobAnswers.reviewer> & { digest: string; tests: number });
export type JobMeter = {
	reserve: (tokens: number, usd: number) => void;
	record: (tokens: number, usd: number) => void;
};
export const Reasons = oneOf([
	"budget",
	"timeout",
	"context",
	"permissions",
	"source",
	"unavailable",
	"scope",
	"rework",
	"interrupted",
	"invalid",
	"blocked",
]);
export type Reason = Static<typeof Reasons>;
