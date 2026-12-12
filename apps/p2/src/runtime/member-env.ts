// A team member's execution environment: the conversation's local environment with p2's private data directory denied
// to its file tools (read/write/edit, watches), keeping the skill library, the session's uploads and the member's own team
// directory readable (only the last writable). The denial filters accidents and stray reads, not a hostile environment (a
// shell command can still reach the directory, and a sandbox environment is the real boundary). Remote environments are
// returned unwrapped: their paths and connections belong to another machine, and a sandbox there is already the boundary.
import { dirname, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	type ExecutionEnv,
	err,
	FileError,
	type FileWatcher,
	type ListFilesOptions,
	type Result,
} from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";

/** The paths every member may reach below the data directory, besides its own team directory. */
const SHARED_DIRECTORIES = ["skills"] as const;

/**
 * `env` as a team member of `session` named `member` sees it: its file tools cannot reach below `dataDir` except
 * `dataDir/skills`, `dataDir/uploads/<session>` and `dataDir/sessions/<session>/team/<member>`, which it reads; only its
 * own team directory takes writes (the skill library and uploads belong to the session, not to it). A remote environment
 * (or an environment whose cwd is not local) is returned as it is.
 */
export function deniedForMember(env: ExecutionEnv, dataDir: string, session: string, member: string): ExecutionEnv {
	if (env instanceof RemoteExecutionEnv) return env;
	// A local environment resolves paths on this host's platform, so the comparisons below use its path rules (a
	// Windows host compares case-insensitively: its file system does).
	const fold = process.platform === "win32" ? (path: string) => path.toLowerCase() : (path: string) => path;
	const root = resolve(dataDir);
	/**
	 * The data directory, the paths below it every member may read, and the one path it may change, with the directory's
	 * and the exceptions' own symlinks resolved: a path through a link is judged by where the file really is.
	 */
	let roots:
		| { readonly base: string; readonly readable: readonly string[]; readonly writable: readonly string[] }
		| undefined;
	const rootsOf = async (context: Context) => {
		if (roots) return roots;
		const base = await within(env, root, context);
		// An exception directory is the owner's too: one linked elsewhere (a shared skills folder) leads where it points.
		const skills = await Promise.all(SHARED_DIRECTORIES.map((name) => within(env, `${base}${sep}${name}`, context)));
		const uploads = await within(env, `${base}${sep}uploads${sep}${session}`, context);
		const team = await within(env, `${base}${sep}sessions${sep}${session}${sep}team${sep}${member}`, context);
		roots = { base, readable: [...skills, uploads, team], writable: [team] };
		return roots;
	};
	const below = (candidate: string, prefix: string) => {
		const value = fold(candidate);
		const base = fold(prefix);
		return value === base || value.startsWith(`${base}${sep}`);
	};
	const privatePath = async (path: string, context: Context, writing: boolean): Promise<string | undefined> => {
		const absolute = await env.absolutePath(path, context);
		if (!absolute.ok) return undefined;
		const resolved = resolve(absolute.value);
		const { base, readable, writable } = await rootsOf(context);
		const inside = await within(env, resolved, context);
		// Neither as written nor where it leads is it below the data directory: nothing here is private.
		if (!below(resolved, base) && !below(inside, base)) return undefined;
		// A link that leaves the data directory, and one that enters it from outside, are both judged by the real path.
		const allowed = writing ? writable : readable;
		if (!allowed.some((prefix) => below(inside, prefix))) return resolved;
		return undefined;
	};
	const denied = (path: string) => new FileError("permission_denied", `Path is private: ${path}`, path);
	const guard = async <T>(
		path: string,
		context: Context,
		run: () => Promise<Result<T, FileError>>,
		writing = false,
	): Promise<Result<T, FileError>> => {
		const refused = await privatePath(path, context, writing);
		return refused === undefined ? run() : err(denied(refused));
	};
	// A canonical view of the deepest existing ancestor, so a symlink out of (or into) a directory is seen.
	const within = async (target: ExecutionEnv, path: string, context: Context): Promise<string> => {
		for (let current = path; ; current = dirname(current)) {
			const canonical = await target.canonicalPath(current, context);
			if (canonical.ok) {
				const suffix = path.slice(current.length);
				return `${canonical.value.replace(/[\\/]+$/, "")}${suffix}`;
			}
			if (current === dirname(current)) return path;
		}
	};
	const overrides: Record<string, unknown> = {
		readTextFile: (path: string, context: Context) => guard(path, context, () => env.readTextFile(path, context)),
		openTextLineReader: (path: string, context: Context) =>
			guard(path, context, () => env.openTextLineReader(path, context)),
		readTextLines: (path: string, options: { maxLines?: number } | undefined, context: Context) =>
			guard(path, context, () => env.readTextLines(path, options, context)),
		readBinaryFile: (path: string, context: Context) => guard(path, context, () => env.readBinaryFile(path, context)),
		openBinaryReader: (path: string, options: { noFollow?: boolean } | undefined, context: Context) =>
			guard(path, context, () => env.openBinaryReader(path, options, context)),
		writeFile: (path: string, content: string | Uint8Array, context: Context) =>
			guard(path, context, () => env.writeFile(path, content, context), true),
		appendFile: (path: string, content: string | Uint8Array, context: Context) =>
			guard(path, context, () => env.appendFile(path, content, context), true),
		truncateFile: (path: string, size: number, context: Context) =>
			guard(path, context, () => env.truncateFile(path, size, context), true),
		flushFile: (path: string, context: Context) => guard(path, context, () => env.flushFile(path, context), true),
		renameFile: async (source: string, destination: string, context: Context) => {
			const refused = (await privatePath(source, context, true)) ?? (await privatePath(destination, context, true));
			return refused === undefined ? env.renameFile(source, destination, context) : err(denied(refused));
		},
		fileInfo: (path: string, context: Context) => guard(path, context, () => env.fileInfo(path, context)),
		listDir: (path: string, context: Context) => guard(path, context, () => env.listDir(path, context)),
		openDirReader: (path: string, context: Context) => guard(path, context, () => env.openDirReader(path, context)),
		canonicalPath: (path: string, context: Context) => guard(path, context, () => env.canonicalPath(path, context)),
		exists: (path: string, context: Context) => guard(path, context, () => env.exists(path, context)),
		createDir: (path: string, options: { recursive?: boolean } | undefined, context: Context) =>
			guard(path, context, () => env.createDir(path, options, context), true),
		remove: (path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) =>
			guard(path, context, () => env.remove(path, options, context), true),
		watch: async (
			targets: readonly {
				path: string;
				recursive?: boolean;
				exclude?: { hidden?: boolean; names?: readonly string[] };
			}[],
			onChange: Parameters<ExecutionEnv["watch"]>[1],
			context: Context,
		) => {
			for (const target of targets) {
				const refused = await privatePath(target.path, context, false);
				if (refused !== undefined) return err<FileWatcher, FileError>(denied(refused));
			}
			return env.watch(targets, onChange, context);
		},
	};
	if (env.listFiles !== undefined)
		overrides.listFiles = (path: string, options: ListFilesOptions | undefined, context: Context) =>
			guard(path, context, () => env.listFiles!(path, options, context));
	return new Proxy(env, {
		get(target, key) {
			if (typeof key === "string" && Object.hasOwn(overrides, key)) return overrides[key];
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
		set(target, key, value) {
			return Reflect.set(target, key, value, target);
		},
	});
}
