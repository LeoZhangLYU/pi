// `@` completion in the web composer completes team members in the main conversation (since the team, 2026-11-16:
// the main agent is the team's only entry, so `@` names its manager/hr members instead of files), with real key
// events: the popover's Enter applies instead of sending, Escape closes. Tab completes a path-like token from the
// session's FileIndex, and IME composition never opens the popover. File completion itself (prefix extraction, quoting,
// insertion) stays covered by completion.test.ts.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { type Fixture, holdIn, startFixture, until } from "./helpers.ts";

const key = (browser: Browser, name: string, code: number) =>
	(async () => {
		await browser.call("Input.dispatchKeyEvent", {
			type: "rawKeyDown",
			key: name,
			code: name,
			windowsVirtualKeyCode: code,
		});
		await browser.call("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: name,
			code: name,
			windowsVirtualKeyCode: code,
		});
	})();
const enter = (browser: Browser) =>
	(async () => {
		await browser.call("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
			text: "\r",
		});
		await browser.call("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
	})();
const popover = (browser: Browser) =>
	browser.evaluate<string>(`document.querySelector('.file-completion')?.textContent ?? ''`);

describe("web composer completion", { skip: !browserTests }, () => {
	let fixture: Fixture;
	let browser: Browser;
	let id: string;
	before(async () => {
		fixture = await startFixture({ web: true });
		mkdirSync(join(fixture.workspace, "src"));
		writeFileSync(join(fixture.workspace, "src/parser.ts"), "");
		writeFileSync(join(fixture.workspace, "pipe.ts"), "");
		writeFileSync(join(fixture.workspace, "README.md"), "");
		id = (
			await (
				await holdIn(fixture.browser(), Sessions, {}, "owner")
			).create({ cwd: fixture.workspace, title: "Completion" }, BACKGROUND_CONTEXT)
		).id;
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
		await browser.metrics(1280, 900);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${id}`);
		await browser.click(".composer textarea");
	});
	after(async () => {
		await browser?.close();
		await fixture?.close();
	});
	const clear = () =>
		browser.evaluate(
			`(()=>{const e=document.querySelector('.composer textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'');e.dispatchEvent(new Event('input',{bubbles:true}));})()`,
		);
	/** The session's HR manager, made at the worker's first start (member-tools.ts `ensureHrManager`). */
	const member = async () => {
		const agents = await holdIn(fixture.browser(), Subagents, {}, "reader");
		try {
			const children = await until(agents.children, (list) =>
				Boolean(list?.[id]?.some((child) => child.role === "hr")),
			);
			return children![id]!.find((child) => child.role === "hr")!.name;
		} finally {
			agents.release();
		}
	};

	it("opens on @ for the team's members, applies with Enter instead of sending, closes with Escape", async () => {
		const name = await member();
		const prefix = name.slice(0, 1);
		await browser.call("Input.insertText", { text: `ask @${prefix}` });
		await browser.wait(
			`document.querySelector('.file-completion')?.textContent.includes(${JSON.stringify(`@${name}`)})`,
		);
		await enter(browser);
		// Completed in place: the member's name plus a space, and the popover's own apply adds another for `@` items.
		await browser.wait(`document.querySelector('.composer textarea').value===${JSON.stringify(`ask @${name}  `)}`);
		assert.equal(await popover(browser), "");
		assert.equal(
			await browser.evaluate<number>(`document.querySelectorAll('.messages .user').length`),
			0,
			"Enter applied the completion, it did not send",
		);
		// Escape closes the popover and keeps the draft as typed.
		await browser.call("Input.insertText", { text: `@${prefix}` });
		await browser.wait("document.querySelector('.file-completion')");
		await key(browser, "Escape", 27);
		await browser.wait("!document.querySelector('.file-completion')");
		assert.equal(
			await browser.evaluate<string>(`document.querySelector('.composer textarea').value`),
			`ask @${name}  @${prefix}`,
		);
		await clear();
	});

	it("Tab completes a path-like token; out-of-scope prefixes show the hint; IME never opens the popover", async () => {
		await browser.call("Input.insertText", { text: "open src/pa" });
		await key(browser, "Tab", 9);
		await browser.wait(`document.querySelector('.composer textarea').value==='open src/parser.ts'`);
		assert.equal(
			await browser.evaluate<boolean>(`document.activeElement===document.querySelector('.composer textarea')`),
			true,
			"Tab stayed in the composer",
		);
		await clear();
		await browser.call("Input.insertText", { text: "see ../x" });
		await key(browser, "Tab", 9);
		await browser.wait(`document.querySelector('.file-completion-hint')?.textContent.includes('session directory')`);
		await key(browser, "Escape", 27);
		await clear();
		await browser.call("Input.imeSetComposition", { text: "@pa", selectionStart: 3, selectionEnd: 3 });
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(await popover(browser), "", "no popover mid-composition");
		await browser.call("Input.insertText", { text: "@pa" });
		await clear();
	});
});
