#!/usr/bin/env node
/**
 * Checks that relative links in tracked markdown files resolve.
 *
 * Scans every file from `git ls-files '*.md'`, ignoring fenced code blocks, external URLs,
 * anchors, and placeholders such as `link` or `<name>`. A CHANGELOG only exposes its
 * `## [Unreleased]` section, because released sections describe history and may point at
 * files that no longer exist.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const linkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const ignoredTargetPattern = /^(?:https?:|mailto:|#)/;
const placeholderTargetPattern = /(?:^url$|^link$|<|\.\.\.)/;
const unreleasedHeading = "## [Unreleased]";
const nextSectionHeading = "\n## [";

/** Replaces every non-newline character with a space so line positions stay intact. */
function blank(text) {
	return text.replace(/[^\n]/g, " ");
}

function stripFencedCodeBlocks(content) {
	let inFence = false;
	return content
		.split("\n")
		.map((line) => {
			if (/^\s*```/.test(line)) {
				inFence = !inFence;
				return blank(line);
			}
			return inFence ? blank(line) : line;
		})
		.join("\n");
}

function unreleasedSection(content) {
	const start = content.indexOf(unreleasedHeading);
	if (start === -1) return "";
	const end = content.indexOf(nextSectionHeading, start + unreleasedHeading.length);
	return end === -1 ? content.slice(start) : content.slice(start, end);
}

export function listMarkdownFiles(root) {
	return execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
		.split("\n")
		.filter(Boolean)
		.sort();
}

export function collectBrokenLinks(root) {
	const brokenLinks = [];
	for (const file of listMarkdownFiles(root)) {
		let content = stripFencedCodeBlocks(readFileSync(join(root, file), "utf8"));
		if (file.includes("CHANGELOG.md")) content = unreleasedSection(content);

		for (const match of content.matchAll(linkPattern)) {
			const target = match[1];
			if (ignoredTargetPattern.test(target)) continue;
			if (placeholderTargetPattern.test(target)) continue;

			const path = target.replace(/[#?].*$/, "");
			if (path === "") continue;
			if (existsSync(resolve(root, dirname(file), path))) continue;
			brokenLinks.push({ file, target });
		}
	}
	return brokenLinks;
}

const root = resolve(process.argv[2] ?? process.cwd());
const brokenLinks = collectBrokenLinks(root);
const markdownCount = listMarkdownFiles(root).length;
for (const { file, target } of brokenLinks) console.log(`${file}: ${target}`);
console.log(`${brokenLinks.length} broken links (checked ${markdownCount} markdown files)`);
process.exit(brokenLinks.length === 0 ? 0 : 1);
