import { hash } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { calculateCost, type Models } from "@earendil-works/pi-ai/models";
import { createSession, defineDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { type ProtectedExecution, WORKSPACE } from "../runtime/system-execution.ts";
import {
	type JobAnswer,
	JobAnswers,
	type JobMeter,
	type JobOutcome,
	jobTools,
	type Snapshot,
	type SystemJob,
} from "../runtime/system-job.ts";

export type { JobMeter, JobOutcome, SystemJob } from "../runtime/system-job.ts";
export type SystemRunner = { dataDir: string; execution: ProtectedExecution; models: Models };
export type SystemRunResult = { outcome: JobOutcome; machine: string; tokens: number; usd: number };

const ContextDoc = defineDoc<{ assignment?: SystemJob; outcome?: JobOutcome; machine?: string }>({
	kind: "p2.system-run-context",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => true,
});
export function snapshotDigest(a: Omit<Snapshot, "digest">) {
	return hash(
		"sha256",
		JSON.stringify([
			"text_stats:v1",
			a.projectId,
			a.taskId,
			a.conversation,
			a.version,
			a.memberId,
			a.attempt,
			a.sample,
			a.expected,
		]),
	);
}
function safeSegment(value: string): string {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value) || value === "..") throw new Error("Invalid system context identity");
	return value;
}

function contextDirectory(root: string, projectId: string, taskId: string) {
	return join(root, "system-runs", safeSegment(projectId), safeSegment(taskId));
}

export function attemptDirectory(root: string, job: SystemJob): string {
	return join(contextDirectory(root, job.projectId, job.taskId), safeSegment(job.memberId), String(job.attempt));
}

export function hasSystemContexts(root: string, projectId: string, taskId: string): boolean | undefined {
	const path = contextDirectory(root, projectId, taskId);
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// 权限或 I/O 错误时保持待核对，不能把无法查询当作已经清空。
		return undefined;
	}
}

export function clearSystemContexts(root: string, projectId: string, taskId: string): void {
	rmSync(contextDirectory(root, projectId, taskId), { recursive: true, force: true });
}

function modelFor(models: Models, reference: string): Model<Api> {
	const slash = reference.indexOf("/");
	if (slash < 1 || slash === reference.length - 1) throw new Error("System model is unavailable");
	const model = models.getModel(reference.slice(0, slash), reference.slice(slash + 1));
	if (!model) throw new Error("System model is unavailable");
	return model;
}

function responseText(message: AssistantMessage): string {
	if (message.stopReason !== "stop" || message.content.some((part) => part.type === "toolCall"))
		throw new Error("System model did not return a completed answer");
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("")
		.trim();
}

function validated<T>(schema: Schema<T>, message: AssistantMessage): T {
	const raw = responseText(message);
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error("System model returned invalid structured output");
	}
	const check = compile(schema);
	if (!check.check(value)) throw new Error("System model returned an invalid role result");
	return value;
}

function parseJob(role: SystemJob["role"], message: AssistantMessage): JobAnswer {
	switch (role) {
		case "manager":
			return validated(JobAnswers.manager, message);
		case "operator":
			return validated(JobAnswers.operator, message);
		case "developer":
			return validated(JobAnswers.developer, message);
		case "reviewer":
			return validated(JobAnswers.reviewer, message);
	}
}

async function sampleCount(
	machine: Awaited<ReturnType<ProtectedExecution["open"]>>,
	sample: string,
	ctx: Context,
): Promise<number> {
	let output = "";
	await machine.check();
	ctx.abortSignal?.throwIfAborted();
	const result = await machine.at(WORKSPACE).exec(
		["/bin/sh", "-c", 'printf %s "$1" | wc -m', "text-stats", sample],
		{
			timeout: 5,
			onOutput: (text, _context, info) => {
				if (info.stream === "stdout") output += text;
			},
		},
		ctx,
	);
	if (!result.ok || result.value.exitCode !== 0) throw new Error("Isolated text-stat check failed");
	const count = Number(output.trim());
	if (!output.trim() || !Number.isSafeInteger(count) || count < 0)
		throw new Error("Isolated text-stat result is invalid");
	return count;
}

