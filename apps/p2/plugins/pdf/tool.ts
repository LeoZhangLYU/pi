// The `pdf` tool: reads a PDF with the machine's poppler tools (pdftotext, pdfinfo, pdftoppm), through the session's
// own execution environment, so a session on a remote host reads a file of that host.

import { defineExtension } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@p2/app/v1";
import { defineP2Tool } from "@p2/app/v1/worker";
import { MAX_PAGES, type PageRange, parsePageRange } from "./pages.ts";

/** What every message about a missing poppler says. */
const MISSING_POPPLER = "本机缺 poppler：sudo apt-get install -y poppler-utils";
/** How much extracted text the model gets at most, in characters. */
const MAX_TEXT = 40_000;
/** How many bytes one page image may take; a larger PNG is skipped. */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** How many bytes the file header check reads. */
const HEADER_BYTES = 1024;
const DEFAULT_DPI = 120;
const MIN_DPI = 60;
const MAX_DPI = 300;
const TEXT_TIMEOUT_MS = 120_000;
const RENDER_TIMEOUT_MS = 180_000;
const INFO_TIMEOUT_MS = 60_000;

const PDF_DESCRIPTION = [
	"Read a PDF on this machine with poppler. path is relative to your cwd, or absolute.",
	'mode: "text" (default) extracts the text with the layout preserved; "info" returns the file metadata; "images" renders pages as PNG images, for scans and figures.',
	'pages selects a 1-based range: "3" is page 3, "2-4" pages 2 to 4, "5-" page 5 to the end. Default: the whole document, or the first pages for images.',
	`images renders at most ${MAX_PAGES} pages at dpi (${MIN_DPI} to ${MAX_DPI}, default ${DEFAULT_DPI}) and returns them as images.`,
	'An empty text extraction usually means a scan: read it with mode: "images".',
	`Without poppler the tool fails and asks for it: ${MISSING_POPPLER}.`,
].join(" ");

/** A tool result: one text for the model, an error or not. */
const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const fail = (value: string) => ({ output: [{ type: "text" as const, text: value }], isError: true });

/** A program that did not start at all, or one the shell could not find. */
const isMissing = (code: string): boolean => code === "spawn_error" || code === "shell_unavailable";

/**
 * Runs `program` with `args` in the session's environment, collecting both streams: the two streams arrive as chunks,
 * so the caller reads them apart rather than from one buffer.
 */
async function run(
	env: ExecutionEnv,
	program: string,
	args: readonly string[],
	timeout: number,
	context: Context,
): Promise<{ readonly stdout: string; readonly stderr: string } | { readonly failure: string }> {
	let stdout = "";
	let stderr = "";
	const result = await env.exec(
		[program, ...args],
		{
			timeout,
			onOutput: (chunk, _chunkContext, info) => {
				if (info.stream === "stderr") stderr += chunk;
				else stdout += chunk;
			},
		},
		context,
	);
	if (!result.ok) {
		if (isMissing(result.error.code)) return { failure: MISSING_POPPLER };
		return { failure: `${program} 无法运行：${result.error.message}` };
	}
	if (result.value.exitCode === 127) return { failure: MISSING_POPPLER };
	if (result.value.exitCode !== 0) {
		const detail = stderr.trim() || stdout.trim() || `退出码 ${result.value.exitCode}`;
		// A shell that reports a program it cannot find exits nonzero with a message rather than 127.
		if (/command not found|No such file or directory|ENOENT/.test(detail) && stdout.trim() === "")
			return { failure: MISSING_POPPLER };
		return { failure: `${program} 失败：${detail}` };
	}
	return { stdout, stderr };
}

/** The pages a call asks for: its validated range, or the message that says why `pages` is not one. */
function rangeOf(pages: string | undefined): { readonly range: PageRange } | { readonly error: string } {
	if (pages === undefined) return { range: { first: 1, last: undefined } };
	const range = parsePageRange(pages);
	if (range === undefined)
		return { error: `页范围无效：${JSON.stringify(pages)}。可用写法："3"、"2-4"、"5-"（页码从 1 开始）` };
	return { range };
}

