import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SummarySchema } from "../../plugins/system-team/contract.ts";
import { type LocalChange, LocalControl } from "../../plugins/system-team/local-contract.ts";
import { enrollLocal, readLocalProfile } from "../../src/hosts/local-admission.ts";
import { APP, type Fixture, holdIn, startFixture, TEST, textsOf, until } from "./helpers.ts";

export async function localSession(
	f: Awaited<ReturnType<typeof localFixture>>,
	options: { web?: boolean; session?: string; resumeText?: string } = {},
) {
	const instance = await f.start({ web: options.web ?? false });
	const owner = instance.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = options.session ?? (await sessions.create({ cwd: f.work }, TEST)).id;
	const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
	const text = `request_capability ${JSON.stringify({ action: "propose", objective: "统计 Unicode 码点", constraints: ["仅限文本"], tool: "text_stats", resumeText: options.resumeText })}`;
	await chat.send({ requestId: randomUUID(), text }, TEST);
	const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
	const result = view?.entries.flatMap((e) => e.model ?? []).findLast((m) => m.role === "toolResult");
	assert.ok(
		result && !result.isError && compile(SummarySchema).check(result.details),
		JSON.stringify(result?.content),
	);
	assert.equal(result.details.phase, "unconfirmed");
	const target = result.details.id;
	const control = await holdIn(owner, LocalControl, {}, "owner");
	const inspect = () => control.inspect({ target }, TEST);
	async function change(change: LocalChange, subject = target) {
		const { revision } = await control.inspect({ target: subject }, TEST);
		const { previewId } = await control.preview({ target: subject, expectedRevision: revision, change }, TEST);
		return control.confirm({ previewId, operationId: randomUUID() }, TEST);
	}
	return { instance, owner, sessions, session, chat, target, control, inspect, change };
}

export async function localFixture(t: TestContext, web = true) {
	const root = mkdtempSync(join(tmpdir(), "p2-local-"));
	const data = join(root, "p2"),
		work = join(root, "work");
	mkdirSync(data, { mode: 0o700 });
	mkdirSync(work);
	writeFileSync(join(data, "owner-key"), randomBytes(32).toString("hex"), { mode: 0o600 });
	writeFileSync(join(data, "owner-cookie-version"), "signed-v1\n");
	const before = process.env;
	process.env = { ...before, P2_SYSTEM_TEAM: "local", P2_SYSTEM_TEAM_ACTIVE: "1" };
	let fixture: Fixture | undefined;
	async function stop() {
		await fixture?.close();
		fixture = undefined;
	}
	t.after(async () => {
		try {
			await stop();
		} finally {
			process.env = before;
			rmSync(root, { recursive: true, force: true });
		}
	});
	async function enroll() {
		process.env.P2_SYSTEM_LOCAL_SEAL = await enrollLocal(data, APP, { roots: [work], web });
		const current = readLocalProfile(data, APP);
		assert.ok(current);
		return current;
	}
	const profile = await enroll();
	return {
		root,
		data,
		work,
		profile,
		enroll,
		stop,
		async start(options: Parameters<typeof startFixture>[0] = {}) {
			await stop();
			fixture = await startFixture({ ...options, dataDir: data, port: 0, fake: options.fake ?? true });
			return fixture;
		},
	};
}
