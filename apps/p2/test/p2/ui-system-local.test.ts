import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createFakeModels } from "../../plugins/models/fake.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { CapabilityLookup } from "../../plugins/system-team/contract.ts";
import { RequestStore } from "../../plugins/system-team/store.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, TEST } from "./helpers.ts";
import { localFixture, localSession } from "./local-fixture.ts";

test("无法核价时详情指出被阻止的角色和原因", { skip: !browserTests, timeout: 60000 }, async (t) => {
	const browser = await Browser.start();
	t.after(() => browser.close());
	const f = await localFixture(t);
	const api = await localSession(f, { web: true });
	await f.stop();
	const instance = await f.start({
		web: true,
		resources: {
			createModels: () => {
				const models = createFakeModels();
				const provider = models.getProvider("faux")!;
				models.setProvider({
					...provider,
					getModels: () => provider.getModels().map((model) => ({ ...model, api: "azure-openai-responses" })),
				});
				return models;
			},
		},
	});
	await browser.signIn(instance.owner);
	await browser.call("Page.addScriptToEvaluateOnNewDocument", {
		source: `localStorage.setItem('p2-language','zh-CN')`,
	});
	await browser.metrics(390, 844);
	await browser.open(`http://127.0.0.1:${instance.server.port}/s/${api.session}`);
	await browser.click("[data-testid=capability-result]");
	await browser.wait("document.querySelector('[data-testid=system-budget-issue]')");
	const issue = await browser.evaluate<string>(
		"document.querySelector('[data-testid=system-budget-issue]').textContent",
	);
	assert.match(issue, /经理/);
	assert.match(issue, /路由/);
	assert.equal(await browser.evaluate("Boolean(document.querySelector('[data-testid=system-start]'))"), false);
});

test("旧普通评估保持只读，不加载本代管理详情", { skip: !browserTests, timeout: 60000 }, async (t) => {
	const f = await localFixture(t);
	delete process.env.P2_SYSTEM_TEAM;
	const ordinary = await f.start();
	const { id: session } = await (await holdIn(ordinary.browser(), Sessions, {}, "owner")).create(
		{ cwd: f.work },
		TEST,
	);
	const history = new RequestStore(join(f.data, "capability-requests.sqlite"));
	const request = history.assess(session, {
		key: 1,
		conversation: 1,
		objective: "读取历史评估",
		constraints: [],
		tool: "legacy_tool",
	});
	history.close();
	await f.stop();
	process.env.P2_SYSTEM_TEAM = "local";
	await f.enroll();
	const instance = await f.start({ web: true });
	const lookup = await holdIn(instance.browser(), CapabilityLookup, {}, "owner");
	const saved = await lookup.inspect({ id: request.id }, TEST);
	assert.ok(saved && saved.objective === "读取历史评估" && saved.progress === undefined);
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.signIn(instance.owner);
	await browser.metrics(1440, 844);
	await browser.open(`http://127.0.0.1:${instance.server.port}/s/${session}`);
	await browser.wait('document.querySelector("[aria-label=Settings]")');
	await browser.click("[aria-label=Settings]");
	await browser.click("[data-testid=plugins-open]");
	await browser.click("[data-testid=capability-id]");
	await browser.call("Input.insertText", { text: request.id });
	await browser.click("[data-testid=capability-lookup]");
	const details = "document.querySelector('[data-testid=capability-details]')";
	await browser.wait(`${details} !== null`);
	assert.match(await browser.evaluate<string>(`${details}.textContent`), /读取历史评估/);
	assert.equal(await browser.evaluate(`Boolean(${details}.querySelector('.system-controls'))`), false);
	assert.equal(await browser.evaluate(`Boolean(${details}.querySelector('[role=alert]'))`), false);
});

