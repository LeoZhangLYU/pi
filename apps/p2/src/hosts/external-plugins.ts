import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildFacet, discoverPlugins } from "@earendil-works/chord/plugins";
import { compile } from "@earendil-works/pi-schema";
import { defineFacet, forbidden, invalid } from "../runtime/chord.ts";
import {
	PluginCatalog,
	PluginIndex,
	type PluginIndexData,
	PluginManifest,
	type PluginReport,
} from "../runtime/plugin-catalog.ts";
import { isOwner } from "../runtime/principals.ts";
import { privateWrite } from "../runtime/private-file.ts";
import { takeProcessLock } from "../runtime/process-lock.ts";
import { buildWebBundle } from "./bundles.ts";
import { WORKER_PACKAGES } from "./host-packages.ts";
import { API, listPlugins, type PluginFacets, SERVER_PACKAGES } from "./plugins.ts";

const indexCheck = compile(PluginIndex);
const manifestCheck = compile(PluginManifest);
const kinds = ["server", "worker", "web"] as const;
const packages = {
	server: Object.keys(SERVER_PACKAGES),
	worker: Object.keys(WORKER_PACKAGES),
	web: [
		"@p2/app/v1",
		"@p2/app/v1/web",
		"@earendil-works/pi-schema",
		"react",
		"react/jsx-runtime",
		"react-dom",
		"react-dom/client",
	],
};

export async function readIndex(dataDir: string): Promise<PluginIndexData> {
	const file = join(dataDir, "plugins.json");
	if (!existsSync(file)) return { revision: "", plugins: [] };
	const index: unknown = JSON.parse(await readFile(file, "utf8"));
	if (
		!indexCheck.check(index) ||
		new Set(index.plugins.map((p) => p.name)).size !== index.plugins.length ||
		index.plugins.some(
			(p) =>
				!p.versions.some((v) => v.version === p.selected) ||
				new Set(p.versions.map((v) => v.version)).size !== p.versions.length,
		)
	)
		throw new Error("Invalid plugins.json");
	return index;
}

async function update(
	dataDir: string,
	change: (current: PluginIndexData) => PluginIndexData["plugins"],
): Promise<PluginIndexData> {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const unlock = await takeProcessLock(`p2:plugins:${await realpath(dataDir)}`, 5000);
	try {
		const plugins = change(await readIndex(dataDir));
		const next = { revision: randomUUID(), plugins };
		await privateWrite(join(dataDir, "plugins.json"), JSON.stringify(next, null, 2));
		return next;
	} finally {
		await unlock();
	}
}

export async function selectVersion(
	dataDir: string,
	name: string,
	selection: { enabled?: boolean; version?: string; revision?: string } | "remove",
) {
	return update(dataDir, (index) => {
		if (selection !== "remove" && selection.revision !== undefined && selection.revision !== index.revision)
			throw invalid("args", "Refresh the plugin list before editing");
		const current = index.plugins.find((p) => p.name === name);
		if (!current) throw invalid("args", "Unknown plugin");
		if (selection === "remove") return index.plugins.filter((p) => p !== current);
		const selected = selection.version ?? current.selected;
		if (!current.versions.some((v) => v.version === selected)) throw invalid("args", "Unknown version");
		return index.plugins.map((p) =>
			p === current ? { ...p, selected, enabled: selection.enabled ?? p.enabled } : p,
		);
	});
}

