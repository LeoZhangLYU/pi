// The new-session surface in the browser: the hidden topbar title, the hero's provider sign-in, the model sheet, the
// directory picker, and a first message with an attachment. All providers and data are disposable.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Models } from "../../plugins/models/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { type Fixture, startFixture } from "./helpers.ts";

const setInput = (selector: string, value: string) =>
	`(() => { const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(input.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true})); })()`;

describe("new-session surface", { skip: !browserTests }, () => {
	let fixture: Fixture;
	let browser: Browser;
	before(async () => {
		fixture = await startFixture({ web: true });
		await fixture
			.browser()
			.hold(Models, {}, BACKGROUND_CONTEXT)
			.setDefault({ provider: "faux", modelId: "faux-1", thinkingLevel: "off" }, BACKGROUND_CONTEXT);
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
	});
	after(async () => {
		await browser?.close();
		await fixture?.close();
	});

	it("hides the new-session title, opens sign-in and the model sheet, selects cwd, and sends an attached first message", async () => {
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/`);
		await browser.wait(`document.querySelector('.composer textarea') && !document.querySelector('.offline')`);
		assert.equal(
			await browser.evaluate<string>(`getComputedStyle(document.querySelector('.topbar .title')).visibility`),
			"hidden",
		);
		assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.hero input').length`), 0);
		await browser.wait(
			`[...document.querySelectorAll('.hero button')].some(e=>e.textContent==='Sign in to a provider')`,
		);
		await browser.evaluate(
			`[...document.querySelectorAll('.hero button')].find(e=>e.textContent==='Sign in to a provider').classList.add('test-signin')`,
		);
		await browser.click(".test-signin");
		await browser.wait(`document.querySelector('[role=dialog][aria-label=Providers]')`);
		await browser.click("[role=dialog] button[aria-label=Close]");
		await browser.click('button[aria-label="Model and thinking"]');
		await browser.wait(`document.querySelector('[role=dialog][aria-label=Model] input[aria-label="Search models"]')`);
		await browser.evaluate(setInput('input[aria-label="Search models"]', "faux"));
		await browser.wait(
			`document.querySelector('.model-list .empty-note')?.textContent==='No models match. Only signed-in providers are listed.'`,
		);
		await browser.click("[role=dialog] button[aria-label=Close]");
		await browser.click(".cwd-pick");
		await browser.wait(`document.querySelector('.directory-use:not(:disabled)')`);
		await browser.evaluate(setInput("input[aria-label=Directory]", fixture.workspace));
		await browser.evaluate(`document.querySelector('input[aria-label=Directory]').form.requestSubmit()`);
		await browser.wait(
			`document.querySelector('.directory-use:not(:disabled)')?.textContent.trim()===${JSON.stringify(`Use ${fixture.workspace}`)}`,
		);
		await browser.click(".directory-use");
		await browser.wait(`!document.querySelector('[role=dialog]')`);
		writeFileSync(join(fixture.workspace, "first.txt"), "First-message attachment\n");
		const document = (await browser.call("DOM.getDocument")) as { root: { nodeId: number } };
		const node = (await browser.call("DOM.querySelector", {
			nodeId: document.root.nodeId,
			selector: ".composer input[type=file]",
		})) as { nodeId: number };
		await browser.call("DOM.setFileInputFiles", {
			nodeId: node.nodeId,
			files: [join(fixture.workspace, "first.txt")],
		});
		await browser.wait(`document.querySelector('.attachment-name')?.textContent==='first.txt'`);
		await browser.evaluate(setInput(".composer textarea", "First prompt"));
		await browser.click("button[aria-label=Send]");
		await browser.wait(
			`location.pathname.startsWith('/s/') && document.querySelector('.messages .bubble-files')?.textContent.includes('first.txt')`,
		);
		await browser.wait(`document.querySelector('.messages .assistant')?.textContent.includes('Echo: First prompt')`);
		// The session's topbar shows the location the first message was sent from (the title went with the sidebar).
		await browser.wait(
			`document.querySelector('.title-cwd')?.textContent.trim()===${JSON.stringify(fixture.workspace)}`,
		);
		assert.equal(await browser.evaluate<string>(`document.querySelector('.composer textarea').value`), "");
	});
});
