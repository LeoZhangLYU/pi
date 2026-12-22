import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	type IsolatedMachine,
	isolationConfig,
	openIsolatedMachine,
	type ProtectedExecution,
} from "../runtime/system-execution.ts";
import type { ServerOptions } from "./server.ts";

// 仅加载已核对的内置入口；仅过滤模型工具不能阻止插件在初始化时启动宿主进程。
export const PROTECTED_PLUGINS = [
	"chat",
	"coding-tools",
	"devices",
	"drafts",
	"envs",
	"files",
	"login",
	"logs",
	"models",
	"plugin-manager",
	"search",
	"sessions",
	"status",
	"subagents",
	"system-team",
	"tree",
	"web-shell",
	"workspace",
] as const;

// 备份可能遗漏隐藏文件；任一记录存在都禁止用普通模式打开。
const markers = ["p2-protected.json", ".p2-protected"];

export function verifyProfile(dataDir: string, protectedMode: boolean) {
	if (markers.some((marker) => existsSync(join(dataDir, marker)) !== protectedMode))
		throw new Error("Protected data directory cannot change execution mode");
}

export async function prepareProtection(
	app: string,
	dataDir: string,
	dev: boolean,
	options: ServerOptions,
): Promise<ProtectedExecution | undefined> {
	if (process.env.P2_SYSTEM_TEAM !== "protected") {
		verifyProfile(dataDir, false);
		return undefined;
	}
	if (dev || process.env.P2_DEV === "1") throw new Error("Protected execution cannot use dev mode");
	if (options.plugins || options.facets || options.requireExternal || options.workerEnv || options.resources)
		throw new Error("Protected execution requires the fixed plugin and worker profile");
	if (!(options.dataDir ?? process.env.P2_DATA_DIR) || !isAbsolute(dataDir))
		throw new Error("Protected mode needs a dedicated absolute P2_DATA_DIR");
	const selected = process.env.P2_SYSTEM_IMAGE;
	if (!selected || !isAbsolute(selected) || !existsSync(join(selected, "manifest.json")))
		throw new Error("Protected mode requires a local Gondolin image directory in P2_SYSTEM_IMAGE");
	const image = realpathSync(selected);
	const profiles = markers.map((name) => join(dataDir, name));
	const existing = profiles.filter((path) => existsSync(path));
	const fresh = existing.length === 0;
	if (fresh && existsSync(dataDir) && readdirSync(dataDir).length)
		throw new Error("Protected mode requires an empty data directory");
	const config = isolationConfig(image);
	const identity = JSON.stringify({ image, digest: config.digest });
	if (existing.some((file) => readFileSync(file, "utf8") !== identity))
		throw new Error("Protected image changed; refusing to resume");
	const probe = await openIsolatedMachine(app, config, "business");
	const evidence = await probe.check().finally(probe.close);
	if (fresh) {
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		if (readdirSync(dataDir).length) throw new Error("Protected data directory changed during admission");
	}
	for (const file of profiles)
		if (!existing.includes(file)) writeFileSync(file, identity, { flag: "wx", mode: 0o600 });
	const closing = new AbortController();
	const opening = new Set<Promise<IsolatedMachine>>();
	const active = new Set<IsolatedMachine>();
	return {
		config,
		get admission() {
			return closing.signal.aborted ? undefined : evidence;
		},
		async open(role, signal) {
			if (closing.signal.aborted) throw new Error("Protected execution stopped");
			const started = openIsolatedMachine(app, config, role, {
				signal: signal ? AbortSignal.any([closing.signal, signal]) : closing.signal,
			});
			opening.add(started);
			let machine: IsolatedMachine;
			try {
				machine = await started;
			} finally {
				opening.delete(started);
			}
			if (closing.signal.aborted) {
				machine.close();
				throw new Error("Protected execution stopped");
			}
			active.add(machine);
			return {
				...machine,
				close() {
					active.delete(machine);
					machine.close();
				},
			};
		},
		async close() {
			closing.abort(new Error("Protected execution stopped"));
			for (const machine of active) machine.close();
			active.clear();
			await Promise.allSettled(opening);
		},
	};
}
