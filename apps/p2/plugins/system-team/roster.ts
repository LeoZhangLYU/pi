// 模板决定能力上限；成员配置只选择其中一部分，不是角色或工具授权的来源。
import { randomUUID } from "node:crypto";
import { invalid, jobTools } from "@p2/app/v1";
import { reviewed } from "./approval.ts";
import { type Change, caps, type Member, type Role, roles, type Task, type Team } from "./control-contract.ts";

const templates = {
	manager: { name: "Manager", prompt: "理解目标、拆分职责和协调异常，不审批或自行执行变更。" },
	developer: { name: "Developer", prompt: "只在隔离工作区准备方案和样例，不审查自己的产物。" },
	reviewer: { name: "Reviewer", prompt: "独立核对原始约束和固定产物，只报告复核结论。" },
	operator: { name: "Operator", prompt: "核实适用范围和运行条件，提出回退方案，不执行部署。" },
};

function member(role: Role, id: string, name: string): Member {
	return {
		...templates[role],
		tools: caps[role],
		role,
		id,
		name,
		enabled: true,
		model: null,
		skills: [],
		reportsTo: null,
	};
}

export function initialTeam(): Team {
	return {
		revision: 1,
		members: roles.map((role) => ({
			...member(role, role, templates[role].name),
			reportsTo: role === "manager" ? null : "manager",
		})),
		assignments: { manager: "manager", developer: "developer", reviewer: "reviewer", operator: "operator" },
	};
}

export function assigned(team: Team): Member[] {
	return roles.map((role) => team.members.find((m) => m.id === team.assignments[role])!);
}

export function eligible({ slots, work }: Pick<Task, "slots" | "work">, team: Team, model: (ref: string) => boolean) {
	return (
		slots.length === roles.length &&
		roles.every((role) => {
			const slot = slots.find((m) => m.role === role);
			const current = team.members.find((m) => m.id === slot?.id);
			return (
				slot &&
				current?.enabled &&
				current.role === role &&
				slot.enabled &&
				slot.tools.every((tool) => current.tools.includes(tool)) &&
				(!work || jobTools[role].every((tool) => slot.tools.includes(tool))) &&
				(!slot.model || model(slot.model))
			);
		})
	);
}

function validate(team: Team) {
	const names = new Set<string>();
	for (const m of team.members) {
		const name = m.name.trim().toLowerCase();
		if (names.has(name)) throw invalid("args", "成员名称重复");
		names.add(name);
		if (m.tools.some((tool) => !caps[m.role].includes(tool))) throw invalid("args", "工具超出职责范围");
		const seen = new Set([m.id]);
		let parent = m.reportsTo;
		while (parent) {
			const manager = team.members.find((entry) => entry.id === parent);
			if (!manager || manager.role !== "manager" || seen.has(parent))
				throw invalid("args", "汇报对象必须是经理且不能循环");
			seen.add(parent);
			parent = manager.reportsTo;
		}
	}
	for (const role of roles)
		if (!team.members.some((m) => m.id === team.assignments[role] && m.role === role))
			throw invalid("args", "负责人职责不匹配");
}

export function changeTeam(team: Team, change: Change, model: (ref: string) => boolean): Team {
	let { members, assignments } = team;
	switch (change.action) {
		case "add": {
			if (members.length >= 32) throw invalid("args", "最多 32 名成员");
			if (change.model && !model(change.model)) throw invalid("args", "模型不可用");
			const { action: _, role, name, ...settings } = change;
			members = [...members, { ...member(role, randomUUID(), name.trim()), ...settings }];
			break;
		}
		case "edit":
		case "remove": {
			const current = members.find((m) => m.id === change.id);
			if (!current) throw invalid("args", "成员不存在");
			if (change.action === "remove") {
				if (current.id === current.role) throw invalid("args", "内置身份可以停用，不能删除");
				members = members
					.filter((m) => m.id !== current.id)
					.map((m) => (m.reportsTo === current.id ? { ...m, reportsTo: null } : m));
			} else {
				const { action: _, id: __, ...fields } = change;
				if (fields.model && fields.model !== current.model && !model(fields.model))
					throw invalid("args", "模型不可用");
				const updated = { ...current, ...fields, name: fields.name?.trim() ?? current.name };
				if (JSON.stringify(updated) === JSON.stringify(current)) throw invalid("args", "没有修改");
				members = members.map((m) => (m === current ? updated : m));
			}
			if (assignments[current.role] === current.id && !members.some((m) => m.id === current.id && m.enabled)) {
				const backup = members.find((m) => m.role === current.role && m.enabled && (!m.model || model(m.model)));
				assignments = {
					...assignments,
					[current.role]: backup?.id ?? (change.action === "edit" ? current.id : current.role),
				};
			}
			break;
		}
		case "assign": {
			if (
				!members.some(
					(m) => m.id === change.id && m.enabled && m.role === change.role && (!m.model || model(m.model)),
				)
			)
				throw invalid("args", "必须选择可用的同职责成员");
			assignments = { ...assignments, [change.role]: change.id };
			break;
		}
		case "reset": {
			const initial = initialTeam();
			assignments = initial.assignments;
			members = initial.members.map((m) => {
				const prior = team.members.find((old) => old.id === m.id)!;
				return { ...m, enabled: prior.enabled, tools: prior.tools };
			});
			break;
		}
		default:
			throw invalid("args", "该操作只适用于单个任务");
	}
	const next = { revision: team.revision + 1, members, assignments };
	validate(next);
	return next;
}

