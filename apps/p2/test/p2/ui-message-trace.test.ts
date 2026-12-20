import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, startFixture, textsOf, until } from "./helpers.ts";

test("手机和桌面从消息及回答打开追踪，返回后留在原会话", { skip: !browserTests, timeout: 60_000 }, async (t) => {
	const fixture = await startFixture({ web: true });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const row = await sessions.create({ cwd: fixture.workspace, title: "Trace" }, ctx);
	const chat = await holdIn(owner, Chat, { session: row.id, conversation: row.main }, "participant");
	const sent = await chat.send({ text: "steps", requestId: "steps" }, ctx);
	await until(chat.view, (view) => textsOf(view).some((text) => text.includes("Echo: steps")));
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.signIn(fixture.owner);
	const panel = "document.querySelector('[data-testid=message-trace]')";
	for (const [width, height, source] of [
		[390, 844, ".user"],
		[1440, 900, ".assistant"],
	] as const) {
		await browser.metrics(width, height);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${row.id}`);
		await browser.wait(
			"document.querySelector('.assistant .message-actions') && !document.querySelector('.offline')",
		);
		const action = `${source} [data-testid=trace-action]`;
		assert.equal(await browser.evaluate(`!!document.querySelector('${action}')`), true);
		await browser.click(action);
		await browser.wait(`${panel}?.querySelectorAll('[data-trace-step]').length === 5`);
		const body = await browser.evaluate<string>(`${panel}.textContent`);
		assert.ok(body.includes(`#${sent.submissionId}`));
		assert.match(body, /faux-1/);
		assert.doesNotMatch(body, /Echo:|fixture.txt|Looking at/);
		assert.equal(
			await browser.evaluate(`${panel}.querySelector('.sheet-body').scrollWidth <= ${panel}.clientWidth`),
			true,
		);
		await browser.click("[data-testid=trace-refresh]");
		await browser.wait(`${panel}?.querySelectorAll('[data-trace-step]').length === 5`);
		await browser.evaluate("history.back()");
		await browser.wait(`!${panel}`);
		assert.equal(await browser.evaluate("location.pathname"), `/s/${row.id}`);
	}
});
