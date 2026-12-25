import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import { compile } from "@earendil-works/pi-schema";
import { isRecord, parseOwnerConfig } from "../../plugins/mcp/config.ts";
import { hostStdioCwd } from "../../plugins/mcp/placement.ts";
import { terminalCompatible } from "../../plugins/terminals/detached.ts";
import { businessMachine, businessPath, businessResources } from "../runtime/local-business.ts";
import { launchSpec, startLocal } from "../runtime/local-launch.ts";
import type { BusinessProfile, LocalProfile } from "../runtime/local-profile.ts";
import { LocationSchema } from "../runtime/location.ts";

const location = compile(LocationSchema);

function checkWorkspace(business: BusinessProfile, cwd: string) {
	if (!isAbsolute(cwd)) throw new Error("工作目录必须是绝对路径");
	businessPath(business, cwd);
	businessPath(business, realpathSync(cwd));
	if (!statSync(cwd).isDirectory()) throw new Error("工作目录不存在");
}

// 插件加载前只核对 Server 自己的位置索引，不打开任何会话存储。
function workspaces({ data, business }: LocalProfile) {
	const sessions = new Set<string>();
	const cwds = new Set<string>();
	businessResources(data);
	const catalogPath = join(data, "catalog.sqlite");
	if (!existsSync(catalogPath)) return cwds;
	const catalog = new DatabaseSync(catalogPath, { readOnly: true });
	try {
		for (const { id, cwd, env } of catalog.prepare("SELECT id,cwd,env FROM sessions").all()) {
			if (env !== null || typeof id !== "string" || typeof cwd !== "string") return;
			businessResources(data, id);
			sessions.add(id);
			cwds.add(cwd);
		}
	} finally {
		catalog.close();
	}
	const index = join(data, "subagents.sqlite");
	if (existsSync(index)) {
		const members = new DatabaseSync(index, { readOnly: true });
		try {
			for (const { session, value } of members.prepare("SELECT session,value FROM children").all()) {
				if (!sessions.has(String(session))) continue;
				const children: unknown = JSON.parse(String(value));
				if (!Array.isArray(children)) return;
				for (const child of children) {
					if (!isRecord(child)) return;
					if (child.location !== undefined) {
						if (!location.check(child.location) || child.location.env !== null) return;
						cwds.add(child.location.cwd);
					} else if (child.cwd !== undefined) {
						// 旧索引的独立 cwd 继承主会话所在的机器。
						if (typeof child.cwd !== "string") return;
						cwds.add(child.cwd);
					}
				}
			}
		} finally {
			members.close();
		}
	}
	for (const cwd of cwds) checkWorkspace(business, cwd);
	return cwds;
}

export function configurationIssue({ data, business }: LocalProfile, cwds?: ReadonlySet<string>) {
	if (existsSync(join(data, "envs.json"))) return "local-network-unverified";
	const path = join(data, "mcp.json");
	if (!existsSync(path)) return;
	try {
		const config = parseOwnerConfig(readFileSync(path, "utf8"));
		if (config.errors.length) return "local-network-unverified";
		for (const server of config.servers) {
			if (server.kind === "http" || typeof server.runOn !== "string") return "local-network-unverified";
			const cwd = server.config.cwd;
			try {
				if (server.shared || (cwd && (isAbsolute(cwd) || cwd === "~" || cwd.startsWith("~/"))))
					checkWorkspace(business, hostStdioCwd(null, cwd));
				else if (cwd && cwds) for (const base of cwds) checkWorkspace(business, hostStdioCwd(base, cwd));
			} catch {
				return "local-workspace-uncovered";
			}
		}
	} catch {
		return "local-network-unverified";
	}
}

export async function probeLocal(profile: LocalProfile, ctx: Context): Promise<string[]> {
	const marker = randomUUID();
	const path = join(profile.control, `probe-${marker}`);
	let created = false;
	try {
		const db = new DatabaseSync(join(profile.control, "capability-requests.sqlite"), { readOnly: true });
		try {
			if (db.prepare("SELECT epoch FROM local_scope WHERE id=1").get()?.epoch !== profile.epoch)
				return ["local-trust-lost"];
		} finally {
			db.close();
		}
		let cwds: Set<string> | undefined;
		try {
			cwds = workspaces(profile);
		} catch {
			return ["local-workspace-uncovered"];
		}
		if (!cwds) return ["local-workspace-uncovered"];
		const issue = configurationIssue(profile, cwds);
		if (issue) return [issue];
		if (!(await terminalCompatible(profile.data, profile.app, profile.business)))
			return ["local-terminal-unverified"];
		writeFileSync(path, marker, { mode: 0o600, flag: "wx" });
		created = true;
		const hidden = [path, join(profile.data, "owner-key"), join(profile.app, "package.json")];
		const job = await startLocal(launchSpec(profile, "probe"), ctx);
		await job.send({ paths: [...hidden, ...profile.business.roots] });
		if (existsSync(`/proc/${job.pid}`)) return ["local-boundary-failed"];
		const machine = businessMachine(profile.business, "probe");
		try {
			const context = withAbortSignal(AbortSignal.timeout(8000), ctx);
			for (const root of profile.business.roots) {
				const env = machine.at(root);
				const read = await env.readTextFile(path, context);
				const cmd = await env.exec(
					[
						"/bin/sh",
						"-ec",
						`test "$(id -u)" != 0 && test "$(readlink /proc/self/ns/net)" != "$1" && test -z "$P2_SYSTEM_LOCAL_SEAL" || exit 1
shift
for file do test ! -e "$file" || exit 1; done
grep -q '^NoNewPrivs:.*1' /proc/self/status
file=$(mktemp .p2-probe.XXXXXXXX)
printf ok > "$file" && rm -- "$file"`,
						"probe",
						readlinkSync("/proc/self/ns/net"),
						...hidden,
					],
					{ timeout: 5 },
					context,
				);
				if (read.ok || !cmd.ok || cmd.value.exitCode !== 0 || readFileSync(path, "utf8") !== marker)
					return ["local-business-unverified"];
			}
		} finally {
			machine.close();
		}
		return [];
	} catch {
		return ["local-limits-or-isolation-unavailable"];
	} finally {
		if (created) unlinkSync(path);
	}
}