export function interrupt(task: Task): Task {
	return {
		...task,
		revision: task.revision + 1,
		epoch: task.epoch + 1,
		phase: "paused",
		...(task.active ? { pending: task.active.kind === "external" ? "reconcile" : "stop" } : {}),
	};
}

export function revoked(task: Task, team: Team): Task | undefined {
	if (["cancelled", "rejected", "revoked"].includes(task.phase)) return;
	let changed = false;
	const slots = task.slots.map((m) => {
		const now = team.members.find((entry) => entry.id === m.id);
		const tools = m.tools.filter((tool) => now?.tools.includes(tool));
		const enabled = m.enabled && !!now?.enabled;
		if (enabled === m.enabled && tools.length === m.tools.length) return m;
		changed = true;
		return { ...m, tools, enabled };
	});
	if (!changed) return;
	const paused = { ...interrupt(task), slots };
	return task.work?.current ? restart(paused) : paused;
}

function restart(task: Task): Task {
	if (!task.work) return task;
	return {
		...task,
		checkpoint: "",
		work: {
			...task.work,
			version: task.work.version + 1,
			next: "manager",
			plan: undefined,
			current: undefined,
			review: undefined,
			rework: 0,
			reason: undefined,
			checkpointRef: task.work.checkpointRef + 1,
		},
	};
}

export function changeTask(task: Task, team: Team, change: Change, model: (ref: string) => boolean): Task {
	const work = task.work;
	if (change.action === "grant_text_stats" || change.action === "reject_text_stats") {
		if (task.phase !== "awaiting_owner" || task.control !== "auto" || task.active || task.pending)
			throw invalid("args", "该任务当前不可审批");
		if (change.action === "reject_text_stats") return { ...task, revision: task.revision + 1, phase: "rejected" };
		if (!reviewed(task) || !eligible(task, team, model)) throw invalid("args", "缺少有效的独立复核");
		return { ...task, revision: task.revision + 1, phase: "verifying" };
	}
	if (change.action === "revoke_text_stats") {
		if (!work || (task.phase !== "ready" && task.phase !== "verifying")) throw invalid("args", "没有可撤销的许可");
		return { ...task, revision: task.revision + 1, phase: "revoked" };
	}
	if (change.action === "clear") {
		if (
			!work ||
			!work.attempt ||
			work.attempt === work.clearedThrough ||
			task.pending ||
			task.active ||
			task.phase === "waiting"
		)
			throw invalid("args", "请先停止任务或没有可清理的上下文");
		return { ...task, revision: task.revision + 1, work: { ...work, clearedThrough: work.attempt } };
	}
	if (["ready", "revoked", "rejected", "cancelled"].includes(task.phase))
		throw invalid("args", "任务已结束，已启用的许可请单独撤销");
	if (task.pending && change.action !== "takeover" && change.action !== "cancel")
		throw invalid("args", "等待停止或核对外部结果");
	const paused = interrupt(task);
	switch (change.action) {
		case "pause":
			return paused;
		case "takeover":
			return { ...paused, control: "manual" };
		case "note":
			if (task.control !== "manual") throw invalid("args", "请先接管任务");
			return restart({ ...paused, note: change.text });
		case "cancel":
			return {
				...paused,
				phase: "cancelled",
				...(work ? { work: { ...work, review: undefined, current: undefined } } : {}),
			};
		case "return":
			if (task.phase !== "paused" || task.active || !eligible(task, team, model) || work?.reason === "rework")
				throw invalid("args", "尚未停止、分工不满足要求或需更新交接说明");
			return {
				...paused,
				phase: work?.review ? "awaiting_owner" : "waiting",
				control: "auto",
				...(work ? { work: { ...work, reason: undefined } } : {}),
			};
		case "reassign": {
			const member = team.members.find((m) => m.enabled && m.id === change.id && m.role === change.role);
			if (!member || (member.model && !model(member.model))) throw invalid("args", "必须选择可用的同职责成员");
			const updated = {
				...paused,
				teamRevision: team.revision,
				slots: task.slots.map((m) => (m.role === change.role ? member : m)),
			};
			if (!work) return updated;
			if (change.role === "reviewer") return { ...updated, work: { ...work, review: undefined } };
			if (change.role === "developer" && work.current)
				return {
					...updated,
					checkpoint: "",
					work: { ...work, next: "developer", current: undefined, review: undefined },
				};
			if (change.role === "manager" || (change.role === "operator" && work.next !== "manager"))
				return restart(updated);
			return updated;
		}
		case "reset":
			return restart({ ...paused, teamRevision: team.revision, slots: assigned(team) });
		default:
			throw invalid("args", "该操作只适用于今后默认配置");
	}
}