// 安装与启动按相同顺序读取文件；哈希包含相对文件名和字节长度，空目录不会影响版本。
async function snapshot(source: string, destination?: string) {
	const hash = createHash("sha256");
	let size = 0;
	let count = 0;
	async function walk(path: string) {
		const from = join(source, path);
		if (!(await lstat(from)).isDirectory()) throw new Error("Expected directory, not a link");
		if (destination) await mkdir(join(destination, path), { mode: 0o700 });
		for (const entry of (await readdir(from)).sort()) {
			if (destination && (entry === ".git" || entry === "node_modules")) continue;
			const name = join(path, entry);
			const info = await lstat(join(source, name));
			// 已安装快照多一层宿主创建的 package 目录，配额只计算插件自身的目录项和文件字节。
			if (destination || name !== "package" || !info.isDirectory()) count++;
			if (info.isFile()) size += info.size;
			if (count > 2048 || size > 32 * 1024 * 1024) throw new Error("Plugin exceeds 2048 entries or 32 MiB");
			if (info.isDirectory()) {
				await walk(name);
				continue;
			}
			if (!info.isFile()) throw new Error("Links and special files are not supported");
			const bytes = await readFile(join(source, name));
			hash.update(JSON.stringify([name, bytes.length])).update(bytes);
			if (destination) await writeFile(join(destination, name), bytes, { flag: "wx", mode: 0o600 });
		}
	}
	await walk("");
	return hash.digest("hex");
}

async function inspect(root: string) {
	const dir = join(root, "package");
	const value: unknown = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
	if (!manifestCheck.check(value)) throw new Error("Expected name, version and p2.apiVersion '1'");
	if (listPlugins().has(value.name)) throw new Error("Cannot replace a built-in plugin");
	if ("chord" in value) throw new Error("Only single-package plugins are supported");
	const { plugins, problems } = await discoverPlugins([root], { kinds }, BACKGROUND_CONTEXT);
	const plugin = plugins[0];
	if (
		problems.length ||
		plugins.length !== 1 ||
		!plugin ||
		plugin.name !== value.name ||
		plugin.dir !== (await realpath(dir)) ||
		plugin.dependencies.length
	)
		throw new Error("Expected one self-contained plugin without dependencies");
	const facets = listPlugins(root).get("package");
	if (!facets || Object.keys(facets).length !== Object.keys(plugin.facets).length)
		throw new Error("Expected server.ts, worker.ts or web.tsx");
	for (const kind of kinds) {
		if (!facets[kind]) continue;
		const built = await buildFacet(
			plugin,
			kind,
			{ hostPackages: packages[kind], platform: kind === "web" ? "browser" : "node", api: API, kinds, plugins },
			BACKGROUND_CONTEXT,
		);
		if (built.kind === "failed") throw new Error(`${kind} build failed: ${built.errors.join("; ")}`);
	}
	return { ...value, facets };
}

async function validatePackage(root: string) {
	const plugin = await inspect(root);
	if (plugin.facets.web) {
		const listing = new Map(listPlugins()).set(plugin.name, plugin.facets);
		await buildWebBundle([...listing.keys()], listing);
	}
	return plugin;
}

export async function validateLocal(source: string, staging: string) {
	const from = await realpath(source);
	if (`${await realpath(staging)}${sep}`.startsWith(`${from}${sep}`) || from === sep)
		throw new Error("Choose a plugin directory outside staging");
	await snapshot(from, join(staging, "package"));
	return validatePackage(staging);
}

export async function diagnosePlugins(dataDir: string) {
	const results: { id: string; status: string }[] = [];
	for (const plugin of (await readIndex(dataDir)).plugins) {
		for (const { version, digest } of plugin.versions) {
			const root = resolve(dataDir, "plugins", digest);
			let status = "integrity";
			try {
				if ((await snapshot(root)) === digest) {
					status = "build";
					const checked = await validatePackage(root);
					status = checked.name === plugin.name && checked.version === version ? "OK" : "identity";
				}
			} catch {
				// 诊断只返回失败阶段，构建错误可能包含源码和私有路径。
			}
			results.push({ id: `${plugin.name}@${version}`, status });
		}
	}
	return results;
}