/** `-f` and `-l` for a range: poppler reads only those pages. */
function pageFlags(range: PageRange): string[] {
	return ["-f", String(range.first), ...(range.last === undefined ? [] : ["-l", String(range.last)])];
}

/** The resolution a call asks for, kept within what pdftoppm renders usefully. */
function dpiOf(dpi: number | undefined): number {
	if (dpi === undefined || !Number.isFinite(dpi)) return DEFAULT_DPI;
	return Math.min(MAX_DPI, Math.max(MIN_DPI, Math.round(dpi)));
}

/** The text the model gets: capped, or a hint that this PDF has no text layer to read. */
function capped(extracted: string): string {
	const trimmed = extracted.trim();
	if (trimmed === "") return '未提取到文本：这份 PDF 可能是扫描件，或只含图像。用 mode: "images" 查看页面图像。';
	if (trimmed.length <= MAX_TEXT) return trimmed;
	return `${trimmed.slice(0, MAX_TEXT)}\n\n（已截断：共 ${trimmed.length} 字符，只返回前 ${MAX_TEXT} 字符。用 pages 分段读取。）`;
}

/**
 * Reads a PDF: its text, its metadata or its pages as images. Every failure is an error result with a readable message,
 * never a thrown error.
 */
export const pdfTool = defineP2Tool({
	name: "pdf",
	description: PDF_DESCRIPTION,
	parameters: obj(
		{
			path: str({ minLength: 1, description: "A PDF on this machine, relative to your cwd or absolute." }),
			mode: opt(str({ description: 'What to return: "text" (default), "info" or "images".' })),
			pages: opt(str({ description: 'A 1-based page range: "3", "2-4", "5-" (page 5 to the end).' })),
			dpi: opt(num({ description: `For images: ${MIN_DPI} to ${MAX_DPI} dpi (default ${DEFAULT_DPI}).` })),
		},
		{ open: true },
	),
	replay: "safe",
	execute: async (args, api, context) => {
		const env = api.env;
		if (env === undefined) return fail("没有可用的执行环境：这个会话没有可访问的文件系统。");
		const mode = args.mode ?? "text";
		if (mode !== "text" && mode !== "info" && mode !== "images")
			return fail(`mode 无效：${JSON.stringify(mode)}。可用值："text"、"info"、"images"`);
		const requested = rangeOf(args.pages);
		if ("error" in requested) return fail(requested.error);
		const range = requested.range;

		// Through the environment's own file access, so a session on a remote host reads a file of that host, and a
		// missing file or a directory fails the same way in every mode.
		const resolved = await env.absolutePath(args.path, context);
		if (!resolved.ok)
			return fail(
				resolved.error.code === "not_found"
					? `找不到文件：${args.path}`
					: `无法访问文件 ${args.path}：${resolved.error.message}`,
			);
		const path = resolved.value;
		const opened = await env.openBinaryReader(path, undefined, context);
		if (!opened.ok)
			return fail(
				opened.error.code === "not_found"
					? `找不到文件：${args.path}`
					: opened.error.code === "is_directory" || opened.error.code === "invalid"
						? `不是普通文件：${args.path}`
						: `无法读取文件 ${args.path}：${opened.error.message}`,
			);
		let header: Uint8Array;
		try {
			const read = await opened.value.read(0, HEADER_BYTES, context);
			if (!read.ok) return fail(`无法读取文件 ${args.path}：${read.error.message}`);
			header = read.value;
		} finally {
			await opened.value.close(context);
		}
		if (!new TextDecoder("latin1").decode(header.subarray(0, 5)).startsWith("%PDF"))
			return fail(`不是 PDF 文件（文件头不是 %PDF）：${args.path}`);

		if (mode === "info") {
			const result = await run(env, "pdfinfo", [path], INFO_TIMEOUT_MS, context);
			if ("failure" in result) return fail(result.failure);
			const info = result.stdout.trim();
			return text(info === "" ? "PDF 元数据为空。" : info);
		}

		if (mode === "images") return renderImages(env, path, range, dpiOf(args.dpi), context, args.path);

		const result = await run(env, "pdftotext", ["-layout", ...pageFlags(range), path, "-"], TEXT_TIMEOUT_MS, context);
		if ("failure" in result) return fail(result.failure);
		return text(capped(result.stdout));
	},
});

