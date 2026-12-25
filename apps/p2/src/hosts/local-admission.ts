import { hash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { localDaemon } from "@earendil-works/pi-env";
import { arr, bool, compile, obj, str } from "@earendil-works/pi-schema";
import { businessPolicyDigest, businessRootId } from "../runtime/local-business.ts";
import type { LocalAdmission, LocalGate, LocalProfile } from "../runtime/local-profile.ts";
import { privateWrite } from "../runtime/private-file.ts";
import { takeProcessLock } from "../runtime/process-lock.ts";
import { verifyInstalledPlugins } from "./external-plugins.ts";
import { configurationIssue, probeLocal } from "./local-probes.ts";
import { verifyProfile } from "./protected.ts";

const record = compile(
	obj({
		epoch: str({ pattern: "^[0-9a-f-]{36}$" }),
		roots: arr(str(), { minItems: 1, maxItems: 32, uniqueItems: true }),
		web: bool(),
	}),
);

export function localRoot(data: string) {
	const path = realpathSync(data);
	return join(dirname(path), `.p2-local-${hash("sha256", path).slice(0, 24)}`);
}

function identity(path: string, kind: "private" | "key" | "dir" | "file" | "database") {
	const s = lstatSync(path, { bigint: true });
	if (kind === "key" || kind === "file" || kind === "database" ? !s.isFile() : !s.isDirectory())
		throw new Error("本机策略路径类型不正确");
	if (
		(kind === "private" || kind === "key" || kind === "database") &&
		(Number(s.uid) !== process.getuid?.() ||
			Number(s.mode & 0o7777n) !== (kind === "private" ? 0o700 : 0o600) ||
			(kind !== "private" && s.nlink !== 1n))
	)
		throw new Error("本机控制区或身份文件权限不正确");
	return `${path}:${s.dev}:${s.ino}:${kind === "dir" || kind === "database" ? s.mode : s.ctimeNs}`;
}

function contains(root: string, path: string) {
	const part = relative(root, path);
	return part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

function checkRoots(data: string, app: string, roots: string[]) {
	const reserved = [
		data,
		localRoot(data),
		resolve(app, "../.."),
		"/usr",
		"/sys",
		"/proc",
		"/dev",
		"/run",
		"/etc",
		"/var/run",
		"/opt",
		"/boot",
		"/root",
	];
	if (!roots.length || roots.length > 32 || new Set(roots).size !== roots.length)
		throw new Error("请指定独立的业务根");
	for (const root of roots) {
		if (
			!isAbsolute(root) ||
			realpathSync(root) !== root ||
			reserved.some((path) => contains(root, path) || contains(path, root)) ||
			roots.some((other) => root !== other && contains(other, root))
		)
			throw new Error("业务目录不能与受保护路径或其他工作区重叠");
		identity(root, "dir");
	}
}

function manifest(data: string, app: string, epoch: string, roots: string[], web: boolean) {
	const root = localRoot(data),
		control = join(root, epoch, "state");
	const daemon = realpathSync(localDaemon());
	const profile: LocalProfile = {
		control,
		data,
		app,
		epoch,
		web,
		business: { epoch, roots, rootIds: roots.map(businessRootId), daemon, network: "none" },
		stats: {
			backend: "single-process",
			memory: 128 * 1024 * 1024,
			cpuSeconds: 3,
			scratch: 4 * 1024 * 1024,
			timeoutMs: 5000,
		},
	};
	const plugins = join(data, "plugins.json");
	const identities = [
		businessPolicyDigest(app),
		lstatSync(plugins, { throwIfNoEntry: false })
			? [identity(plugins, "key"), hash("sha256", readFileSync(plugins))]
			: null,
		identity(join(control, "capability-requests.sqlite"), "database"),
		identity(join(data, "owner-cookie-version"), "file"),
		identity(root, "private"),
		identity(join(root, "trust.json"), "key"),
		identity(join(root, epoch), "private"),
		identity(control, "dir"),
		identity(data, "dir"),
		identity(join(data, "owner-key"), "key"),
		...roots.map((p) => identity(p, "dir")),
		...[
			daemon,
			process.execPath,
			"/usr/bin/bwrap",
			"/usr/bin/prlimit",
			"/usr/bin/python3",
			join(app, "package.json"),
			join(app, "src/hosts/server.ts"),
			join(app, "scripts/local-job.py"),
		].map((p) => identity(realpathSync(p), "file")),
	];
	if ((lstatSync(control).mode & 0o7777) !== 0o700 || (lstatSync(data).mode & 0o7777) !== 0o700)
		throw new Error("不安全的控制目录");
	return { profile, seal: hash("sha256", JSON.stringify([profile, identities])) };
}

export async function enrollLocal(directory: string, application: string, options: { roots: string[]; web: boolean }) {
	if (process.platform !== "linux" || process.getuid?.() === 0) throw new Error("需要非特权 Linux 账户");
	const data = realpathSync(directory),
		app = realpathSync(application);
	const unlock = await takeProcessLock(`p2:server:${data}`, 100);
	try {
		verifyProfile(data, false);
		const root = localRoot(data);
		const roots = options.roots.map((p) => realpathSync(p));
		checkRoots(data, app, roots);
		identity(join(data, "owner-key"), "key");
		if (readFileSync(join(data, "owner-cookie-version"), "utf8").trim() !== "signed-v1")
			throw new Error("请先核对已有实例的 Owner 身份");
		if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
		identity(root, "private");
		await verifyInstalledPlugins(data);
		const epoch = randomUUID();
		const control = join(root, epoch, "state");
		mkdirSync(control, { recursive: true, mode: 0o700 });
		// 整个控制库（包括待投回执）只属本代。代次来自外部记录，不能从恢复的数据库自举。
		const path = join(control, "capability-requests.sqlite");
		writeFileSync(path, "", { flag: "wx", mode: 0o600 });
		const db = new DatabaseSync(path);
		try {
			db.exec("CREATE TABLE local_scope(id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL) STRICT");
			db.prepare("INSERT INTO local_scope VALUES(1,?)").run(epoch);
		} finally {
			db.close();
		}
		await privateWrite(join(root, "trust.json"), JSON.stringify({ epoch, roots, web: options.web }));
		return manifest(data, app, epoch, roots, options.web).seal;
	} finally {
		await unlock();
	}
}

export function readLocalProfile(directory: string, application: string): LocalProfile | undefined {
	const seal = process.env.P2_SYSTEM_LOCAL_SEAL;
	if (!seal || process.platform !== "linux" || process.getuid?.() === 0) return;
	try {
		const data = realpathSync(directory),
			app = realpathSync(application),
			root = localRoot(data);
		verifyProfile(data, false);
		identity(root, "private");
		const path = join(root, "trust.json");
		identity(path, "key");
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!record.check(value)) return;
		checkRoots(data, app, value.roots);
		const current = manifest(data, app, value.epoch, value.roots, value.web);
		if (current.seal === seal) return current.profile;
	} catch {
		// 路径丢失、权限或本机记录无法确认时，不能用数据库里的声明替代。
		return;
	}
}

function retire(data: string) {
	const root = localRoot(data);
	const existing = lstatSync(root, { throwIfNoEntry: false });
	if (!existing?.isDirectory() || existing.uid !== process.getuid?.()) return;
	const path = join(root, "trust.json");
	if (lstatSync(path, { throwIfNoEntry: false })?.isFile())
		renameSync(path, join(root, `retired-${randomUUID()}.json`));
}

export async function openLocalAdmission(
	dataDir: string,
	app: string,
	ctx: Context,
	blocked?: "local-plugins-unverified" | "local-trust-lost",
): Promise<LocalAdmission> {
	ctx.abortSignal?.throwIfAborted();
	const mode = process.env.P2_SYSTEM_TEAM;
	let gate: LocalGate = { kind: "off" };
	const trust = new AbortController();
	const invalidate = (reason: string) => {
		gate = { kind: "observe", reasons: [reason] };
		trust.abort();
		retire(dataDir);
	};
	if (mode === "local") {
		const profile = readLocalProfile(dataDir, app);
		if (!profile) invalidate("local-trust-required");
		else if (blocked) invalidate(blocked);
		else {
			const reasons = await probeLocal(profile, ctx);
			if (reasons.length) invalidate(reasons[0]!);
			else
				gate = {
					kind: "local",
					epoch: profile.epoch,
					web: profile.web,
					active: (process.env.P2_SYSTEM_TEAM_ACTIVE ?? "1") === "1",
					profile,
				};
		}
	} else if (mode !== "protected" && process.platform === "linux") retire(dataDir);
	const current = (): LocalGate => {
		if (
			gate.kind === "local" &&
			(readLocalProfile(dataDir, app)?.epoch !== gate.epoch || configurationIssue(gate.profile))
		)
			invalidate("local-trust-lost");
		return gate;
	};
	return {
		// 失信后仍保持本次启动的业务约束，不能让后续连接自动转到宿主。
		lost: trust.signal,
		business: gate.kind === "local" ? gate.profile.business : undefined,
		current,
		check: async () => current(),
		invalidate: async (reason) => invalidate(reason),
		close: async () => {
			gate = { kind: "off" };
		},
	};
}
