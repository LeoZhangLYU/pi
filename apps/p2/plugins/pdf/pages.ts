// Page ranges for the `pdf` tool: "3", "2-4" and "5-" (the pages from 5 to the end). A range that names no page is
// undefined, so the caller reports one message for every unsupported form.

/** The pages of a PDF to read, 1-based and inclusive; `last` is undefined when the range runs to the end. */
export type PageRange = { readonly first: number; readonly last: number | undefined };

/** How many pages one range may name: the most pages the `pdf` tool returns at once. */
export const MAX_PAGES = 4;

/** A 1-based page number, or undefined for 0 (no page is numbered 0). */
function pageOf(digits: string): number | undefined {
	const page = Number(digits);
	return Number.isSafeInteger(page) && page >= 1 ? page : undefined;
}

/**
 * Parses a page range as the `pdf` tool takes it: `"3"` is page 3 alone, `"2-4"` pages 2 to 4, `"5-"` page 5 to the
 * end. Surrounding whitespace is ignored. Every other form (no number, a zero, a backwards range, more than one dash)
 * is invalid.
 */
export function parsePageRange(spec: string): PageRange | undefined {
	const text = spec.trim();
	const single = /^(\d+)$/.exec(text);
	if (single) {
		const page = pageOf(single[1]);
		return page === undefined ? undefined : { first: page, last: page };
	}
	const range = /^(\d+)-(\d*)$/.exec(text);
	if (!range) return undefined;
	const first = pageOf(range[1]);
	if (first === undefined) return undefined;
	if (range[2] === "") return { first, last: undefined };
	const last = pageOf(range[2]);
	if (last === undefined || last < first) return undefined;
	return { first, last };
}