export async function installLocal(dataDir: string, source: string) {
	const base = resolve(dataDir, "plugins");
	await mkdir(base, { recursive: true, mode: 0o700 });
	const staging = await mkdtemp(join(base, ".stage-"));
	try {
		const { name, version, p2 } = await validateLocal(source, staging);
		const digest = await snapshot(staging);
		const target = join(base, digest);
		if (!existsSync(target)) await rename(staging, target);
		else if ((await snapshot(target)) !== digest) throw new Error("Installed snapshot changed");
		return await update(dataDir, (index) => {
			const current = index.plugins.find((p) => p.name === name);
			if (current?.versions.some((v) => v.version === version)) throw new Error("Version already installed");
			const versions = [...(current?.versions ?? []), { version, label: p2.displayName ?? name, digest }];
			if (!current) return [...index.plugins, { name, selected: version, enabled: false, versions }];
			return index.plugins.map((p) => (p === current ? { ...p, versions } : p));
		});
	} finally {
		await rm(staging, { force: true, recursive: true });
	}
}

async function installedRoot(dataDir: string, row: PluginIndexData["plugins"][number]) {
	const { digest } = row.versions.find((v) => v.version === row.selected)!;
	const root = resolve(dataDir, "plugins", digest);
	if ((await snapshot(root)) !== digest) throw new Error("Plugin snapshot changed");
	return root;
}

export async function verifyInstalledPlugins(dataDir: string) {
	for (const row of (await readIndex(dataDir)).plugins) if (row.enabled) await installedRoot(dataDir, row);
}

export async function externalPlugins(dataDir: string, builtins: readonly string[], skip: boolean) {
	const loaded = new Map<string, string>();
	const failed = new Set<string>();
	const roots: string[] = [];
	const facets = new Map<string, PluginFacets>();
	const selected = skip ? undefined : await readIndex(dataDir);
	if (selected) {
		for (const row of selected.plugins) {
			if (!row.enabled) continue;
			try {
				const root = await installedRoot(dataDir, row);
				const plugin = await inspect(root);
				if (plugin.name !== row.name || plugin.version !== row.selected) throw new Error("Plugin identity changed");
				if (plugin.facets.web) {
					const listing = new Map([...listPlugins(), ...facets]).set(row.name, plugin.facets);
					await buildWebBundle([...listing.keys()], listing);
				}
				// 没有 Node 入口时，Chord 会改为扫描子包，不能向它传递纯 Web 包。
				if (plugin.facets.server || plugin.facets.worker) roots.push(root);
				facets.set(row.name, plugin.facets);
				loaded.set(row.name, row.selected);
			} catch (error) {
				failed.add(row.name);
				console.warn(`p2: skipped ${row.name}`, error);
			}
		}
	}
	const report = (index: PluginIndexData): PluginReport => ({
		revision: index.revision,
		builtins: [...builtins],
		plugins: [
			...index.plugins.map((p) => ({
				name: p.name,
				label: p.versions.find((v) => v.version === p.selected)!.label,
				enabled: p.enabled,
				selected: p.selected,
				versions: p.versions.map((v) => v.version),
				loaded: failed.has(p.name) ? undefined : loaded.get(p.name),
				failed: failed.has(p.name),
			})),
			...[...loaded]
				.filter(([name]) => !failed.has(name) && !index.plugins.some((p) => p.name === name))
				.map(([name, version]) => ({
					name,
					label: name,
					versions: [],
					selected: version,
					enabled: false,
					loaded: version,
					failed: false,
				})),
		],
	});
	const facet = defineFacet((host) => {
		host.serve(PluginCatalog, (_params, principal) => {
			if (!isOwner(principal)) throw forbidden("owners only");
			return {
				variant: "owner",
				members: {
					list: async () => report(await readIndex(dataDir)),
					select: async (request) => report(await selectVersion(dataDir, request.name, request)),
				},
			};
		});
	});
	async function verifiedSelection() {
		if (failed.size) return false;
		const current = await readIndex(dataDir);
		return selected
			? JSON.stringify(current) === JSON.stringify(selected)
			: !current.plugins.some((row) => row.enabled);
	}
	return { roots, facets, facet, failed, verifiedSelection };
}
