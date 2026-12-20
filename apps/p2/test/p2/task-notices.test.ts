import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { constant, Session, whenLive } from "@p2/app/v1";
import { type HarnessParts, pluginDocument, type TeamCompletion, TeamEventReader, TeamEvents } from "@p2/app/v1/worker";
import { type Inbox, Notices } from "../../examples/task-notices/contract.ts";
import noticesWorker from "../../examples/task-notices/worker.ts";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { Subagents as Registry, readTeamEvents } from "../../plugins/subagents/contract.worker.ts";
import { installLocal, selectVersion } from "../../src/hosts/external-plugins.ts";
import { Browser, browserTests } from "./browser.ts";
import {
	APP,
	expectChord,
	hire,
	holdIn,
	nativeFacet,
	startFixture,
	TEST,
	testHost,
	until,
	workerFacet,
} from "./helpers.ts";

const completion: TeamCompletion = { seq: 1, id: 1, member: "runner", status: "done", at: 1 };

async function isolatedWorker(t: TestContext, resume: boolean, published: TeamCompletion[]) {
	const durable = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry: createRegistry() },
		TEST,
	);
	t.after(() => durable.close(TEST));
	const model = { provider: "faux", modelId: "faux-1" };
	await durable.root(TEST, { agent: { model } });
	const session = { id: "sample", cwd: "/tmp", model, thinkingLevel: "off" as const, resume };
	const fixture = await testHost({
		address: Session({ id: session.id }),
		kind: "worker",
		facets: [
			workerFacet({
				// 此处只用内存会话，不提供执行环境或模型请求。
				harness: { durable } as HarnessParts,
				worker: { init: { app: APP, dataDir: "/tmp", fake: true, generation: 1, values: { session } } },
			}),
			nativeFacet(TeamEventReader, readTeamEvents),
			noticesWorker,
		],
		stubs: [[TeamEvents, { recent: constant(published) }]],
	});
	t.after(() => fixture.close());
	return { durable, fixture };
}

test("切换偏好时，已提交但尚未投递的事件沿用旧偏好", async (t) => {
	const { durable, fixture } = await isolatedWorker(t, true, []);
	const owner = fixture.client({ kind: "owner", access: "local" });
	const notices = await holdIn(owner, Notices, { session: "sample" }, "owner");
	await notices.configure({ mode: "off", revision: 0 }, TEST);
	await durable.commit(async (tx) => {
		(await tx.doc(Registry, ROOT_CONVERSATION_ID)).completions = [completion];
	}, TEST);
	await notices.configure({ mode: "all", revision: 1 }, TEST);
	await durable.commit(async (tx) => {
		(await tx.doc(Registry, ROOT_CONVERSATION_ID)).completions?.push({ ...completion, seq: 2, id: 2 });
	}, TEST);
	await notices.configure({ mode: "off", revision: 2 }, TEST);
	const saved = await until(notices.inbox, (v) => v?.revision === 3);
	assert.equal(saved.through, 2);
	assert.deepEqual(
		saved.items.map((item) => item.id),
		[2],
	);
});

test("归档索引模式不创建收件箱或推进游标", async (t) => {
	const { durable, fixture } = await isolatedWorker(t, false, [completion]);
	const inbox = pluginDocument<Inbox>("task-notices", "inbox", {
		version: 1,
		initial: () => assert.fail("不应创建文档"),
	});
	// 让初次订阅和内存存储的提交完成，否则关闭宿主会提前取消订阅。
	await new Promise<void>((resolve) => setImmediate(resolve));
	await fixture.close();
	assert.deepEqual(fixture.errors, []);
	assert.equal(await durable.snapshot(inbox, TEST), undefined);
});

