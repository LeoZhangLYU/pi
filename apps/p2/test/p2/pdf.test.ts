// The `pdf` plugin: page ranges (pages.ts) and the tool itself against a real poppler on this machine (tool.ts).
//
// Every test runs the tool exactly as the worker registry does: pdfTool.execute(args, api, context). The end-to-end
// tests use a NodeExecutionEnv in a temporary directory and PDFs whose bytes are written into this file (two pages with
// text, six pages, one blank page), so nothing outside this machine's poppler is needed.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { compile } from "@earendil-works/pi-schema";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { type PageRange, parsePageRange } from "../../plugins/pdf/pages.ts";
import { pdfExtension, pdfTool } from "../../plugins/pdf/tool.ts";

/** Whether this machine has poppler's three tools on PATH: the end-to-end tests run them for real. */
const hasPoppler = ["pdftotext", "pdfinfo", "pdftoppm"].every((tool) =>
	(process.env.PATH ?? "").split(delimiter).some((directory) => existsSync(join(directory || ".", tool))),
);

/** For the tests that run poppler itself: a machine without it skips them by name, as it would any missing tool. */
const needsPoppler = { skip: hasPoppler ? false : "no poppler on PATH (install poppler-utils to run these)" };

/** A two-page PDF: page 1 says "Hello PDF Page One", page 2 says "Second page abc abc". */
const PDF_BASE64 =
	"JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUg" +
	"L1BhZ2VzIC9LaWRzIFszIDAgUiA1IDAgUl0gL0NvdW50IDIgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVu" +
	"dCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNyAw" +
	"IFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0OSA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDIwIDE1MCBUZCAoSGVs" +
	"bG8gUERGIFBhZ2UgT25lKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAg" +
	"UiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNiAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNyAwIFIgPj4g" +
	"Pj4gPj4KZW5kb2JqCjYgMCBvYmoKPDwgL0xlbmd0aCA1MCA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDIwIDE1MCBUZCAoU2Vjb25kIHBh" +
	"Z2UgYWJjIGFiYykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago3IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFz" +
	"ZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAw" +
	"MDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDEyMSAwMDAwMCBuIAowMDAwMDAwMjQ3IDAwMDAwIG4gCjAwMDAwMDAzNDYgMDAwMDAgbiAK" +
	"MDAwMDAwMDQ3MiAwMDAwMCBuIAowMDAwMDAwNTcyIDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgOCAvUm9vdCAxIDAgUiA+PgpzdGFy" +
	"dHhyZWYKNjQyCiUlRU9GCg==";

