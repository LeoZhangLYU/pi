// Main-view controls exercise real browser events against fake providers and disposable data.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { shortPath } from "../../src/web/path-label.ts";
import { Browser, browserTests } from "./browser.ts";
import { type Fixture, holdIn, poll, startFixture, until } from "./helpers.ts";

const input = (selector: string, value: string) =>
	`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`;
describe("chat control parity", { skip: !browserTests }, () => {
	let fixture: Fixture, browser: Browser, id: string;
	before(async () => {
		fixture = await startFixture({ web: true });
		id = (
			await (
				await holdIn(fixture.browser(), Sessions, {}, "owner")
			).create({ cwd: fixture.workspace, title: "Control parity" }, BACKGROUND_CONTEXT)
		).id;
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
	});
	after(async () => {
		await browser?.close();
		await fixture?.close();
	});
	it("shows one canonical toolbar, opens the model picker from the footer, shows no spend and no viewer count", async () => {
		await browser.metrics(390, 844);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${id}`);
		await browser.wait(`document.querySelector('.session-stats')`);
		assert.deepEqual(
			await browser.evaluate<string[]>(
				`[...document.querySelectorAll('.topbar>button')].map(e=>e.getAttribute('aria-label'))`,
			),
			["Team Members (0)", "Tasks (0)", "Terminal", "Workspace", "Settings"],
		);
		await browser.click('button[aria-label="Model and thinking"]');
		await browser.wait(`document.querySelector('[role=dialog][aria-label=Model]')`);
		await browser.click("[role=dialog] button[aria-label=Close]");
		await browser.evaluate(input(".composer textarea", "hello controls"));
		await browser.click("button[aria-label=Send]");
		await browser.wait(
			`document.querySelector('.messages .assistant')?.textContent.includes('Echo: hello controls') && !document.querySelector('.composer .round.stop')`,
		);
		// The footer has the cache hit rate and the context bar; no spend, no viewer count.
		const footer = await browser.evaluate<{ text: string; costLink: boolean; viewers: boolean }>(
			`({ text: document.querySelector('.session-stats').textContent, costLink: Boolean(document.querySelector('.cost-link')), viewers: Boolean(document.querySelector('.client-count')) })`,
		);
		assert.match(footer.text, /chr/);
		assert.doesNotMatch(footer.text, /\$/);
		assert.equal(footer.costLink, false);
		assert.equal(footer.viewers, false);
		// The sent message and the answer show their time, with the full moment as the tooltip; the message has Copy.
		const times = await browser.evaluate<{ actions: string[]; sent: number; title: boolean }[]>(
			`[...document.querySelectorAll('.messages .user, .messages .assistant')].filter((e) => e.querySelector('.message-actions')).map((e) => { const time = e.querySelector('.message-actions .message-time'); return { actions: [...e.querySelector('.message-actions').children].map((child) => child.classList.contains('message-time') ? 'time' : child.getAttribute('aria-label')), sent: Date.now() - Date.parse(time.dateTime), title: Boolean(time.title) }; })`,
		);
		assert.deepEqual(
			times.map(({ actions, title }) => ({ actions: actions.filter((action) => action !== "Reply"), title })),
			[
				{ actions: ["time", "Edit", "Message trace", "Copy"], title: true },
				{ actions: ["Copy", "Branch from here", "Message trace", "time"], title: true },
			],
		);
		assert.ok(times.every(({ sent }) => sent >= 0 && sent < 60_000));
	});
	it("keeps the unsent draft and attachments while the working directory moves, without losing history", async () => {
		await browser.metrics(1280, 900);
		await browser.evaluate(input(".composer textarea", "Unsent draft"));
		await browser.evaluate(
			`(()=>{const d=new DataTransfer();d.items.add(new File(['kept'],'kept.txt',{type:'text/plain'}));const m=document.querySelector('main');m.dispatchEvent(new DragEvent('dragenter',{bubbles:true,dataTransfer:d}));m.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:d}));})()`,
		);
		await browser.wait(`document.querySelector('.attachment-name')?.textContent==='kept.txt'`);
		// The topbar's cwd button opens the picker; moving there keeps the composer's draft and attachment (the Settings
		// sheet has no working-directory entry any more, so both moves go through the button).
		for (const directory of [join(fixture.workspace, "moved"), fixture.workspace]) {
			mkdirSync(directory, { recursive: true });
			await browser.click(".title-cwd");
			await browser.wait(`document.querySelector('.directory-use:not(:disabled)')`);
			assert(
				await browser.evaluate<boolean>(
					`document.querySelector('[role=dialog]').getAttribute('aria-label')==='Working directory'`,
				),
			);
			await browser.evaluate(input("input[aria-label=Directory]", directory));
			await browser.evaluate(`document.querySelector('input[aria-label=Directory]').form.requestSubmit()`);
			await browser.wait(
				`document.querySelector('.directory-use:not(:disabled)')?.textContent.trim()===${JSON.stringify(`Use ${directory}`)}`,
			);
			await browser.click(".directory-use");
			// The label reads `~` for home directories: compare against the same shortening the UI applies.
			await browser.wait(
				`document.querySelector('.title-cwd')?.textContent===${JSON.stringify(shortPath(directory))}`,
			);
			await browser.wait(
				`document.querySelector('.messages .assistant')?.textContent.includes('Echo: hello controls')`,
			);
		}
		// The move kept the composer's unsent draft and its attachment.
		assert.equal(
			await browser.evaluate<string>(`document.querySelector('.composer textarea').value`),
			"Unsent draft",
		);
		assert.equal(
			await browser.evaluate<string>(`document.querySelector('.attachment-name').textContent`),
			"kept.txt",
		);
		await browser.click('button[aria-label="Remove kept.txt"]');
		await browser.evaluate(input(".composer textarea", ""));
		const session = await holdIn(fixture.browser(), Sessions, {}, "owner");
		await until(session.sessions, (list) => list?.find((row) => row.id === id)?.cwd === fixture.workspace);
		const chat = await holdIn(fixture.browser(), Chat, { session: id, conversation: 1 }, "participant");
		await chat.send({ text: "slow controls", requestId: "slow-controls" }, BACKGROUND_CONTEXT);
		await browser.wait(`document.querySelector('button[aria-label=Stop]')`);
		await browser.click(".title-cwd");
		await browser.wait(`document.querySelector('.directory-use:not(:disabled)')`);
		await browser.click(".directory-use");
		await browser.wait(
			`document.querySelector('.toast')?.textContent.includes('Stop the current run before changing directory')`,
		);
		await browser.click("button[aria-label=Stop]");
	});
	it("attaches pasted images like picked files and leaves text pastes to the textarea", async () => {
		const pasted = (
			await (
				await holdIn(fixture.browser(), Sessions, {}, "owner")
			).create({ cwd: fixture.workspace, title: "Paste" }, BACKGROUND_CONTEXT)
		).id;
		await browser.metrics(1280, 900);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${pasted}`);
		await browser.wait(`document.querySelector('.chat .composer textarea')`);
		// A 1x1 PNG; `paste(text, names)` dispatches a paste of that text and PNGs and returns whether it was cancelled.
		await browser.evaluate(
			`window.paste=(text,names)=>{const png=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),c=>c.charCodeAt(0));const d=new DataTransfer();if(text)d.setData('text/plain',text);for(const name of names)d.items.add(new File([png],name,{type:'image/png'}));return !document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))}`,
		);
		assert.equal(await browser.evaluate<boolean>(`paste('', ['image.png', ''])`), true);
		await browser.wait(`document.querySelectorAll('.attachment img').length===2`);
		assert.deepEqual(
			await browser.evaluate<string[]>(`[...document.querySelectorAll('.attachment-name')].map(e=>e.textContent)`),
			["image.png", "pasted-image.png"],
		);
		// Text with a picture of it (an Office copy) and plain text keep the default paste and attach nothing.
		assert.equal(await browser.evaluate<boolean>(`paste('a1\\tb1', ['cells.png'])`), false);
		assert.equal(await browser.evaluate<boolean>(`paste('just text', [])`), false);
		assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.attachment').length`), 2);
		await browser.evaluate(input(".composer textarea", "with screenshots"));
		await browser.click("button[aria-label=Send]");
		await browser.wait(
			`[...document.querySelectorAll('.bubble-files span')].map(e=>e.textContent).join()==='image.png,pasted-image.png' && !document.querySelector('.attachment')`,
		);
		// The message shows before it is sent (plugins/chat/outbox.ts), even before the conversation has loaded; the
		// uploads follow once its chat object is live.
		const uploaded = () =>
			readdirSync(join(fixture.dataDir, "uploads", pasted))
				.map((file) => file.slice(37))
				.sort();
		// Until both are final: an upload under way is a `<name>.<n>.partial` file, which counts as a file but is not yet
		// the attachment.
		const expected = ["image.png", "pasted-image.png"];
		await poll(
			() =>
				existsSync(join(fixture.dataDir, "uploads", pasted)) &&
				JSON.stringify(uploaded()) === JSON.stringify(expected),
		);
		assert.deepEqual(uploaded(), expected);
	});
});