async function setup(t: TestContext, web = false) {
	const dataDir = mkdtempSync(join(tmpdir(), "p2-notices-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	await installLocal(dataDir, join(APP, "examples/task-notices"));
	await selectVersion(dataDir, "task-notices", { enabled: true });
	const f = await startFixture({ dataDir, web });
	t.after(() => f.close());
	assert.ok(f.server.plugins.includes("task-notices"));
	const owner = f.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ title: "Notices", cwd: f.workspace }, TEST);
	const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
	const agents = await holdIn(owner, Subagents, {}, "reader");
	await hire(chat, agents, session, { name: "runner", message: "private sample" });
	const notices = await holdIn(owner, Notices, { session }, "owner");
	const first = await until(notices.inbox, (v) => !!v?.items.some((item) => item.member === "runner"));
	assert.doesNotMatch(JSON.stringify(first), /private sample|Echo:|staff/);
	return { dataDir, f, notices, sessions, session, owner, chat, first };
}

test("任务通知隔离会话、拒绝非所有者、保留更新的未读并恢复偏好", { timeout: 80000 }, async (t) => {
	const { dataDir, f, notices, sessions, session, owner, chat, first } = await setup(t);
	const worker = f.as({ kind: "worker", session, generation: 1 });
	await expectChord(whenLive(worker.hold(Notices, { session }, TEST)), "forbidden");
	const other = await sessions.create({ title: "Other", cwd: f.workspace }, TEST);
	const separate = await holdIn(owner, Notices, { session: other.id }, "owner");
	assert.equal((await until(separate.inbox, Boolean)).items.length, 0);
	await notices.configure({ mode: "failed", revision: 0 }, TEST);
	await expectChord(notices.configure({ mode: "off", revision: 0 }, TEST), "invalid");
	const send = async (message: string) => {
		await until(chat.view, (v) => !(v?.docs["pi.live"] as { run?: unknown })?.run);
		await chat.send(
			{ text: `subagent ${JSON.stringify({ action: "send", name: "runner", message })}`, requestId: message },
			TEST,
		);
	};
	await send("normal");
	const filtered = await until(notices.inbox, (v) => !!v && v.through > first.through);
	assert.equal(filtered.items.length, first.items.length);
	await send("empty-result twice");
	const failed = await until(notices.inbox, (v) => v?.items.at(-1)?.status === "failed");
	await notices.ack({ through: first.through }, TEST);
	await notices.ack({ through: 0 }, TEST);
	await expectChord(notices.ack({ through: failed.through + 10 }, TEST), "invalid");
	const saved = await until(notices.inbox, (v) => v?.read === first.through);
	assert.ok(saved.read < failed.through);
	await f.close();
	const restart = await startFixture({ dataDir });
	try {
		const ref = await holdIn(restart.browser(), Notices, { session }, "owner");
		assert.deepEqual(await until(ref.inbox, Boolean), saved);
		await ref.configure({ mode: "off", revision: 1 }, TEST);
		await until(ref.inbox, (v) => v?.mode === "off");
	} finally {
		await restart.close();
	}
});

test("手机团队入口与桌面设置入口均能读通知、标记已读并返回", { skip: !browserTests, timeout: 90000 }, async (t) => {
	const { f, session, notices, first } = await setup(t, true);
	const browser = await Browser.start();
	try {
		await browser.signIn(f.owner);
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
			if (width === 390) {
				await browser.click('[aria-label="Team Members (2)"]');
				await browser.click("[data-testid=team-notices]");
			} else {
				await browser.click("[aria-label=Settings]");
				await browser.click("[data-testid=settings-notices]");
			}
			await browser.wait(`document.querySelector('[data-testid=notices]')?.textContent.includes('runner')`);
			assert.ok(
				await browser.evaluate(
					`(()=>{const el=document.querySelector('[data-testid=notices] .sheet-body');return el.scrollWidth<=el.clientWidth})()`,
				),
			);
			if (width === 390) {
				await browser.click("[data-testid=notices-ack]");
				await until(notices.inbox, (v) => v?.read === first.through);
			} else {
				await browser.click("[data-mode=failed]");
				await until(notices.inbox, (v) => v?.mode === "failed");
			}
			await browser.evaluate("history.back()");
			await browser.wait("!document.querySelector('[data-testid=notices]')");
		}
	} finally {
		await browser.close();
	}
});