export async function runSystemJob(
	runner: SystemRunner,
	job: SystemJob,
	meter: JobMeter,
	ctx: Context,
): Promise<SystemRunResult> {
	const signal = ctx.abortSignal;
	signal?.throwIfAborted();
	if (jobTools[job.role].some((t) => !job.tools.includes(t))) throw new Error("缺少必要工具");
	const vm = await runner.execution.open(job.role, signal);
	try {
		const env = vm.at(WORKSPACE);
		const check = async () => {
			const evidence = await vm.check();
			signal?.throwIfAborted();
			if (!Object.values(evidence).every(Boolean)) throw new Error("隔离失效");
		};
		return await runAttempt(
			{
				dataDir: runner.dataDir,
				models: runner.models,
				machine: env.id,
				check,
				async write(sample) {
					const text = JSON.stringify(sample);
					if (!(await env.writeFile("sample.json", text, ctx)).ok) throw new Error("开发工作区不可写");
					await check();
					const read = await env.readTextFile("sample.json", ctx);
					if (!read.ok || read.value !== text) throw new Error("样例读回失败");
				},
				async count(samples) {
					const counts: number[] = [];
					for (const sample of samples) counts.push(await sampleCount(vm, sample, ctx));
					return counts;
				},
			},
			job,
			meter,
			ctx,
		);
	} finally {
		vm.close();
	}
}

type Attempt = {
	dataDir: string;
	models: Models;
	machine: string;
	prepareModel?(model: Model<Api>): Promise<Models>;
	check(): Promise<void>;
	write(sample: Extract<JobAnswer, { kind: "sample" }>): Promise<void>;
	count(samples: string[]): Promise<number[]>;
};

export async function runAttempt(
	runner: Attempt,
	job: SystemJob,
	meter: JobMeter,
	ctx: Context,
): Promise<SystemRunResult> {
	const { machine, check } = runner;
	const a = job.artifact;
	if (
		job.role === "reviewer" &&
		(!a ||
			a.taskId !== job.taskId ||
			a.projectId !== job.projectId ||
			a.conversation !== job.conversation ||
			a.version !== job.version ||
			a.memberId === job.memberId ||
			a.digest !== snapshotDigest(a))
	)
		throw new Error("复核对象不匹配");
	const directory = attemptDirectory(runner.dataDir, job);
	const signal = ctx.abortSignal;
	await check();
	mkdirSync(join(directory, ".."), { recursive: true, mode: 0o700 });
	mkdirSync(directory, { mode: 0o700 });
	const session = createSession(await openNodeSqliteStorage(join(directory, "context.sqlite")));
	try {
		await session.commit(async (tx) => {
			const doc = await tx.doc(ContextDoc);
			doc.assignment = job;
			doc.machine = machine;
		}, ctx);
		await check();
		const model = modelFor(runner.models, job.model);
		const maxTokens = Math.min(1024, model.maxTokens);
		const input = Buffer.byteLength(job.system) + Buffer.byteLength(job.input) + 256;
		if (input + maxTokens > model.contextWindow) throw new RangeError("上下文超限");
		const ceiling = Math.max(
			...[model.cost, ...(model.cost.tiers ?? [])].map(
				(rate) => (input * Math.max(rate.input, rate.cacheRead, rate.cacheWrite) + maxTokens * rate.output) / 1e6,
			),
		);
		const models = runner.prepareModel ? await runner.prepareModel(model) : runner.models;
		meter.reserve(input + maxTokens, ceiling);
		const message = await models.completeSimple(
			model,
			{
				messages: [
					{ role: "system", content: job.system, timestamp: Date.now() },
					{ role: "user", content: job.input, timestamp: Date.now() },
				],
			},
			{ signal, maxTokens, toolChoice: "none", maxRetries: 0, disableContinuation: true, cacheRetention: "none" },
		);
		const u = message.usage;
		const tokens = Math.max(u.totalTokens, u.input + u.cacheRead + u.cacheWrite + u.output);
		const usd = u.cost.totalFromProvider ? u.cost.total : calculateCost(model, { ...u, cost: { ...u.cost } }).total;
		if (tokens > 0) meter.record(tokens, usd);
		else throw new Error("模型未返回用量");
		await check();
		const parsed = parseJob(job.role, message);
		let outcome: JobOutcome;
		if (parsed.kind === "sample") {
			if (!parsed.sample.isWellFormed()) throw new Error("样例不是有效 Unicode 文本");
			await runner.write(parsed);
			outcome = parsed;
		} else if (parsed.kind === "review") {
			if (!a) throw new Error("缺少复核快照");
			const cases: [string, number][] = [
				[a.sample, a.expected],
				["中🙂", 2],
				["", 0],
				["e\u0301\n", 3],
			];
			const counts = await runner.count(cases.map(([sample]) => sample));
			const passed =
				parsed.passed &&
				counts.length === cases.length &&
				cases.every(([sample, expected], i) => counts[i] === expected && expected === [...sample].length);
			outcome = { kind: "review", digest: a.digest, passed, tests: cases.length };
		} else outcome = parsed;
		await check();
		await session.commit(async (tx) => {
			(await tx.doc(ContextDoc)).outcome = outcome;
		}, ctx);
		await check();
		return { outcome, machine, tokens, usd };
	} finally {
		await session.close(BACKGROUND_CONTEXT);
	}
}
