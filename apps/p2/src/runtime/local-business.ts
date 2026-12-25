import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { value } from "./environments.ts";
import { sandboxArgs } from "./local-launch.ts";
import type { BusinessProfile } from "./local-profile.ts";
import type { Machine } from "./worker.ts";

export function businessPolicyDigest(app: string) {
	const digest = createHash("sha256");
	for (const file of ["local-business.ts", "local-launch.ts"]) {
		digest.update(file);
		digest.update(readFileSync(join(app, "src/runtime", file)));
	}
	return digest.digest("hex");
}

export function businessRootId(root: string) {
	const stat = lstatSync(root, { bigint: true });
	if (!stat.isDirectory() || realpathSync(root) !== root) throw new Error("业务根必须是实际目录");
	return `${stat.dev}:${stat.ino}`;
}

export function businessPath(profile: BusinessProfile, path: string) {
	const cwd =
		path === "~"
			? profile.roots[0]!
			: path.startsWith("~/")
				? resolve(profile.roots[0]!, path.slice(2))
				: resolve(path);
	if (!profile.roots.some((root) => cwd === root || cwd.startsWith(`${root}/`)))
		throw new Error("工作目录不在本机获准范围内");
	return cwd;
}

export function businessResources(data: string, session?: string) {
	if (session && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session)) throw new Error("会话编号无效");
	const skills = join(data, "skills");
	const uploads = join(data, "uploads");
	const paths = [skills, join(data, "prompts"), uploads];
	if (session) paths.push(join(uploads, session));
	for (const path of paths) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw new Error("业务资源目录未核实");
	}
	return { skills, uploads: session ? join(uploads, session) : undefined };
}

export function businessCommand(
	profile: BusinessProfile,
	target: "business-env" | "terminal" | "mcp",
	resources?: { data: string; session: string },
): readonly string[] {
	const args = sandboxArgs(64 * 1024 * 1024);
	for (const dir of ["/usr/bin", "/usr/share"]) args.push("--ro-bind", dir, dir);
	args.push(
		"--ro-bind",
		profile.daemon,
		"/pi-env",
		"--setenv",
		"SHELL",
		"/bin/sh",
		"--setenv",
		"PATH",
		"/runtime:/usr/bin:/bin",
		"--ro-bind",
		process.execPath,
		"/runtime/node",
	);
	if (!process.execPath.startsWith("/usr/bin/")) args.push("--ro-bind", process.execPath, process.execPath);
	for (const [i, root] of profile.roots.entries()) {
		if (businessRootId(root) !== profile.rootIds[i]) throw new Error("业务根已更换");
		args.push("--bind", root, root);
	}
	if (target === "business-env" && resources) {
		const { skills, uploads } = businessResources(resources.data, resources.session);
		for (const path of [skills, uploads!]) {
			mkdirSync(path, { recursive: true, mode: 0o700 });
			args.push("--ro-bind", path, path);
		}
	}
	return [
		"/usr/bin/bwrap",
		...args,
		"--chdir",
		"/tmp",
		"--remount-ro",
		"/",
		"--setenv",
		"P2_EXECUTION",
		target,
		"--",
		"/pi-env",
	];
}

export function businessMachine(profile: BusinessProfile, session: string, data?: string): Machine {
	const connection = new Connection({
		command: async () => businessCommand(profile, "business-env", data ? { data, session } : undefined),
	});
	return {
		at: (cwd) =>
			new RemoteExecutionEnv({ connection, id: `business:${profile.epoch}:${session}`, cwd, shellPath: "/bin/sh" }),
		close: () => connection.close(),
	};
}

export async function businessDirectory(profile: BusinessProfile, path: string, create: boolean, ctx: Context) {
	const cwd = businessPath(profile, path);
	const machine = businessMachine(profile, "directory");
	try {
		const env = machine.at(profile.roots[0]!);
		const check = await env.exec(
			create ? ["/bin/mkdir", "-p", "--", cwd] : ["/usr/bin/test", "-d", cwd],
			{ timeout: 5 },
			ctx,
		);
		if (!check.ok || check.value.exitCode !== 0) throw new Error("业务目录不可访问");
		return cwd;
	} finally {
		machine.close();
	}
}

export async function listBusinessDirectory(profile: BusinessProfile, path: string, ctx: Context) {
	const cwd = businessPath(profile, path);
	const machine = businessMachine(profile, "directories");
	try {
		const entries = value(await machine.at(cwd).listDir(cwd, ctx));
		const dirs = entries
			.slice(0, 10000)
			.filter((entry) => entry.kind === "directory")
			.map((entry) => join(cwd, entry.name))
			.sort();
		return {
			path: cwd,
			parent: profile.roots.includes(cwd) ? null : dirname(cwd),
			directories: dirs.slice(0, 1000),
			truncated: entries.length > 10000 || dirs.length > 1000,
		};
	} finally {
		machine.close();
	}
}
