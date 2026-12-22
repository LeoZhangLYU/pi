import { fork } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import {
	diagnosePlugins,
	installLocal,
	readIndex,
	selectVersion,
	validateLocal,
} from "../src/hosts/external-plugins.ts";
import { listPlugins } from "../src/hosts/plugins.ts";
import { PluginManifest } from "../src/runtime/plugin-catalog.ts";

const dataDir = process.env.P2_DATA_DIR ?? join(homedir(), ".pi", "p2");
const [action, name, version, ...rest] = process.argv.slice(2);
async function create(directory: string) {
	const id = basename(resolve(directory));
	const manifest = { name: id, version: "1.0.0", type: "module", p2: { apiVersion: "1" } };
	if (!compile(PluginManifest).check(manifest) || listPlugins().has(id))
		throw new Error("目录名必须是未被内置插件占用的有效插件名");
	await mkdir(directory, { mode: 0o700 });
	await writeFile(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
	await writeFile(
		join(directory, "worker.ts"),
		`import { obj, str } from "@earendil-works/pi-schema";
import { contribute, defineFacet } from "@p2/app/v1";
import { defineP2Tool, Extensions } from "@p2/app/v1/worker";

const tool = defineP2Tool({
	name: "${id.replaceAll("-", "_")}",
	description: "按 Unicode 码点统计文本长度。",
	parameters: obj({ text: str({ maxLength: 10000 }) }),
	execute: async ({ text }: { text: string }) => ({
		output: [{ type: "text", text: String([...text].length) }],
	}),
});

export default defineFacet((host) => {
	contribute(host, "${id}.tools", (self) => {
		self.contribute(Extensions, { "${id}": { name: "${id}", tools: [tool] } });
	});
});
`,
		{ flag: "wx" },
	);
	console.log(`${id} 已创建`);
}
async function trial(source: string, mode: "validate" | "smoke") {
	const cwd = await mkdtemp(join(tmpdir(), "p2-trial-"));
	try {
		if (mode === "validate") {
			const plugin = await validateLocal(source, cwd);
			console.log(`${plugin.name}@${plugin.version} OK (${Object.keys(plugin.facets).join(", ")})`);
			return;
		}
		await new Promise<void>((accept, reject) => {
			const child = fork(new URL("./plugin-smoke.ts", import.meta.url), [resolve(source)], {
				cwd,
				env: {
					PATH: process.env.PATH,
					HOME: cwd,
					TMPDIR: cwd,
					P2_DATA_DIR: join(cwd, "data"),
					P2_FAKE: "1",
					P2_TELEMETRY: "off",
				},
				execArgv: ["--import", new URL("../src/source.ts", import.meta.url).href],
				stdio: ["ignore", "ignore", "ignore", "ipc"],
				timeout: 45000,
				killSignal: "SIGKILL",
			});
			let loaded = false;
			child.on("message", (message) => {
				if (message === "ready") loaded = true;
			});
			child.once("error", reject);
			child.once("exit", (code) =>
				code === 0 && loaded ? accept() : reject(new Error("隔离试运行失败或超时，请检查入口和运行依赖")),
			);
		});
		console.log("隔离试运行通过（服务启动、会话 Worker、网页构建）");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
async function run() {
	if (!rest.length) {
		if (action === "create" && name && !version) return create(name);
		if (action === "validate" && name && !version) return trial(name, "validate");
		if (action === "smoke" && name && version === "--trust") return trial(name, "smoke");
		if (action === "doctor" && !name) {
			const checks = await diagnosePlugins(dataDir);
			for (const check of checks) console.log(`${check.id} ${check.status}`);
			if (!checks.length) console.log("没有已安装的外部插件");
			if (checks.some((check) => check.status !== "OK")) process.exitCode = 1;
			return;
		}
		if (action === "list" && !name) return readIndex(dataDir);
		if (action === "install" && name && version === "--trust") return installLocal(dataDir, name);
		if (action === "use" && name && version) return selectVersion(dataDir, name, { version });
		if (action === "remove" && name && !version) return selectVersion(dataDir, name, "remove");
		if ((action === "enable" || action === "disable") && name && !version)
			return selectVersion(dataDir, name, { enabled: action === "enable" });
	}
	throw new Error(
		"plugins: create <directory> | validate <directory> | smoke <directory> --trust | doctor | list | install <directory> --trust | enable <name> | disable <name> | use <name> <version> | remove <name>\n仅对已审核的原生插件使用 --trust，插件拥有宿主权限。",
	);
}
try {
	const index = await run();
	if (index) {
		for (const p of index.plugins)
			console.log(
				`${p.name} ${p.enabled ? "enabled" : "disabled"} ${p.selected} (${p.versions.map((v) => v.version).join(", ")})`,
			);
		console.log("插件选择在服务重启后生效。移除时保留快照与数据。");
	}
} catch (error) {
	if (action === "doctor") console.error("无法读取插件清单");
	else if (action === "validate" && name && !version) {
		if (error instanceof SyntaxError) console.error("插件清单格式错误，请检查 package.json");
		else if (error instanceof Error && "code" in error && error.code === "ENOENT")
			console.error("找不到插件目录或 package.json");
		else console.error("插件验证失败，请检查目录权限、包大小、清单和入口构建");
	} else console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