const SIX_PAGES_PDF_BASE64 =
	"JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUg" +
	"L1BhZ2VzIC9LaWRzIFszIDAgUiA1IDAgUiA3IDAgUiA5IDAgUiAxMSAwIFIgMTMgMCBSXSAvQ291bnQgNiA+PgplbmRvYmoKMyAw" +
	"IG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyA0IDAgUiAv" +
	"UmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAxNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0MiA+Pgpz" +
	"dHJlYW0KQlQgL0YxIDEyIFRmIDIwIDE1MCBUZCAoUGFnZSAxIGJvZHkpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8" +
	"PCAvVHlwZSAvUGFnZSAvUGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyA2IDAgUiAvUmVzb3Vy" +
	"Y2VzIDw8IC9Gb250IDw8IC9GMSAxNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjYgMCBvYmoKPDwgL0xlbmd0aCA0MiA+PgpzdHJlYW0K" +
	"QlQgL0YxIDEyIFRmIDIwIDE1MCBUZCAoUGFnZSAyIGJvZHkpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNyAwIG9iago8PCAvVHlw" +
	"ZSAvUGFnZSAvUGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyA4IDAgUiAvUmVzb3VyY2VzIDw8" +
	"IC9Gb250IDw8IC9GMSAxNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjggMCBvYmoKPDwgL0xlbmd0aCA0MiA+PgpzdHJlYW0KQlQgL0Yx" +
	"IDEyIFRmIDIwIDE1MCBUZCAoUGFnZSAzIGJvZHkpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKOSAwIG9iago8PCAvVHlwZSAvUGFn" +
	"ZSAvUGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyAxMCAwIFIgL1Jlc291cmNlcyA8PCAvRm9u" +
	"dCA8PCAvRjEgMTUgMCBSID4+ID4+ID4+CmVuZG9iagoxMCAwIG9iago8PCAvTGVuZ3RoIDQyID4+CnN0cmVhbQpCVCAvRjEgMTIg" +
	"VGYgMjAgMTUwIFRkIChQYWdlIDQgYm9keSkgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMSAwIG9iago8PCAvVHlwZSAvUGFnZSAv" +
	"UGFyZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyAxMiAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8" +
	"PCAvRjEgMTUgMCBSID4+ID4+ID4+CmVuZG9iagoxMiAwIG9iago8PCAvTGVuZ3RoIDQyID4+CnN0cmVhbQpCVCAvRjEgMTIgVGYg" +
	"MjAgMTUwIFRkIChQYWdlIDUgYm9keSkgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFy" +
	"ZW50IDIgMCBSIC9NZWRpYUJveCBbMCAwIDMwMCAyMDBdIC9Db250ZW50cyAxNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAv" +
	"RjEgMTUgMCBSID4+ID4+ID4+CmVuZG9iagoxNCAwIG9iago8PCAvTGVuZ3RoIDQyID4+CnN0cmVhbQpCVCAvRjEgMTIgVGYgMjAg" +
	"MTUwIFRkIChQYWdlIDYgYm9keSkgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlw" +
	"ZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCAxNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAw" +
	"MDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTQ3IDAwMDAwIG4gCjAwMDAwMDAyNzQgMDAwMDAgbiAK" +
	"MDAwMDAwMDM2NiAwMDAwMCBuIAowMDAwMDAwNDkzIDAwMDAwIG4gCjAwMDAwMDA1ODUgMDAwMDAgbiAKMDAwMDAwMDcxMiAwMDAw" +
	"MCBuIAowMDAwMDAwODA0IDAwMDAwIG4gCjAwMDAwMDA5MzIgMDAwMDAgbiAKMDAwMDAwMTAyNSAwMDAwMCBuIAowMDAwMDAxMTU0" +
	"IDAwMDAwIG4gCjAwMDAwMDEyNDcgMDAwMDAgbiAKMDAwMDAwMTM3NiAwMDAwMCBuIAowMDAwMDAxNDY5IDAwMDAwIG4gCnRyYWls" +
	"ZXIKPDwgL1NpemUgMTYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjE1NDAKJSVFT0YK";

/** A one-page PDF with no text layer, like a scan: page 1 draws nothing. */
const BLANK_PDF_BASE64 =
	"JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUg" +
	"L1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAg" +
	"UiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIg" +
	"Pj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCAwID4+CnN0cmVhbQoKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8" +
	"IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAw" +
	"MDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAow" +
	"MDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAyOTAgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0" +
	"YXJ0eHJlZgozNjAKJSVFT0YK";

/**
 * A PDF of `count` pages, each holding 30 short lines: enough text that a whole-document extraction runs past the
 * tool's 40 000 character cap.
 */