test("申请详情双尺寸核对预算，放弃预览不启动；确认后能查回执", { skip: !browserTests, timeout: 100000 }, async (t) => {
	const browser = await Browser.start();
	t.after(() => browser.close());
	const f = await localFixture(t);
	const api = await localSession(f, { web: true, resumeText: "文档甲中🙂" });
	await browser.signIn(api.instance.owner);
	await browser.call("Page.addScriptToEvaluateOnNewDocument", {
		source: `localStorage.setItem('p2-language','zh-CN')`,
	});
	const selector = (id: string) => `[data-testid=${id}]`;
	const shown = (id: string) => `document.querySelector('${selector(id)}')`;
	async function click(id: string) {
		await browser.wait(shown(id));
		await browser.evaluate(`${shown(id)}.scrollIntoView({block:'center'})`);
		await browser.click(selector(id));
	}
	for (const width of [390, 1440]) {
		await browser.metrics(width, 844);
		await browser.open(`http://127.0.0.1:${api.instance.server.port}/s/${api.session}?lang=zh-CN`);
		await click("capability-result");
		await browser.wait(shown("system-budget"));
		assert.equal(
			await browser.evaluate(`(${shown("capability-details")}.innerText.match(/待确认开发预算/g)||[]).length`),
			1,
		);
		await click("system-start");
		await browser.wait(shown("system-confirm"));
		assert.match(await browser.evaluate<string>(`${shown("system-confirm")}.textContent`), /按此预算准备/);
		assert.ok(
			await browser.evaluate(`${shown("system-preview")}.scrollWidth<=${shown("system-preview")}.clientWidth`),
		);
		assert.match(await browser.evaluate<string>(`${shown("system-preview")}.textContent`), /32,?000/);
		await browser.evaluate(`${shown("system-confirm")}.scrollIntoView({block:'center'})`);
		const dir = process.env.P2_TEST_LOCAL_ARTIFACTS;
		if (dir) {
			const { data } = (await browser.call("Page.captureScreenshot", { format: "png" })) as { data: string };
			writeFileSync(join(dir, `budget-${width}.png`), Buffer.from(data, "base64"));
		}
		await click("system-dismiss");
		await browser.wait(`!${shown("system-confirm")}`);
		assert.equal((await api.inspect()).task?.work?.calls, 0);
	}
	await click("system-start");
	await click("system-confirm");
	await browser.wait(`!${shown("system-preview")} && !${shown("system-start")}`);
	assert.equal((await api.inspect()).history.filter((r) => r.action === "start").length, 1);
	for (const width of [390, 1440]) {
		await browser.metrics(width, 844);
		await click("system-grant_text_stats");
		await browser.wait(shown("system-confirm"));
		const preview = await browser.evaluate<string>(`${shown("system-preview")}.innerText`);
		assert.match(preview, /业务模型/);
		assert.match(preview, /text_stats:v1/);
		assert.ok(
			await browser.evaluate(`${shown("system-preview")}.scrollWidth<=${shown("system-preview")}.clientWidth`),
		);
		await browser.evaluate(`${shown("system-confirm")}.scrollIntoView({block:'center'})`);
		const dir = process.env.P2_TEST_LOCAL_ARTIFACTS;
		if (dir) {
			const { data } = (await browser.call("Page.captureScreenshot", { format: "png" })) as { data: string };
			writeFileSync(join(dir, `grant-${width}.png`), Buffer.from(data, "base64"));
		}
		await click(width === 390 ? "system-dismiss" : "system-confirm");
		await browser.wait(`!${shown("system-preview")}`);
	}
	await browser.wait(`${shown("capability-delivered")}?.innerText.includes('码点数： 5')`);
	assert.equal((await api.inspect()).phase, "ready");
	unlinkSync(join(f.profile.control, "..", "..", "trust.json"));
	await assert.rejects(api.inspect());
	await browser.wait(`!${shown("system-progress")} && ${shown("local-gate")}?.innerText.includes('只读评估')`);
	assert.match(await browser.evaluate<string>(`${shown("local-gate")}.innerText`), /信任/);
});