/** Renders pages as PNG images, in a temporary directory this call removes again. */
async function renderImages(
	env: ExecutionEnv,
	path: string,
	range: PageRange,
	dpi: number,
	context: Context,
	display: string,
) {
	// The model gets a few pages at most: a whole scan would flood the conversation.
	const last = Math.min(range.last ?? range.first + MAX_PAGES - 1, range.first + MAX_PAGES - 1);
	const asked = range.last ?? Number.POSITIVE_INFINITY;
	const created = await env.createTempDir("p2-pdf-", context);
	if (!created.ok) return fail(`无法建立临时目录：${created.error.message}`);
	const directory = created.value;
	try {
		const result = await run(
			env,
			"pdftoppm",
			["-png", "-r", String(dpi), "-f", String(range.first), "-l", String(last), path, `${directory}/page`],
			RENDER_TIMEOUT_MS,
			context,
		);
		if ("failure" in result) return fail(result.failure);
		const listed = await env.listDir(directory, context);
		if (!listed.ok) return fail(`无法列出渲染结果：${listed.error.message}`);
		const pages = listed.value
			.filter((entry) => entry.kind === "file" && entry.name.endsWith(".png"))
			.sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }));
		if (pages.length === 0)
			return fail(`没有渲染出页面图像：${display} 可能没有第 ${range.first} 页，或被加密保护。`);

		const images: { type: "image"; data: string; mimeType: string }[] = [];
		const notes: string[] = [];
		const shown: number[] = [];
		for (const page of pages) {
			const bytes = await env.readBinaryFile(page.path, context);
			if (!bytes.ok) {
				notes.push(`${page.name}：${bytes.error.message}`);
				continue;
			}
			if (bytes.value.length > MAX_IMAGE_BYTES) {
				notes.push(`${page.name} 超过 2 MiB，已跳过；用更低的 dpi 重试。`);
				continue;
			}
			images.push({ type: "image", data: Buffer.from(bytes.value).toString("base64"), mimeType: "image/png" });
			const number = /-(\d+)\.png$/.exec(page.name)?.[1];
			if (number !== undefined) shown.push(Number(number));
		}
		if (images.length === 0) return fail(notes.length === 0 ? "没有可返回的页面图像。" : notes.join("；"));
		// The header names the pages actually returned: a skipped page shifts the range, and says so in the notes.
		const first = shown.length === images.length ? shown[0] : range.first;
		const lastPage = shown.length === images.length ? shown[images.length - 1] : range.first + images.length - 1;
		const which = lastPage === first ? `第 ${first} 页` : `第 ${first}–${lastPage} 页`;
		const header = [`${display}：${which}，${dpi} dpi，共 ${images.length} 张图像。`];
		// Only when the cap cut the request short: a 4-page cap on a 2-page file hid nothing.
		if (asked > last && images.length >= MAX_PAGES)
			header.push(`只渲染了前 ${MAX_PAGES} 页：一次最多 ${MAX_PAGES} 页，用 pages 读其余部分。`);
		header.push(...notes);
		return { output: [{ type: "text" as const, text: header.join("\n") }, ...images] };
	} finally {
		await env.remove(directory, { recursive: true, force: true }, context);
	}
}

/** The `pdf` tool's extension. */
export const pdfExtension = defineExtension({ name: "p2-pdf", tools: [pdfTool] });
