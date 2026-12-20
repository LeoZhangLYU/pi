import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { PluginCatalog, whenLive } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { APP, expectChord, holdIn, startFixture, TEST, until } from "./helpers.ts";

function lab(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "p2-external-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dataDir = join(root, "data");
	const source = join(root, "source");
	mkdirSync(source);
	const manifest = (version = "1.0.0", name = "example", apiVersion = "1") =>
		writeFileSync(join(source, "package.json"), JSON.stringify({ name, version, p2: { apiVersion } }));
	manifest();
	writeFileSync(
		join(source, "server.ts"),
		`import {defineFacet} from '@p2/app/v1'; export default defineFacet(()=>{});`,
	);
	const cli = (...args: string[]) => {
		const script = join(APP, "scripts/plugins.ts");
		assert.ok(existsSync(script), "P2 exposes a plugin command");
		return execFileSync(process.execPath, ["--import", join(APP, "src/source.ts"), script, ...args], {
			encoding: "utf8",
			env: { ...process.env, P2_DATA_DIR: dataDir },
			stdio: "pipe",
		});
	};
	return { dataDir, source, manifest, cli };
}

test("纯页面插件不加载子包，异常组件不阻止管理，移除后保留运行状态", { skip: !browserTests }, async (t) => {
	const { source, cli, dataDir } = lab(t);
	rmSync(join(source, "server.ts"));
	mkdirSync(join(source, "nested"));
	const marker = join(dataDir, "nested-loaded");
	writeFileSync(join(source, "nested/package.json"), JSON.stringify({ name: "nested" }));
	writeFileSync(
		join(source, "nested/server.ts"),
		`import {writeFileSync} from 'node:fs';import {defineFacet} from '@p2/app/v1';export default defineFacet(()=>writeFileSync(${JSON.stringify(marker)},'yes'));`,
	);
	writeFileSync(
		join(source, "web.tsx"),
		`import {defineFacet,contribute} from '@p2/app/v1';import {Slots} from '@p2/app/v1/web';export default defineFacet(host=>contribute(host,'example.throw',self=>self.contribute(Slots,{'owner-pages:throw':()=>{throw new Error('render')}})));`,
	);
	cli("install", source, "--trust");
	cli("enable", "example");
	const f = await startFixture({ dataDir, web: true });
	const browser = await Browser.start();
	try {
		const manager = await holdIn(f.browser(), PluginCatalog, {}, "owner");
		cli("remove", "example");
		const report = await manager.list(TEST);
		await browser.signIn(f.owner);
		await browser.open(`http://127.0.0.1:${f.server.port}/`);
		await browser.wait("document.querySelector('[aria-label=Settings]')");
		assert.deepEqual(
			[
				existsSync(marker),
				report.plugins[0]?.loaded,
				await browser.evaluate("!!document.querySelector('[aria-label=Settings]')"),
			],
			[false, "1.0.0", true],
		);
		await browser.click("[aria-label=Settings]");
		await browser.wait("document.querySelector('.settings-sheet [data-testid=plugins-open]')");
		await browser.evaluate("document.querySelector('[data-testid=plugins-open]').scrollIntoView({block:'center'})");
		await browser.click("[data-testid=plugins-open]");
		await browser.wait(`document.querySelector('[data-plugin=example]')?.textContent.includes('1.0.0')`);
	} finally {
		await browser.close();
		await f.close();
	}
});

test("服务入口异常时不发布同包其他入口", async (t) => {
	const { source, cli, dataDir } = lab(t);
	writeFileSync(
		join(source, "server.ts"),
		`import {defineFacet} from '@p2/app/v1';export default defineFacet(()=>{throw new Error('test')});`,
	);
	writeFileSync(
		join(source, "worker.ts"),
		`import {defineFacet} from '@p2/app/v1';export default defineFacet(()=>{});`,
	);
	cli("install", source, "--trust");
	cli("enable", "example");
	const f = await startFixture({ dataDir });
	try {
		const manager = await holdIn(f.browser(), PluginCatalog, {}, "owner");
		const report = await manager.list(TEST);
		assert.equal(report.plugins[0]?.failed, true);
		assert.ok(!f.server.plugins.includes("example"));
		assert.equal(report.plugins[0]?.loaded, undefined);
	} finally {
		await f.close();
	}
});

test("多个页面组合超限时只跳过冲突插件", async (t) => {
	const { source, cli, dataDir, manifest } = lab(t);
	for (const name of ["large-a", "large-b"]) {
		manifest("1.0.0", name);
		writeFileSync(
			join(source, "web.tsx"),
			`import {defineFacet} from '@p2/app/v1';export default defineFacet(()=>{document.title='${name.repeat(700000)}'})`,
		);
		cli("install", source, "--trust");
		cli("enable", name);
	}
	const f = await startFixture({ dataDir, web: true });
	try {
		const manager = await holdIn(f.browser(), PluginCatalog, {}, "owner");
		assert.equal((await manager.list(TEST)).plugins.filter((p) => p.failed).length, 1);
		assert.equal((await f.http("/")).status, 200);
	} finally {
		await f.close();
	}
});

