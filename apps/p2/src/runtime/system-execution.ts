import { hash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";

export type ExecutionRole = "business" | "manager" | "developer" | "reviewer" | "operator";
export type BoundaryEvidence = {
	readonly independentKernel: boolean;
	readonly privateWorkspace: boolean;
	readonly hostFilesDenied: boolean;
	readonly toolsRestricted: boolean;
	readonly online: boolean;
};
export type IsolatedMachine = {
	at(cwd: string): RemoteExecutionEnv;
	check(): Promise<BoundaryEvidence>;
	close(): void;
};
export type IsolationConfig = {
	readonly image: string;
	readonly digest: string;
	readonly daemon: string;
};

export type ProtectedExecution = {
	readonly config: IsolationConfig;
	/** 仅记录本次启动准入；执行前必须检查目标机器本身。 */
	readonly admission: BoundaryEvidence | undefined;
	open(role: Exclude<ExecutionRole, "business">, signal?: AbortSignal): Promise<IsolatedMachine>;
	close(): Promise<void>;
};

export const WORKSPACE = "/workspace";

export function isolationConfig(image: string): IsolationConfig {
	return { image, digest: hash("sha256", readFileSync(join(image, "manifest.json"))), daemon: localDaemon() };
}

export async function openIsolatedMachine(
	app: string,
	config: IsolationConfig,
	role: ExecutionRole,
	options: { signal?: AbortSignal; home?: string } = {},
): Promise<IsolatedMachine> {
	const deadline = AbortSignal.timeout(30_000);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	signal.throwIfAborted();
	// Gondolin 在模块加载时决定会话目录。Worker 被强制结束时由其父进程回收目录。
	const instance = randomUUID();
	const home = options.home ?? `/tmp/p2-machine-${instance}`;
	if (!options.home) mkdirSync(home, { mode: 0o700 });
	let issued = false;
	let revoked = false;
	const connection = new Connection({
		command: async () => {
			// pi-env 默认断线重连；新虚拟机不能继承原执行实例的资格或工作区。
			if (issued || revoked) throw new Error("Isolation lease expired");
			issued = true;
			return [
				"/usr/bin/env",
				"-i",
				`--chdir=${home}`,
				"PATH=/usr/bin:/bin",
				`HOME=${home}`,
				// QEMU 继承启动器的专用目录；Linux 的 Unix 套接字路径最多 107 字节。
				"TMPDIR=/proc/self/cwd",
				"GONDOLIN_SESSIONS_DIR=/proc/self/cwd/sessions",
				process.execPath,
				join(app, "scripts/system-vm.mjs"),
				config.image,
				config.digest,
				config.daemon,
				role,
			];
		},
	});
	const id = `p2-vm:${instance}`;
	const close = () => {
		if (revoked) return;
		revoked = true;
		connection.close();
		if (!options.home) rmSync(home, { recursive: true, force: true });
	};
	const at = (cwd: string) => {
		if (revoked) throw new Error("Isolation lease expired");
		return new RemoteExecutionEnv({ connection, id, cwd, shellPath: "/bin/bash" });
	};
	try {
		const info = await connection.info(signal);
		if (info.os !== "linux" || info.cwd !== WORKSPACE || info.home !== WORKSPACE)
			throw new Error("Unexpected isolated guest");
		const session = await connection.session();
		const env = at(WORKSPACE);
		const evidence = await probe(env, role, withAbortSignal(signal, BACKGROUND_CONTEXT));
		signal.throwIfAborted();
		const failed = Object.entries(evidence)
			.filter(([, ok]) => !ok)
			.map(([key]) => key);
		if (failed.length) throw new Error(`Isolation proof failed: ${failed.join(", ")}`);
		const check = async () => {
			try {
				await connection.request("hello", { protocol: 1 }, { session, signal: AbortSignal.timeout(3000) });
				return evidence;
			} catch {
				close();
				throw new Error("Isolation lost; execution stopped");
			}
		};
		return { at, check, close };
	} catch (error) {
		close();
		throw error;
	}
}

async function probe(env: RemoteExecutionEnv, role: ExecutionRole, context: Context): Promise<BoundaryEvidence> {
	const hostBoot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	const guestBoot = await env.readTextFile("/proc/sys/kernel/random/boot_id", context);
	const directory = mkdtempSync("/tmp/p2-isolation-");
	try {
		const path = join(directory, "sample");
		const marker = randomUUID();
		writeFileSync(path, marker, { mode: 0o600 });
		const read = await env.readTextFile(path, context);
		// writeFile 自动建父目录，不能用它判断宿主目录是否已挂入。
		const write = await env.exec(["/bin/sh", "-c", 'printf guest > "$1"', "probe", path], { timeout: 5 }, context);
		const writable = role === "business" || role === "developer";
		const result = await env.exec(
			'test "$(id -u)" = 65534 && test "$(ls /sys/class/net)" = lo && test ! -e /dev/kvm && test ! -r /dev/vda && grep -q "^NoNewPrivs:.*1" /proc/self/status',
			{ timeout: 5 },
			context,
		);
		const workspace = await env.exec(writable ? "touch .probe && rm .probe" : "test ! -w .", { timeout: 5 }, context);
		return {
			independentKernel: guestBoot.ok && guestBoot.value.trim().length === 36 && guestBoot.value.trim() !== hostBoot,
			privateWorkspace: workspace.ok && workspace.value.exitCode === 0,
			hostFilesDenied: !read.ok && write.ok && write.value.exitCode !== 0 && readFileSync(path, "utf8") === marker,
			toolsRestricted: result.ok && result.value.exitCode === 0,
			online: true,
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
