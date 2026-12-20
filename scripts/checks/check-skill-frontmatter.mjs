#!/usr/bin/env node
/**
 * Checks that skill files load in pi's skill loader.
 *
 * Scans `.pi/skills` and `.agents/skills` under the repo root. A skill is a `SKILL.md` inside a
 * directory or, in pi's own skills directory, a flat `.md` file. pi drops a skill whose
 * frontmatter does not parse without a diagnostic for flat files, so an unquoted `: ` in a
 * description silently disables the skill; this check turns that into a build failure.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

const skillRoots = [".pi/skills", ".agents/skills"];
const frontmatterPattern = /^---\r?\n([\s\S]*?)\r?\n---/;

function collectSkillFiles(root) {
	const files = [];
	const visit = (directory) => {
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		if (entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
			files.push(join(directory, "SKILL.md"));
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				visit(path);
			} else if (directory === root && entry.isFile() && entry.name.endsWith(".md")) {
				files.push(path);
			}
		}
	};
	visit(root);
	return files.sort();
}

export function collectSkillProblems(root) {
	const problems = [];
	for (const skillRoot of skillRoots) {
		for (const file of collectSkillFiles(resolve(root, skillRoot))) {
			const display = relative(root, file);
			const content = readFileSync(file, "utf8");
			const match = content.match(frontmatterPattern);
			if (!match) {
				problems.push({ file: display, message: "missing YAML frontmatter" });
				continue;
			}
			let frontmatter;
			try {
				frontmatter = parseYaml(match[1]);
			} catch (error) {
				const message = error instanceof Error ? error.message.split("\n")[0] : "unparseable frontmatter";
				problems.push({ file: display, message: `frontmatter does not parse: ${message}` });
				continue;
			}
			if (frontmatter === null || typeof frontmatter !== "object") {
				problems.push({ file: display, message: "frontmatter is not a mapping" });
				continue;
			}
			if (typeof frontmatter.name !== "string" || frontmatter.name.trim() === "") {
				problems.push({ file: display, message: "missing name" });
			}
			if (typeof frontmatter.description !== "string" || frontmatter.description.trim() === "") {
				problems.push({ file: display, message: "missing description (pi drops the skill)" });
			}
		}
	}
	return problems;
}

const root = resolve(process.argv[2] ?? process.cwd());
const problems = collectSkillProblems(root);
for (const { file, message } of problems) console.log(`${file}: ${message}`);
console.log(`${problems.length} skill problems (checked ${skillRoots.join(", ")})`);
process.exit(problems.length === 0 ? 0 : 1);