test("外部插件需明确授权，拒绝内置重名、错误版本、链接和构建失败，升级与回退不覆盖已安装版本", async (t) => {
	const { source, manifest, cli, dataDir } = lab(t);
	const install = () => cli("install", source, "--trust");
	assert.throws(() => cli("install", source), /--trust/);
	manifest("1.0.0", "chat");
	assert.throws(install, /built-in/);
	manifest("1.0.0", "example", "2");
	assert.throws(install, /apiVersion/);
	manifest();
	symlinkSync(join(source, "server.ts"), join(source, "link.ts"));
	assert.throws(install, /link/i);
	rmSync(join(source, "link.ts"));
	install();
	assert.throws(install, /already/);
	const first = await startFixture({ dataDir });
	try {
		assert.ok(!first.server.plugins.includes("example"));
		const worker = first.as({ kind: "worker", session: "test", generation: 1 });
		await expectChord(whenLive(worker.hold(PluginCatalog, {}, TEST)), "forbidden");
		const catalog = await holdIn(first.browser(), PluginCatalog, {}, "owner");
		const { revision } = await catalog.list(TEST);
		const request = { revision, name: "example", version: "1.0.0", enabled: false };
		await catalog.select(request, TEST);
		await expectChord(catalog.select({ ...request, enabled: true }, TEST), "invalid");
	} finally {
		await first.close();
	}
	cli("enable", "example");
	manifest("2.0.0");
	writeFileSync(join(source, "web.tsx"), "invalid #");
	assert.throws(install, /build/i);
	writeFileSync(
		join(source, "web.tsx"),
		`import { missingExport } from '@p2/app/v1/web'; export default missingExport;`,
	);
	assert.throws(install, /build/i);
	assert.doesNotMatch(cli("list"), /2\.0\.0/);
	rmSync(join(source, "web.tsx"));
	install();
	cli("use", "example", "2.0.0");
	cli("use", "example", "1.0.0");
	const second = await startFixture({ dataDir });
	try {
		assert.ok(second.server.plugins.includes("example"));
		cli("disable", "example");
		assert.ok(second.server.plugins.includes("example"));
	} finally {
		await second.close();
	}
	const third = await startFixture({ dataDir });
	try {
		assert.ok(!third.server.plugins.includes("example"));
	} finally {
		await third.close();
	}
	cli("remove", "example");
	assert.doesNotMatch(cli("list"), /example/);
});

test(
	"独立插件可在真实会话执行工具，在设置页显示服务端数据并预约禁用",
	{ skip: !browserTests, timeout: 90000 },
	async (t) => {
		const { cli, dataDir } = lab(t);
		cli("install", join(APP, "examples/word-count"), "--trust");
		cli("enable", "word-count");
		const f = await startFixture({ dataDir, web: true });
		let browser: Browser | undefined;
		try {
			const owner = f.browser();
			const sessions = await holdIn(owner, Sessions, {}, "owner");
			const { id: session, main } = await sessions.create({ cwd: f.workspace, title: "External" }, TEST);
			const chat = await holdIn(owner, Chat, { session, conversation: main }, "participant");
			await chat.send(
				{ text: 'codemode return await tools.word_count({text:"one two three"})', requestId: "external" },
				TEST,
			);
			await until(chat.view, (v) => JSON.stringify(v?.entries ?? []).includes("Words: 3"));
			browser = await Browser.start();
			await browser.signIn(f.owner);
			for (const width of [390, 1440]) {
				await browser.metrics(width, 844);
				await browser.open(`http://127.0.0.1:${f.server.port}/s/${session}`);
				await browser.click('[aria-label="Settings"]');
				await browser.click('[data-testid="word-count-open"]');
				await browser.wait(
					`document.querySelector('[data-testid=word-count-page]')?.textContent.includes('Server ready')`,
				);
				await browser.evaluate("history.back()");
				await browser.click('[data-testid="plugins-open"]');
				await browser.wait(`document.querySelector('[data-plugin="word-count"]')?.textContent.includes('1.0.0')`);
				if (width === 1440) {
					await browser.click('[data-plugin="word-count"] [data-action=disable]');
					await browser.wait(`document.querySelector('[data-plugin="word-count"] [data-action=enable]')`);
				}
				await browser.evaluate("history.back()");
				await browser.wait(
					"!document.querySelector('[data-testid=plugins-panel]') && document.querySelector('.settings-sheet')",
				);
				await browser.evaluate("history.back()");
				await browser.wait("!document.querySelector('.settings-sheet')");
			}
		} finally {
			await browser?.close();
			await f.close();
		}
		const after = await startFixture({ dataDir });
		try {
			assert.ok(!after.server.plugins.includes("word-count"));
		} finally {
			await after.close();
		}
	},
);
