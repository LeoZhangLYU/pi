import assert from "node:assert/strict";
import { test } from "node:test";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { SystemControl } from "../../plugins/system-team/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, startFixture, TEST, textsOf, until } from "./helpers.ts";

test(
	"保护模式的按需成员编辑、草案与接管：退出预览不写入，确认后只影响本次",
	{ skip: !browserTests || !process.env.P2_TEST_SYSTEM_IMAGE, timeout: 120000 },
	async (t) => {
		const previous = process.env.P2_SYSTEM_TEAM,
			previousImage = process.env.P2_SYSTEM_IMAGE;
		process.env.P2_SYSTEM_TEAM = "protected";
		process.env.P2_SYSTEM_IMAGE = process.env.P2_TEST_SYSTEM_IMAGE!;
		t.after(() => {
			if (previous === undefined) delete process.env.P2_SYSTEM_TEAM;
			else process.env.P2_SYSTEM_TEAM = previous;
			if (previousImage === undefined) delete process.env.P2_SYSTEM_IMAGE;
			else process.env.P2_SYSTEM_IMAGE = previousImage;
		});
		const f = await startFixture({ web: true });
		const browser = await Browser.start();
		t.after(async () => {
			await browser.close();
			await f.close();
		});
		const owner = f.browser();
		const control = await holdIn(owner, SystemControl, {}, "owner");
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create({ cwd: "~" }, TEST);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const send = async (text: string) => {
			await chat.send({ text, requestId: crypto.randomUUID() }, TEST);
			return until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
		};
		const view = await send('request_capability {"action":"assess","objective":"Test OCR"}');
		const id = JSON.stringify(
			view?.entries.flatMap((e) => e.model?.filter((m) => m.role === "toolResult") ?? []),
		).match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		await send(`suggest_team_change {"target":"${id}","action":"takeover"}`);
		await send("批准");
		await browser.signIn(f.owner);
		const button = (name: string) => `[data-testid=system-${name}]`;
		const shown = (name: string) => `document.querySelector('${button(name)}')`;
		const click = async (name: string) => {
			await browser.wait(shown(name));
			await browser.evaluate(`${shown(name)}.scrollIntoView({block:'center'})`);
			await browser.click(button(name));
		};
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
			await browser.wait(shown("draft"));
			assert.ok(!(await browser.evaluate(`Boolean(${shown("confirm")})`)));
			await click("draft");
			await browser.wait(`${shown("preview")}?.textContent.includes('Take over')`);
			assert.equal((await control.inspect({ target: id }, TEST)).task?.control, "auto");
			await click("dismiss");
			await click("takeover");
			await browser.wait(shown("confirm"));
			assert.ok(await browser.evaluate(`${shown("preview")}.scrollWidth<=${shown("preview")}.clientWidth`));
			if (width === 390) {
				await browser.evaluate("history.back()");
				await browser.wait(`!${shown("confirm")}`);
				assert.equal((await control.inspect({ target: id }, TEST)).revision, 1);
			} else {
				await click("confirm");
				await browser.wait(shown("return"));
				assert.equal((await control.inspect({ target: id }, TEST)).task?.control, "manual");
				await click("note");
				await browser.call("Input.insertText", { text: "Local fixtures only" });
				await click("handoff");
				await click("confirm");
				await browser.wait(`!${shown("preview")} && ${shown("note")}?.value === 'Local fixtures only'`);
				assert.equal((await control.inspect({ target: id }, TEST)).task?.note, "Local fixtures only");
				await click("return");
				await click("confirm");
				await browser.wait(shown("takeover"));
				assert.equal((await control.inspect({ target: id }, TEST)).task?.control, "auto");
			}
		}
		await browser.evaluate("history.back()");
		await browser.wait(`!${shown("takeover")}`);
		await browser.click("[aria-label=Settings]");
		await browser.click("[data-testid=plugins-open]");
		await click("defaults");
		await click("add");
		await click("name");
		await browser.call("Input.insertText", { text: "Developer B" });
		await click("save");
		await click("confirm");
		await browser.wait(`${shown("members")}?.textContent.includes('Developer B')`);
		const team = (await control.inspect({ target: "defaults" }, TEST)).team;
		assert.equal(team.members.length, 5);
		const backup = team.members.find((m) => m.name === "Developer B")!;
		await click(`edit-${backup.id}`);
		await click("name");
		await browser.evaluate(`${shown("name")}.select()`);
		await browser.call("Input.insertText", { text: "Local developer" });
		await click("save");
		await click("confirm");
		await browser.wait(`${shown("members")}?.textContent.includes('Local developer')`);
		assert.equal(
			(await control.inspect({ target: id }, TEST)).task?.slots.find((m) => m.role === "developer")?.id,
			"developer",
		);
		for (const condition of [
			`!${shown("members")} && document.querySelector('[data-testid=plugins-panel]')`,
			`!document.querySelector('[data-testid=plugins-panel]') && document.querySelector('.settings-sheet')`,
			`!document.querySelector('.settings-sheet')`,
		]) {
			await browser.evaluate("history.back()");
			await browser.wait(condition);
		}
		await browser.evaluate(
			`document.querySelector('[data-testid=capability-result]').scrollIntoView({block:'center'})`,
		);
		await browser.click("[data-testid=capability-result]");
		await browser.wait(shown("reassign-developer"));
		await browser.evaluate(
			`{const s=${shown("reassign-developer")};s.value='${backup.id}';s.dispatchEvent(new Event('change',{bubbles:true}));}`,
		);
		await browser.wait(`${shown("preview")}?.textContent.includes('Local developer')`);
		await click("confirm");
		await browser.wait(shown("return"));
		assert.equal(
			(await control.inspect({ target: id }, TEST)).task?.slots.find((m) => m.role === "developer")?.id,
			backup.id,
		);
		assert.equal((await control.inspect({ target: "defaults" }, TEST)).team.assignments.developer, "developer");
		await click("takeover");
		await browser.wait(shown("confirm"));
		const copy = await sessions.clone({ id: session }, TEST);
		await browser.evaluate(
			`history.pushState(null,'','/s/${copy.id}');window.dispatchEvent(new PopStateEvent('popstate'))`,
		);
		await browser.wait(`!${shown("confirm")} && ${shown("draft")}`);
		await click("draft");
		await browser.wait(`document.querySelector('.capability-sheet [role=alert]') && !${shown("confirm")}`);
		assert.equal((await control.inspect({ target: id }, TEST)).task?.control, "auto");
		await send(
			'suggest_team_change {"target":"defaults","action":"edit","member":"Reviewer","name":"Independent review"}',
		);
		await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
		await browser.wait(`document.querySelectorAll('${button("draft")}').length===2`);
		await browser.evaluate(`Array.from(document.querySelectorAll('${button("draft")}')).at(-1).click()`);
		await browser.wait(
			`${shown("preview")}?.textContent.includes('Independent review') || document.querySelector('.system-controls [role=alert]')`,
		);
		assert.ok(await browser.evaluate(`${shown("preview")}?.textContent.includes('Independent review')`));
		await click("dismiss");
		await browser.evaluate("history.back()");
		await browser.wait(`!${shown("members")}`);
		await send(
			'suggest_team_change {"target":"defaults","action":"add","role":"developer","name":"Read-only dev","tools":["read"],"skills":["local"],"prompt":"Read fixtures only"}',
		);
		await browser.wait(`document.querySelectorAll('${button("draft")}').length===3`);
		await browser.evaluate(`Array.from(document.querySelectorAll('${button("draft")}')).at(-1).click()`);
		await browser.wait(shown("preview"));
		assert.doesNotMatch(await browser.evaluate<string>(`${shown("preview")}.textContent`), /bash/);
		await click("confirm");
		await browser.wait(`!${shown("preview")} && ${shown("members")}?.textContent.includes('Read-only dev')`);
		const beforeRestore = await control.inspect({ target: "defaults" }, TEST);
		const added = beforeRestore.team.members.at(-1)!;
		await browser.evaluate(
			`sessionStorage.setItem('p2.system-team.last-operation:defaults','${beforeRestore.history[0].operationId}')`,
		);
		await browser.click(".system-controls .system-row button");
		await browser.wait(
			`document.querySelector('.system-controls output')?.textContent.includes('Previous change confirmed')`,
		);
		assert.equal((await control.inspect({ target: "defaults" }, TEST)).revision, beforeRestore.revision);
		assert.deepEqual(added.tools, ["read"]);
		assert.deepEqual(added.skills, ["local"]);
		assert.equal(added.prompt, "Read fixtures only");
		await browser.evaluate("history.back()");
		await browser.wait(`!${shown("members")}`);
		await browser.evaluate(
			`sessionStorage.setItem('p2.system-team.last-operation:defaults',crypto.randomUUID());document.querySelectorAll('${button("draft")}')[1].click()`,
		);
		await browser.wait(
			`document.querySelector('.system-controls output')?.textContent.includes('No receipt yet') && ${shown("members")}`,
		);
		assert.ok(await browser.evaluate(`${shown("preview")}?.textContent.includes('Independent review')`));
		assert.equal(
			(await control.inspect({ target: "defaults" }, TEST)).team.members.find((m) => m.id === "reviewer")?.name,
			"Reviewer",
		);
	},
);

