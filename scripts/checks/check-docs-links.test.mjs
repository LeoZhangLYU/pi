import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./check-docs-links.mjs", import.meta.url));

async function check(t, files) {
	const root = await mkdtemp(join(tmpdir(), "pi-docs-links-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: root });
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), content);
	}
	spawnSync("git", ["add", "-A"], { cwd: root });
	return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("reports a broken relative link and exits 1", async (t) => {
	const result = await check(t, {
		"a.md": "See [missing](b.md).\n",
		"c.md": "exists\n",
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /a\.md: b\.md/);
});

test("passes when every relative link resolves, ignoring http and anchors", async (t) => {
	const result = await check(t, {
		"a.md": "[ok](b.md) [web](https://example.com) [anchor](#section)\n",
		"b.md": "target\n",
	});
	assert.equal(result.status, 0);
});

test("ignores links inside fenced code blocks", async (t) => {
	const result = await check(t, {
		"a.md": "```md\n[example](does-not-exist.md)\n```\n",
	});
	assert.equal(result.status, 0);
});

test("ignores placeholder targets", async (t) => {
	const result = await check(t, {
		"a.md": "[#PR](link) [x](url) [y](<name>)\n",
	});
	assert.equal(result.status, 0);
});

test("checks only the Unreleased section of CHANGELOG.md", async (t) => {
	const result = await check(t, {
		"packages/x/CHANGELOG.md": "## [Unreleased]\n\n## [1.0.0]\n\nSee [old](gone.md).\n",
	});
	assert.equal(result.status, 0);
	const failing = await check(t, {
		"packages/x/CHANGELOG.md": "## [Unreleased]\n\nSee [old](gone.md).\n",
	});
	assert.equal(failing.status, 1);
});
