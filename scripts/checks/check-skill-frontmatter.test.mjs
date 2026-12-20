import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./check-skill-frontmatter.mjs", import.meta.url));
const valid = '---\nname: example\ndescription: "Do a thing: carefully."\n---\n\n# Example\n';

async function check(t, files) {
	const root = await mkdtemp(join(tmpdir(), "pi-skill-frontmatter-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), content);
	}
	return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("passes for valid flat and directory skills", async (t) => {
	const result = await check(t, {
		".pi/skills/example.md": valid,
		".agents/skills/other/SKILL.md": valid.replace("example", "other"),
	});
	assert.equal(result.status, 0);
	assert.match(result.stdout, /0 skill problems/);
});

test("ignores attachments and ordinary nested markdown but validates nested skill roots", async (t) => {
	const result = await check(t, {
		".pi/skills/example/SKILL.md": valid,
		".pi/skills/example/references/examples.md": "# Examples",
		".pi/skills/example/fixtures/SKILL.md": "# Not a separate skill",
		".agents/skills/group/notes.md": "# Notes",
		".agents/skills/group/other/SKILL.md": "# Missing metadata",
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /other[/\\]SKILL\.md: missing YAML frontmatter/);
	assert.match(result.stdout, /^1 skill problems/m);
});

test("reports an unquoted colon in a plain scalar description", async (t) => {
	const result = await check(t, {
		".pi/skills/broken.md": "---\nname: broken\ndescription: Build p2 (apps/p2): its UI.\n---\n",
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /broken\.md: frontmatter does not parse/);
});

test("reports a missing description, which pi silently drops", async (t) => {
	const result = await check(t, {
		".pi/skills/nodesc.md": "---\nname: nodesc\n---\n",
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /nodesc\.md: missing description/);
});

test("reports a missing frontmatter block", async (t) => {
	const result = await check(t, {
		".pi/skills/plain.md": "# Just markdown\n",
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /plain\.md: missing YAML frontmatter/);
});

test("passes on repositories with no skill directories", async (t) => {
	const result = await check(t, { "README.md": "no skills here\n" });
	assert.equal(result.status, 0);
});
