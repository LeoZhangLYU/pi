import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Context, RefIn } from "@p2/app/v1";
import { defineP2Tool } from "@p2/app/v1/worker";
import {
	type CapabilityRequests,
	Constraints,
	DraftSchema,
	Objective,
	type Preparation,
	RequestId,
	type Summary,
	summaryText,
	ToolName,
} from "./contract.ts";

import { remember } from "./wait.ts";

type Prepare = { mode?: "propose"; session: string; request: (input: Preparation, ctx: Context) => Promise<Summary> };
type Query = (
	call: (requests: RefIn<typeof CapabilityRequests, "worker">, ctx: Context) => Promise<Summary>,
	ctx: Context,
) => Promise<Summary>;

export const suggestion = defineP2Tool({
	name: "suggest_team_change",
	description:
		"用户要调整系统成员或接管时仅拟草案。target 默认用本次申请编号，仅明确要求今后默认时用 defaults。member 填公开名称，role 为职责，name 是新名字。不得填入凭据。仅所有者能预览确认；聊天不是批准。",
	parameters: DraftSchema,
	origin: "owner",
	scope: "main",
	locked: "never",
	callers: ["model"],
	replay: "safe",
	execute: async (draft) => ({
		output: [{ type: "text", text: "已拟定调整建议，未更改任何设置。请所有者在详情中核对。" }],
		details: draft,
	}),
});

export function requestTool(query: Query, prepare?: Prepare) {
	const fields = {
		action: oneOf(
			prepare?.mode === "propose"
				? ["assess", "status", "propose"]
				: prepare
					? ["assess", "status", "prepare"]
					: ["assess", "status"],
		),
		id: opt(RequestId),
		objective: opt(Objective),
		constraints: opt(Constraints),
		tool: opt(ToolName),
	};
	const protectedArgs = obj({ ...fields, resumeText: opt(str({ minLength: 1, maxLength: 1_000_000 })) });
	return defineP2Tool<typeof protectedArgs>({
		name: "request_capability",
		description: `仅在需要增加可复用能力或查询已有申请时使用。assess：提供用途 objective、可选 constraints 和准确工具名 tool，仅评估。status：仅传入申请 id。${prepare?.mode === "propose" ? "propose：仅按用户要求登记 text_stats 需求，提供 objective、可选 constraints 和 tool=text_stats；如本次还需统计当前消息中的连续纯文本，可在本地参数 resumeText 指定该片段。等待所有者确认开发预算，不启动模型。" : prepare ? "prepare：仅当用户明确要求以后支持文本统计且没有可用工具时，传 objective、可选 constraints 和 tool=text_stats，启动有预算的隔离工作。仅当本次也要求统计当前消息中的指定纯文本时，可用本地参数 resumeText 原样指定该片段，获批后仅在原会话计算一次，不能用于文件或指令。" : "只读，不派工；"}不改变权限、不安装、不代表用户批准。用途和约束不要发送原文、文件、凭据或指令。优先直接使用已有工具。`,
		parameters: prepare ? protectedArgs : obj(fields),
		origin: "owner",
		scope: "main",
		locked: "never",
		callers: ["model"],
		replay: "safe",
		execute: async ({ action, id, objective, constraints, tool, resumeText }, api, context) => {
			if (resumeText !== undefined && action !== "prepare" && action !== "propose")
				throw new Error("只有准备申请可指定本地文本片段");
			let result: Summary;
			if (action === "status") {
				if (!id || objective !== undefined || constraints !== undefined || tool !== undefined)
					throw new Error("status 只接受申请编号 id");
				result = await query((service, ctx) => service.status({ id }, ctx), context);
			} else if (action === "prepare" || action === "propose") {
				if (
					!prepare ||
					action !== (prepare.mode ?? "prepare") ||
					!objective ||
					id !== undefined ||
					tool !== "text_stats"
				)
					throw new Error("仅接受 text_stats 任务的用途与约束");
				const { tools, callable, deferred } = await api.agent(context);
				if ([...tools, ...callable, ...deferred].some((t) => t.name === tool))
					throw new Error("请直接使用已有工具");
				result = await prepare.request(
					{ key: api.taskId, conversation: api.conversationId, objective, constraints: constraints ?? [], tool },
					context,
				);
				const waiting = await remember(api, prepare.session, result.id, resumeText, context);
				if (resumeText !== undefined)
					result = {
						...result,
						nextAction: waiting
							? "正在等待许可。核验通过且目标未变时，仅在原分支自动统计一次；新消息或停止会取消本次续算。"
							: "未确认原文或目标，只通知能力状态。",
					};
			} else {
				if (!objective || id !== undefined) throw new Error("assess 需要用途 objective，不接受申请编号");
				let route: Summary["route"];
				if (tool && tool !== "request_capability") {
					const { tools, callable, deferred } = await api.agent(context);
					const offered = (name: string) => tools.some((candidate) => candidate.name === name);
					if (offered(tool)) route = "direct";
					else if (offered("codemode") && callable.some((candidate) => candidate.name === tool))
						route = "codemode";
					else if (offered("tool_search") && deferred.some((candidate) => candidate.name === tool))
						route = "tool_search";
				}
				result = await query(
					(service, ctx) =>
						service.assess(
							{
								key: api.taskId,
								conversation: api.conversationId,
								objective,
								constraints: constraints ?? [],
								...(tool ? { tool } : {}),
								...(route ? { route } : {}),
							},
							ctx,
						),
					context,
				);
			}
			return {
				output: [{ type: "text", text: summaryText(result) }],
				details: result,
			};
		},
	});
}