function textHeavyPdf(count: number): Buffer {
	const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>"];
	const kids = Array.from({ length: count }, (_, index) => `${3 + 2 * index} 0 R`).join(" ");
	objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${count} >>`);
	const font = 3 + 2 * count;
	for (let page = 0; page < count; page += 1) {
		const lines = Array.from(
			{ length: 30 },
			(_, line) => `(page ${page + 1} line ${line} abcdefghijklmnopqrstuvwxyz) Tj T*`,
		);
		const content = `BT /F1 8 Tf 20 780 Td 12 TL\n${lines.join("\n")}\nET`;
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Contents ${4 + 2 * page} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
		);
		objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
	}
	objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	// The xref table needs the byte offset of every object, so the file is built in two passes.
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	objects.forEach((body, index) => {
		offsets.push(out.length);
		out += `${index + 1} 0 obj\n${body}\nendobj\n`;
	});
	const startxref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

/** A temporary directory, removed after `body`. */
async function withTempDir(body: (directory: string) => Promise<void>): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "p2-pdf-test-"));
	try {
		await body(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** A file `name` in `directory`, holding `content`. */
function writeFile(directory: string, name: string, content: string | Uint8Array): string {
	const path = join(directory, name);
	writeFileSync(path, content);
	return path;
}

/** The tool's API for a call in `directory`: its session environment, or none of `env` is false. */
function apiOf(directory: string, env: boolean | NodeExecutionEnv = true) {
	const environment = env === false ? undefined : env === true ? new NodeExecutionEnv({ cwd: directory }) : env;
	return { env: environment } as unknown as ToolExecutionApi;
}

/** The text of `result`: its one text item, or all text items joined. */
function textOf(result: ToolExecutionResult): string {
	const items = (result.output ?? []) as { type: string; text?: string }[];
	return items
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
}

/** The images of `result`, with their bytes. */
function imagesOf(result: ToolExecutionResult): { mimeType: string; bytes: Buffer }[] {
	const items = (result.output ?? []) as { type: string; data?: string; mimeType?: string }[];
	return items
		.filter((item) => item.type === "image")
		.map((item) => ({ mimeType: item.mimeType ?? "", bytes: Buffer.from(item.data ?? "", "base64") }));
}

// --- pages.ts: parsePageRange -------------------------------------------------------------------------------------

test("parsePageRange reads a single page as that page alone", () => {
	assert.deepEqual(parsePageRange("3"), { first: 3, last: 3 });
	assert.deepEqual(parsePageRange("1"), { first: 1, last: 1 });
	assert.deepEqual(parsePageRange("42"), { first: 42, last: 42 });
});

test('parsePageRange reads "first-last" as both ends, inclusive', () => {
	assert.deepEqual(parsePageRange("2-4"), { first: 2, last: 4 });
	assert.deepEqual(parsePageRange("1-1"), { first: 1, last: 1 });
	assert.deepEqual(parsePageRange("10-20"), { first: 10, last: 20 });
});

test('parsePageRange reads "first-" as that page to the end', () => {
	const fromFive: PageRange | undefined = parsePageRange("1-");
	assert.deepEqual(fromFive, { first: 1, last: undefined });
	assert.deepEqual(parsePageRange("5-"), { first: 5, last: undefined });
	assert.equal(parsePageRange("1-")?.last, undefined);
});

test("parsePageRange ignores surrounding whitespace", () => {
	assert.deepEqual(parsePageRange(" 3 "), { first: 3, last: 3 });
	assert.deepEqual(parsePageRange("\t2-4\n"), { first: 2, last: 4 });
	assert.deepEqual(parsePageRange(" 5- "), { first: 5, last: undefined });
});

test("parsePageRange rejects an empty or blank spec", () => {
	assert.equal(parsePageRange(""), undefined);
	assert.equal(parsePageRange("   "), undefined);
});

test("parsePageRange rejects anything that is not a number", () => {
	assert.equal(parsePageRange("abc"), undefined);
	assert.equal(parsePageRange("1.5"), undefined);
	assert.equal(parsePageRange("1e3"), undefined);
	assert.equal(parsePageRange("一"), undefined);
});

test("parsePageRange rejects a number too large to be a safe integer", () => {
	assert.equal(parsePageRange("9007199254740992"), undefined, "past Number.MAX_SAFE_INTEGER");
	assert.equal(parsePageRange("999999999999999999999"), undefined);
	assert.equal(parsePageRange("1-9999999999999999999999"), undefined);
	assert.deepEqual(parsePageRange("9007199254740991"), { first: 9007199254740991, last: 9007199254740991 });
});

test("parsePageRange rejects page 0, since pages start at 1", () => {
	assert.equal(parsePageRange("0"), undefined);
	assert.equal(parsePageRange("0-2"), undefined);
	assert.equal(parsePageRange("0-"), undefined);
});

test("parsePageRange rejects a backwards range", () => {
	assert.equal(parsePageRange("5-2"), undefined);
	assert.equal(parsePageRange("4-3"), undefined);
});

test("parsePageRange rejects a leading dash and more than one dash", () => {
	assert.equal(parsePageRange("-3"), undefined);
	assert.equal(parsePageRange("-1"), undefined);
	assert.equal(parsePageRange("1-2-3"), undefined);
	assert.equal(parsePageRange("1--2"), undefined);
});

// --- tool.ts: registration -------------------------------------------------------------------------------------

test("the pdf extension registers the pdf tool, safe to replay", () => {
	assert.equal(pdfExtension.name, "p2-pdf");
	assert.equal(pdfExtension.tools?.length, 1);
	assert.equal(pdfExtension.tools?.[0], pdfTool);
	assert.equal(pdfTool.name, "pdf");
	assert.equal(pdfTool.replay, "safe");
});

test("the pdf parameters require a non-empty path and accept the optional mode, pages and dpi", () => {
	const check = compile(pdfTool.parameters).check;
	assert.equal(check({ path: "a.pdf" }), true);
	assert.equal(check({ path: "a.pdf", mode: "info", pages: "2-4", dpi: 150 }), true);
	assert.equal(check({}), false, "path is required");
	assert.equal(check({ path: "" }), false, "an empty path names no file");
	assert.equal(check({ path: "a.pdf", dpi: "150" }), false, "dpi is a number");
});

// --- tool.ts: failures before poppler runs ---------------------------------------------------------------------

test("the pdf tool fails when the session has no environment", async () => {
	const result = await pdfTool.execute({ path: "a.pdf" }, apiOf(tmpdir(), false), BACKGROUND_CONTEXT);
	assert.equal(result.isError, true);
	assert.match(textOf(result), /没有可用的执行环境/);
});

test("the pdf tool reports an unsupported mode instead of guessing", async () => {
	await withTempDir(async (directory) => {
		const path = writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path, mode: "ocr" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /mode 无效/);
		assert.match(textOf(result), /"ocr"/);
	});
});

test("the pdf tool reports an unparsable pages range, even for a file that exists", async () => {
	await withTempDir(async (directory) => {
		const path = writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		for (const pages of ["abc", "0", "0-2", "5-2", "-3", "1-2-3", "1.5", ""]) {
			const result = await pdfTool.execute({ path, pages }, apiOf(directory), BACKGROUND_CONTEXT);
			assert.equal(result.isError, true, `pages ${JSON.stringify(pages)} is invalid`);
			assert.match(textOf(result), /页范围无效/, `pages ${JSON.stringify(pages)} names the reason`);
		}
	});
});

test("the pdf tool reports a missing file", async () => {
	await withTempDir(async (directory) => {
		const result = await pdfTool.execute({ path: "does-not-exist.pdf" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /找不到文件/);
		assert.match(textOf(result), /does-not-exist\.pdf/);
	});
});

test("the pdf tool reports a directory as not a regular file", async () => {
	await withTempDir(async (directory) => {
		mkdirSync(join(directory, "folder"));
		const result = await pdfTool.execute({ path: "folder" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /不是普通文件/);
	});
});

test("the pdf tool reports a file whose header is not %PDF", async () => {
	await withTempDir(async (directory) => {
		const path = writeFile(directory, "notes.txt", "Hello PDF Page One\nnot a pdf at all\n");
		for (const mode of ["text", "info", "images"] as const) {
			const result = await pdfTool.execute({ path, mode }, apiOf(directory), BACKGROUND_CONTEXT);
			assert.equal(result.isError, true, `mode ${mode} refuses a non-PDF`);
			assert.match(textOf(result), /不是 PDF 文件/, `mode ${mode} names the reason`);
		}
	});
});

// --- tool.ts: end to end with poppler ---------------------------------------------------------------------------

test("the pdf tool extracts the text of every page in text mode", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path: "two-pages.pdf" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError ?? false, false, textOf(result));
		const text = textOf(result);
		assert.match(text, /Hello PDF Page One/);
		assert.match(text, /Second page abc abc/);
	});
});

test("the pdf tool reads only the pages a range names in text mode", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const second = await pdfTool.execute({ path: "two-pages.pdf", pages: "2" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(second.isError ?? false, false, textOf(second));
		assert.match(textOf(second), /Second page abc abc/);
		assert.doesNotMatch(textOf(second), /Hello PDF Page One/, "page 1 is not in the range");
		const fromTwo = await pdfTool.execute(
			{ path: "two-pages.pdf", pages: "2-" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(fromTwo.isError ?? false, false, textOf(fromTwo));
		assert.doesNotMatch(textOf(fromTwo), /Hello PDF Page One/);
	});
});

test("the pdf tool reports a page the document does not have", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path: "two-pages.pdf", pages: "9" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError, true, "poppler fails on a page past the end");
	});
});

test("the pdf tool reads a PDF by an absolute path as well as a relative one", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		const path = writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.match(textOf(result), /Hello PDF Page One/);
	});
});

test("the pdf tool ignores whitespace around a pages range", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", pages: " 2 " },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.match(textOf(result), /Second page abc abc/);
		assert.doesNotMatch(textOf(result), /Hello PDF Page One/);
	});
});

test("the pdf tool returns the metadata in info mode", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "info" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		const text = textOf(result);
		assert.match(text, /Pages:\s+2/, "two pages");
		assert.match(text, /Page size:\s+300 x 200 pts/);
		assert.match(text, /PDF version:\s+1\.4/);
	});
});

test("the pdf tool renders the pages as PNG images in images mode", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		const images = imagesOf(result);
		assert.equal(images.length, 2, "both pages are rendered");
		for (const image of images) {
			assert.equal(image.mimeType, "image/png");
			assert(image.bytes.length > 0, "the image holds bytes");
			assert.deepEqual(
				[...image.bytes.subarray(0, 4)],
				[0x89, 0x50, 0x4e, 0x47],
				"a PNG signature, so the base64 decodes to a real PNG",
			);
		}
		assert.match(textOf(result), /第 1–2 页/, "the header names the pages returned");
		assert.match(textOf(result), /120 dpi/, "the default dpi");
	});
});

test("the pdf tool renders only the page an images range names", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "2" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(imagesOf(result).length, 1);
		assert.match(textOf(result), /第 2 页/);
	});
});

test("the pdf tool keeps dpi within 60 and 300", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const low = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "1", dpi: 10 },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(low.isError ?? false, false, textOf(low));
		assert.match(textOf(low), /60 dpi/, "10 is raised to the minimum");
		const high = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "1", dpi: 1000 },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(high.isError ?? false, false, textOf(high));
		assert.match(textOf(high), /300 dpi/, "1000 is lowered to the maximum");
		assert.equal(imagesOf(high).length, 1);
	});
});

// --- tool.ts: the images cap and a PDF without a text layer -------------------------------------------------------

test("the pdf tool rounds a fractional dpi to a whole one", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const down = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "1", dpi: 120.4 },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(down.isError ?? false, false, textOf(down));
		assert.match(textOf(down), /120 dpi/, "120.4 rounds down");
		const up = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "1", dpi: 100.6 },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(up.isError ?? false, false, textOf(up));
		assert.match(textOf(up), /101 dpi/, "100.6 rounds up");
	});
});

test("the pdf tool reports a page past the end in images mode too", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "9" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError, true);
		// pdftoppm rejects the range itself, so the tool reports its message rather than an empty render.
		assert.match(textOf(result), /pdftoppm 失败/);
		assert.match(textOf(result), /9/);
		assert.equal(imagesOf(result).length, 0);
	});
});

test("the pdf tool renders at most four pages and says how to read the rest", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "six-pages.pdf", Buffer.from(SIX_PAGES_PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "six-pages.pdf", mode: "images" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(imagesOf(result).length, 4, "the cap holds even for the whole document");
		assert.match(textOf(result), /第 1–4 页/, "the header names the pages returned");
		assert.match(textOf(result), /只渲染了前 4 页/, "the header points at pages for the rest");
	});
});

test("the pdf tool counts the four-page cap from the first page of an open range", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "six-pages.pdf", Buffer.from(SIX_PAGES_PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "six-pages.pdf", mode: "images", pages: "2-" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(imagesOf(result).length, 4, "pages 2 to 5");
		assert.match(textOf(result), /第 2–5 页/);
	});
});

test("the pdf tool takes a page past the cap when the range names one page", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "six-pages.pdf", Buffer.from(SIX_PAGES_PDF_BASE64, "base64"));
		const result = await pdfTool.execute(
			{ path: "six-pages.pdf", mode: "images", pages: "6" },
			apiOf(directory),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(imagesOf(result).length, 1);
		assert.match(textOf(result), /第 6 页/);
		assert.doesNotMatch(textOf(result), /只渲染了前/, "the cap hid nothing here");
	});
});

test("the pdf tool says a PDF without a text layer may be a scan", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "blank.pdf", Buffer.from(BLANK_PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path: "blank.pdf" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError ?? false, false, "an empty extraction is not a failure");
		assert.match(textOf(result), /未提取到文本/);
		assert.match(textOf(result), /mode: "images"/, "and names the mode that shows the pages");
	});
});

test("the pdf tool still renders the page of a PDF without a text layer", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "blank.pdf", Buffer.from(BLANK_PDF_BASE64, "base64"));
		const result = await pdfTool.execute({ path: "blank.pdf", mode: "images" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(imagesOf(result).length, 1);
		assert.match(textOf(result), /第 1 页/);
	});
});

test("the pdf tool asks for poppler when the machine has none", async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		// An empty directory as PATH: the session's shell finds no pdftotext, pdfinfo or pdftoppm.
		const empty = join(directory, "empty-bin");
		mkdirSync(empty);
		const env = new NodeExecutionEnv({ cwd: directory, shellEnv: { PATH: empty } });
		for (const mode of ["text", "info", "images"] as const) {
			const result = await pdfTool.execute(
				{ path: "two-pages.pdf", mode },
				apiOf(directory, env),
				BACKGROUND_CONTEXT,
			);
			assert.equal(result.isError, true, `mode ${mode} fails without poppler`);
			assert.match(textOf(result), /缺 poppler/, `mode ${mode} asks for poppler`);
			assert.match(textOf(result), /poppler-utils/, `mode ${mode} names the package`);
		}
	});
});

test("the pdf tool caps a long text extraction and says how much it left out", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "many-pages.pdf", textHeavyPdf(60));
		const result = await pdfTool.execute({ path: "many-pages.pdf" }, apiOf(directory), BACKGROUND_CONTEXT);
		assert.equal(result.isError ?? false, false, textOf(result));
		const text = textOf(result);
		assert.match(text, /已截断/, "the model is told the text is not complete");
		assert.match(text, /共 \d+ 字符/, "with the full length");
		assert.match(text, /只返回前 40000 字符/);
		assert.match(text, /用 pages 分段读取/, "and with the way to read the rest");
		assert(text.indexOf("page 1 line 0") >= 0, "the start of the document survives the cap");
		assert(text.indexOf("（已截断") > 39_000, "the note comes after the 40 000 characters kept");
	});
});

test("the pdf tool leaves no temporary directory behind after rendering images", needsPoppler, async () => {
	await withTempDir(async (directory) => {
		writeFile(directory, "two-pages.pdf", Buffer.from(PDF_BASE64, "base64"));
		const env = new NodeExecutionEnv({ cwd: directory });
		// Every temporary directory the environment makes is under the system's, so one prefix names this test's.
		const made: string[] = [];
		const createTempDir = env.createTempDir.bind(env);
		env.createTempDir = async (prefix, context) => {
			const created = await createTempDir(prefix, context);
			if (created.ok) made.push(created.value);
			return created;
		};
		const result = await pdfTool.execute(
			{ path: "two-pages.pdf", mode: "images", pages: "1" },
			apiOf(directory, env),
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError ?? false, false, textOf(result));
		assert.equal(made.length, 1, "rendering made one temporary directory");
		assert.equal(existsSync(made[0]), false, "and removed it again");
	});
});