test(
	"能力申请在原对话查看，在插件管理按号找回，不新增团队或批准入口",
	{ skip: !browserTests, timeout: 90000 },
	async (t) => {
		const previous = process.env.P2_SYSTEM_TEAM;
		process.env.P2_SYSTEM_TEAM = "observe";
		t.after(() => {
			if (previous === undefined) delete process.env.P2_SYSTEM_TEAM;
			else process.env.P2_SYSTEM_TEAM = previous;
		});
		const browser = await Browser.start();
		t.after(() => browser.close());
		const f = await startFixture({ web: true });
		let closed = false;
		t.after(async () => {
			if (!closed) await f.close();
		});
		const owner = f.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const { id: session, main } = await sessions.create({ cwd: f.workspace, title: "Request" }, TEST);
		const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
		const text =
			'request_capability {"action":"assess","objective":"Audio transcription","constraints":["Local only"],"tool":"transcribe_demo"}';
		await chat.send({ text, requestId: "request" }, TEST);
		const view = await until(chat.view, (v) => textsOf(v).includes(`Echo: ${text}`));
		const id = JSON.stringify(
			view?.entries.flatMap((entry) => entry.model?.filter((m) => m.role === "toolResult") ?? []),
		).match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(id);
		await browser.signIn(f.owner);
		const panel = `document.querySelector('[data-testid=capability-details]')`;
		for (const width of [390, 1440]) {
			await browser.metrics(width, 844);
			await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
			await browser.wait(`document.querySelector('.transcript')?.textContent.includes('Audio transcription')`);
			assert.equal(await browser.evaluate(`document.querySelectorAll('[data-testid=capability-result]').length`), 1);
			await browser.wait(`document.querySelector('[aria-label="Team Members (1)"]')`);
			await browser.click("[data-testid=capability-result]");
			await browser.wait(`${panel}?.textContent.includes('Local only')`);
			const info = await browser.evaluate<string>(`${panel}.textContent`);
			assert.ok(info.includes(id) && info.includes("transcribe_demo") && info.includes("Audio transcription"));
			assert.doesNotMatch(info, /Approve|Developer|Reviewer|Operator/);
			assert.ok(await browser.evaluate(`${panel}.scrollWidth<=${panel}.clientWidth`));
			await browser.evaluate("history.back()");
			await browser.wait(`!${panel}`);
			await browser.click("[aria-label=Settings]");
			await browser.click("[data-testid=plugins-open]");
			await browser.click("[data-testid=capability-id]");
			await browser.call("Input.insertText", { text: "bad-id" });
			await browser.click("[data-testid=capability-lookup]");
			await browser.wait(`document.querySelector('.capability-search [role=alert]') && !${panel}`);
			await browser.evaluate(`document.querySelector('[data-testid=capability-id]').select()`);
			await browser.call("Input.insertText", { text: "00000000-0000-0000-0000-000000000000" });
			await browser.click("[data-testid=capability-lookup]");
			await browser.wait(`document.querySelector('.capability-sheet [role=alert]') && !${panel}`);
			await browser.evaluate("history.back()");
			await browser.wait(`!document.querySelector('.capability-sheet')`);
			await browser.evaluate(`document.querySelector('[data-testid=capability-id]').select()`);
			await browser.call("Input.insertText", { text: id });
			await browser.click("[data-testid=capability-lookup]");
			await browser.wait(`${panel}?.textContent.includes('Local only')`);
			await browser.evaluate("history.back()");
			await browser.wait(`!${panel} && document.querySelector('[data-testid=plugins-panel]')`);
			await browser.evaluate("history.back()");
			await browser.wait(
				`!document.querySelector('[data-testid=plugins-panel]') && document.querySelector('.settings-sheet')`,
			);
			await browser.evaluate("history.back()");
			await browser.wait(`!document.querySelector('.settings-sheet')`);
		}
		const copy = await sessions.clone({ id: session }, TEST);
		const cloned = await holdIn(owner, Chat, { session: copy.id, conversation: copy.main }, "participant");
		await cloned.send({ text: "copy only", requestId: "copy" }, TEST);
		await until(cloned.view, (v) => textsOf(v).includes("Echo: copy only"));
		await browser.click("[data-testid=capability-result]");
		await browser.wait(`${panel}?.textContent.includes('Local only')`);
		await browser.evaluate(
			`history.pushState(null, '', '/s/${copy.id}'); window.dispatchEvent(new PopStateEvent('popstate'))`,
		);
		await browser.wait(`document.querySelector('.transcript')?.textContent.includes('Echo: copy only') && !${panel}`);
		await browser.click("[data-testid=capability-result]");
		await browser.wait(`document.querySelector('.capability-sheet [role=alert]') && !${panel}`);
		await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
		await browser.wait(
			`document.querySelector('[data-testid=capability-result]') && !document.querySelector('.offline')`,
		);
		await browser.click("[data-testid=capability-result]");
		await browser.wait(`${panel}?.textContent.includes('Local only')`);
		await f.close();
		closed = true;
		await browser.wait(`document.querySelector('.offline')`);
		assert.ok(
			await browser.evaluate(`!${panel} && Boolean(document.querySelector('.capability-sheet [role=alert]'))`),
		);
	},
);
