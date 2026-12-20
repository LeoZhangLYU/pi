import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { WECHAT_SESSION_ID } from "../../plugins/wechat/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { hire, holdIn, startFixture } from "./helpers.ts";

test(
	"运行中心按管理关系展示团队，手机和桌面可只读查看成员活动，微信回执仅在主会话显示",
	{ skip: !browserTests, timeout: 90000 },
	async (t) => {
		const fixture = await startFixture({ web: true });
		let page: Browser | undefined;
		t.after(async () => {
			try {
				await page?.close();
			} finally {
				await fixture.close();
			}
		});
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create(
			{ id: WECHAT_SESSION_ID, cwd: fixture.workspace, title: "Lab" },
			ctx,
		);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const agents = await holdIn(owner, Subagents, {}, "reader");
		await hire(chat, agents, session, { name: "lead", role: "manager" });
		const runner = await hire(chat, agents, session, { name: "runner", manager: "lead" });
		const browser = await Browser.start();
		page = browser;
		await browser.signIn(fixture.owner);
		await browser.call("Page.addScriptToEvaluateOnNewDocument", {
			source: `window.registryErrors=0; const log=console.error;console.error=(message,error,...args)=>{if(error?.kind==='registry_failed'||String(message).includes('registry_failed'))window.registryErrors++;log(message,error,...args)}`,
		});
		const panel = "document.querySelector('[data-testid=operations]')";
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${session}`);
			if (width === 390) {
				await browser.wait("document.querySelector('.messages .assistant') && !document.querySelector('.offline')");
				await browser.click("[aria-label='Team Members (3)']");
				await browser.click(".team-members-panel .foot-button");
				await browser.wait(`${panel}?.querySelector('[data-member=runner]')`);
				assert.deepEqual(
					await browser.evaluate(
						`[window.registryErrors, !!document.querySelector('.team-members-panel'), !!document.querySelector('.settings-sheet')]`,
					),
					[0, false, false],
				);
				await browser.click("[data-tab=health]");
				await browser.click(".ops .sheet-head button[aria-label=Close]");
				await browser.wait(`!${panel}`);
			}
			await browser.click('button[aria-label="Settings"]');
			await browser.wait("document.querySelector('.settings-sheet .foot-button')");
			assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=operations-open]')"), true);
			await browser.click("[data-testid=operations-open]");
			await browser.wait(`${panel}?.querySelector('[data-member=lead] [data-member=runner]')`);
			await browser.wait(`${panel}?.textContent.includes('tokens')`);
			assert.equal(
				await browser.evaluate(`${panel}.querySelector('.sheet-body').scrollWidth<=${panel}.clientWidth`),
				true,
			);
			await browser.click(".ops-tree > li > .ops-detail .ops-link");
			await browser.click("[data-testid=team-trace]");
			await browser.wait("document.querySelector('[data-hop=source] button')");
			assert.equal(await browser.evaluate("!!document.querySelector('.trace-delivery')"), true);
			await browser.click("[data-hop=source] button");
			await browser.wait("document.querySelector('[data-trace-step=tool]')");
			assert.equal(await browser.evaluate("!!document.querySelector('.trace-delivery')"), false);
			await browser.evaluate("history.back()");
			await browser.wait("document.querySelector('[data-testid=team-trace]')");
			await browser.evaluate("history.back()");
			await browser.wait(`${panel}?.querySelector('[data-member=runner]')`);
			await browser.click("[data-tab=health]");
			await browser.wait(`${panel}?.textContent.includes('RSS') && ${panel}?.textContent.includes('WeChat')`);
			await browser.wait(`${panel}?.querySelector('[data-testid=ops-workers]')?.textContent.includes('Lab')`);
			await browser.evaluate(`document.querySelector('.ops input[type=number]').focus()`);
			await browser.call("Input.insertText", { text: "1" });
			await browser.wait(`${panel}?.textContent.includes('token budget reached')`);
			await browser.evaluate(`document.querySelector('.ops .sheet-body').scrollTop=0`);
			await browser.click("[data-tab=usage]");
			await browser.wait(`${panel}?.textContent.includes('faux-1')`);
			await browser.click("[data-tab=quests]");
			await browser.wait(`${panel}?.querySelector('[data-testid=quest-new]')`);
			await browser.click("[data-testid=quest-new]");
			await browser.click("[data-testid=quest-title]");
			await browser.call("Input.insertText", { text: `Release ${width}` });
			await browser.click("[data-testid=quest-save]");
			await browser.wait(`${panel}?.querySelector('[data-lane=todo]')?.textContent.includes('Release ${width}')`);
			await browser.click("[data-lane=todo] button[data-testid=quest-edit]");
			await browser.evaluate(
				`(()=>{const select=document.querySelector('[data-testid=quest-lane]'); select.value='doing';select.dispatchEvent(new Event('change',{bubbles:true}));})()`,
			);
			await browser.click("[data-testid=quest-save]");
			await browser.wait(`${panel}?.querySelector('[data-lane=doing]')?.textContent.includes('Release ${width}')`);
			assert.equal(
				await browser.evaluate(`${panel}.querySelector('.sheet-body').scrollWidth<=${panel}.clientWidth`),
				true,
			);
			await browser.click("[data-tab=team]");
			await browser.click("[data-member=runner] button");
			await browser.wait(`${panel}?.querySelector('[data-conversation="${runner.conversationId}"]')`);
			assert.equal(await browser.evaluate("location.pathname"), `/s/${session}`);
			assert.equal(await browser.evaluate(`${panel}.querySelectorAll('textarea').length`), 0);
			await browser.evaluate("history.back()");
			await browser.wait(`${panel}?.querySelector('[data-member=runner]')`);
			await browser.click(".ops .sheet-head button[aria-label=Close]");
			await browser.wait(`!${panel}`);
		}
	},
);
