import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { arr, bool, compile, int, obj, type Static, str } from "@earendil-works/pi-schema";
import type { LocalProfile } from "./local-profile.ts";

type StatsTarget = "developer" | "reviewer" | "probe";
type LaunchProfile = Pick<LocalProfile, "app" | "stats">;
type LaunchSpec = { command: string[]; limits: LocalProfile["stats"] };
export type RunUsage = {
	code: number | null;
	cancelled: boolean;
	peakBytes?: number;
	cpuMicros?: number;
	processes?: number;
};
const response = obj({
	isolated: bool(),
	counts: arr(int({ minimum: 0, maximum: 120 }), { maxItems: 4 }),
	environment: bool(),
	uid: int(),
	network: str(),
	processes: int(),
	memory: int(),
	cpu: int(),
	scratch: int(),
	peakBytes: int(),
	cpuMicros: int(),
});
const check = compile(response);
type Measurement = Static<typeof response>;
export type LocalRun = {
	id: string;
	pid: number;
	send(input: object): Promise<Measurement>;
	cancel(): void;
	exited: Promise<RunUsage>;
};

export function sandboxArgs(scratch: number) {
	const args = [
		"--unshare-all",
		"--unshare-user",
		"--disable-userns",
		"--assert-userns-disabled",
		"--new-session",
		"--die-with-parent",
		"--cap-drop",
		"ALL",
		"--clearenv",
		"--setenv",
		"PATH",
		"/usr/bin:/bin",
		"--setenv",
		"HOME",
		"/tmp",
		"--setenv",
		"LANG",
		"C.UTF-8",
		"--ro-bind",
		"/usr/lib",
		"/usr/lib",
		"--symlink",
		"usr/lib",
		"/lib",
		"--symlink",
		"usr/bin",
		"/bin",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--size",
		String(scratch),
		"--tmpfs",
		"/tmp",
	];
	if (existsSync("/usr/lib64")) args.push("--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64");
	return args;
}

export function launchSpec(profile: LaunchProfile, target: StatsTarget): LaunchSpec {
	const limits = profile.stats;
	const args = sandboxArgs(limits.scratch);
	for (const path of ["/usr/bin/python3", "/usr/bin/prlimit"]) args.push("--ro-bind", path, path);
	args.push(
		"--as-pid-1",
		"--ro-bind",
		join(profile.app, "scripts/local-job.py"),
		"/job.py",
		"--dir",
		"/review",
		"--remount-ro",
		"/",
		"--chdir",
		target === "reviewer" ? "/review" : "/tmp",
		"--",
		"/usr/bin/prlimit",
		`--as=${limits.memory}`,
		`--cpu=${limits.cpuSeconds}`,
		"--nproc=1",
		"--nofile=32",
		"--core=0",
		"--fsize=65536",
		"--",
		"/usr/bin/python3",
		"-I",
		"-S",
		"-B",
		"/job.py",
		target,
	);
	return { command: args, limits };
}

export async function startLocal({ command, limits }: LaunchSpec, ctx: Context): Promise<LocalRun> {
	const signal = ctx.abortSignal;
	signal?.throwIfAborted();
	const network = readlinkSync("/proc/self/ns/net");
	const id = randomUUID();
	const child = spawn("/usr/bin/bwrap", command, { env: {}, cwd: "/", stdio: "pipe" });
	let cancelled = false,
		sent = false,
		output = "";
	let result: Measurement | undefined;
	function cancel() {
		cancelled = true;
		child.kill("SIGKILL");
	}
	const timer = setTimeout(cancel, limits.timeoutMs);
	signal?.addEventListener("abort", cancel, { once: true });
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		if (output.length + chunk.length > 4096) cancel();
		else output += chunk;
	});
	child.stderr.resume();
	child.stdin.on("error", cancel);
	child.on("error", cancel);
	const exited = new Promise<RunUsage>((resolve) => {
		child.once("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			if (code === 0 && !cancelled) {
				try {
					const value: unknown = JSON.parse(output);
					if (
						check.check(value) &&
						value.isolated &&
						value.network !== network &&
						value.uid === process.getuid?.() &&
						value.memory === limits.memory &&
						value.processes === 1 &&
						value.cpu === limits.cpuSeconds &&
						value.scratch === limits.scratch &&
						!value.environment
					)
						result = value;
				} catch {
					// 进程异常结束或只发回半条消息时没有可用的测量结果。
				}
			}
			resolve({
				code,
				cancelled,
				...(result && { peakBytes: result.peakBytes, cpuMicros: result.cpuMicros, processes: result.processes }),
			});
		});
	});
	if (!child.pid) {
		await exited;
		throw new Error("无法启动本机隔离作业");
	}
	return {
		id,
		pid: child.pid,
		cancel,
		exited,
		async send(input) {
			if (sent) throw new Error("作业输入已提交");
			sent = true;
			const json = JSON.stringify(input);
			if (Buffer.byteLength(json) > 16384) cancel();
			else child.stdin.end(json);
			await exited;
			if (cancelled || !result) throw new Error("本机隔离作业未完成或测量不符");
			return result;
		},
	};
}
