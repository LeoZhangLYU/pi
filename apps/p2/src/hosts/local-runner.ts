import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { launchSpec, startLocal } from "../runtime/local-launch.ts";
import type { LocalAdmission, LocalProfile } from "../runtime/local-profile.ts";
import { type JobMeter, jobTools, type RunKey, type SystemJob } from "../runtime/system-job.ts";
import { runAttempt, type SystemRunResult } from "./system-runner.ts";

// 首次校准前只放行一项固定统计验证，预留整个作业上限及至少等量的前台余量。
function checkMemory(profile: LocalProfile) {
	const read = (path: string) => readFileSync(path, "utf8").trim();
	let available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(read("/proc/meminfo"))?.[1]) * 1024;
	const group = /^0::(\/.*)$/m.exec(read("/proc/self/cgroup"))?.[1];
	if (!group || group.split("/").includes("..")) throw new Error("无法核对内存约束");
	for (let dir = group; ; dir = dirname(dir)) {
		const path = join("/sys/fs/cgroup", dir);
		let max: string;
		try {
			max = read(join(path, "memory.max"));
		} catch (error) {
			// cgroup v2 真正的层级根没有 memory.max，命名空间中看到的根可能是受限子组。
			if (
				dir === "/" &&
				error instanceof Error &&
				"code" in error &&
				error.code === "ENOENT" &&
				statSync(path).ino === 1 &&
				read(join(path, "cgroup.controllers")).split(/\s+/).includes("memory")
			)
				break;
			throw new Error("无法核对内存约束", { cause: error });
		}
		if (max !== "max") {
			const current = read(join(path, "memory.current"));
			if (!/^\d+$/.test(max) || !/^\d+$/.test(current)) throw new Error("无法核对内存约束");
			available = Math.min(available, Number(max) - Number(current));
		}
		if (dir === "/") break;
	}
	if (!(available >= 2 * (profile.stats.memory + profile.stats.scratch))) throw new Error("内存余量不足或未知");
}

// 这些适配器直接使用模型的 baseUrl；依赖账号、部署或环境变量二次选址的路由不能按目录报价。
const fixedApis = new Set([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"mistral-conversations",
	"p2-faux",
]);
const dynamicProviders = new Set(["azure", "cloudflare-workers-ai", "cloudflare-ai-gateway", "github-copilot"]);

export function localEndpoint(model: Model<Api>) {
	if (!fixedApis.has(model.api) || dynamicProviders.has(model.provider) || /[{}]/.test(model.baseUrl)) return;
	if (!URL.canParse(model.baseUrl)) return;
	const url = new URL(model.baseUrl);
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
	return model.baseUrl;
}

type Resources = {
	admission: LocalAdmission;
	profile: LocalProfile;
	models: Models;
	mayStart: (key: RunKey) => boolean;
};

export function localRunner({ admission, profile, models, mayStart }: Resources) {
	return async function runLocalStats(
		key: RunKey,
		job: SystemJob,
		meter: JobMeter,
		parent: Context,
	): Promise<SystemRunResult> {
		const ctx = withAbortSignal(admission.lost, parent);
		const check = async () => {
			ctx.abortSignal?.throwIfAborted();
			const gate = await admission.check();
			if (
				gate.kind !== "local" ||
				!gate.active ||
				gate.epoch !== key.epoch ||
				profile.epoch !== key.epoch ||
				job.taskId !== key.requestId ||
				job.role !== key.step ||
				job.epoch !== key.generation ||
				job.memberId !== key.memberId ||
				job.attempt !== key.attempt ||
				jobTools[job.role].some((tool) => !job.tools.includes(tool)) ||
				!mayStart(key)
			)
				throw new Error("作业资格已变化");
		};
		await check();
		checkMemory(profile);
		async function measure(role: "developer" | "reviewer", samples: string[]) {
			await check();
			checkMemory(profile);
			const run = await startLocal(launchSpec(profile, role), ctx);
			try {
				return (await run.send({ samples })).counts;
			} finally {
				await run.exited;
			}
		}
		return runAttempt(
			{
				dataDir: profile.control,
				models,
				async prepareModel(model) {
					const endpoint = localEndpoint(model);
					const provider = models.getProvider(model.provider);
					if (!endpoint || !provider) throw new Error("无法确认模型目的地");
					const auth = await models.getAuth(model, { signal: ctx.abortSignal });
					await check();
					if (
						!auth ||
						(auth.auth.baseUrl ?? model.baseUrl) !== endpoint ||
						models.getProvider(model.provider) !== provider
					)
						throw new Error("认证后的模型目的地已变化");
					// completeSimple 会再次调用 getAuth。只给本次请求复用已核对的认证结果，不修改共享目录。
					const pinned = createModels();
					pinned.setProvider(provider);
					pinned.getAuth = async () => auth;
					return pinned;
				},
				check,
				machine: `local:${key.step}:${randomUUID()}`,
				async write({ sample }) {
					const counts = await measure("developer", [sample]);
					if (counts.length !== 1 || counts[0] !== [...sample].length) throw new Error("受限开发样例不一致");
				},
				count: (samples) => measure("reviewer", samples),
			},
			job,
			meter,
			ctx,
		);
	};
}
