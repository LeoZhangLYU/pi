import { arr, bool, int, nul, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { literal, method, param, remote, sessionHost } from "@p2/app/v1";

const id = int({ minimum: 1 });
const source = oneOf(["wechat", "peer", "agent", "user"]);
const step = { entry: id, task: opt(id), at: num(), durationMs: opt(num()) };
const problem = oneOf(["thinking_400", "finalize_failed", "finalize_interrupted", "model_error"]);
export const PriorSchema = obj({ fallback: bool(), input: num(), output: num(), cacheRead: num(), cacheWrite: num() });
const ModelEvent = obj({
	...step,
	kind: literal("model"),
	provider: str(),
	model: str(),
	api: str(),
	thinking: opt(str()),
	stop: str(),
	input: num(),
	output: num(),
	cacheRead: num(),
	cacheWrite: num(),
	retry: int(),
	fallback: bool(),
	finalize: bool(),
	prior: opt(PriorSchema),
	problem: opt(problem),
	http: opt(int()),
});
const ToolEvent = obj({ ...step, kind: literal("tool"), name: str(), failed: bool() });
const TraceSchema = obj({
	inputs: arr(
		obj({
			submission: id,
			entry: id,
			source,
			at: opt(num()),
			reportedFinalize: opt(bool()),
			prior: opt(PriorSchema),
		}),
	),
	status: oneOf(["done", "placed", "unanswered"]),
	emptyAnswer: bool(),
	answer: opt(id),
	endTask: opt(id),
	endedAt: opt(num()),
	reason: opt(str()),
	problem: opt(problem),
	events: arr(union([ModelEvent, ToolEvent])),
	partial: bool(),
});
export type Trace = Static<typeof TraceSchema>;

const HopSchema = obj({
	via: oneOf(["dispatch", "report", "source"]),
	parent: id,
	conversation: id,
	name: str(),
	delegation: opt(id),
	status: opt(str()),
	entry: opt(id),
	answer: opt(id),
	at: opt(num()),
	endedAt: opt(num()),
	models: int(),
	tools: int(),
	tokens: num(),
	cost: num(),
	errors: int(),
	retries: int(),
	fallback: bool(),
	finalize: bool(),
	shared: bool(),
	finalizeProblem: opt(oneOf(["finalize_failed", "finalize_interrupted"])),
});
export type Hop = Static<typeof HopSchema>;
const ChainSchema = obj({ partial: bool(), hops: arr(HopSchema), tokens: num(), cost: num(), unpriced: int() });
export type Chain = Static<typeof ChainSchema>;
export const TeamTrace = remote("p2.team-trace", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: { owner: { methods: { lookup: method(obj({ entry: id }), union([ChainSchema, nul()])) } } },
});

/** 只有会话内的输入及其最终回答可作为入口。原始消息、错误和工具参数不跨越此边界。 */
export const MessageTrace = remote("p2.message-trace", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: {
		owner: { methods: { lookup: method(obj({ entry: id }), union([TraceSchema, nul()])) } },
	},
});
