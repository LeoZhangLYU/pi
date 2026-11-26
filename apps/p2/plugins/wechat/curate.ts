// The WeixinBot member's "tidying": grouping bursts of messages and handing each batch to the cheapest model, whose
// reply is forwarded to the main conversation. Grouping and the fallback are deterministic; only the wording is a model's.
// A model that fails, times out or answers nothing leaves the text exactly as it came — a message is never dropped.

import type { Update } from "./protocol.ts";

/** Messages arriving within this window of each other are one batch (a burst typed on a phone). */
export const MERGE_WINDOW_MS = 3000;
/** The longest text the model sees; beyond it the tail is cut and marked, the marker counting toward it. */
export const MAX_LEN = 8000;
const TRUNCATED_MARK = "…（已截断）";
/** How long the model gets before the raw text goes through instead. */
export const CURATE_TIMEOUT_MS = 8000;

/** One thing to forward: the joined text, which messages it came from, and the conversation token to answer. */
export type Batch = { text: string; messageIds: number[]; contextToken?: string };

/** The messages that arrived in one burst, as batches, in arrival order. Blank texts never enter a batch. */
export function group(updates: readonly Update[], _now: number): Batch[] {
	const batches: Batch[] = [];
	let current: { parts: string[]; ids: number[]; contextToken?: string; last: number } | undefined;
	for (const update of updates) {
		const text = (update.text ?? "").trim();
		if (!text) continue;
		if (current && update.at - current.last <= MERGE_WINDOW_MS) {
			current.parts.push(text);
			current.ids.push(update.messageId);
			current.last = update.at;
			if (update.contextToken !== undefined) current.contextToken = update.contextToken;
			continue;
		}
		if (current) batches.push(finish(current));
		current = { parts: [text], ids: [update.messageId], contextToken: update.contextToken, last: update.at };
	}
	if (current) batches.push(finish(current));
	return batches;
}

function finish(batch: { parts: string[]; ids: number[]; contextToken?: string }): Batch {
	const joined = batch.parts.join("\n").trim();
	const text =
		joined.length > MAX_LEN ? `${joined.slice(0, MAX_LEN - TRUNCATED_MARK.length)}${TRUNCATED_MARK}` : joined;
	return {
		text,
		messageIds: batch.ids,
		...(batch.contextToken === undefined ? {} : { contextToken: batch.contextToken }),
	};
}

/** The price fields `pickCheapest` reads; a model catalog's entries carry more. */
export type PricedModel = { provider: string; modelId: string; inputPrice?: number; outputPrice?: number };

/** The model with the lowest input + output price; entries without prices are never "cheapest" (unknown is not free). */
export function pickCheapest<T extends PricedModel>(models: readonly T[]): T | undefined {
	let best: T | undefined;
	let bestCost = Number.POSITIVE_INFINITY;
	let bestInput = Number.POSITIVE_INFINITY;
	for (const model of models) {
		if (typeof model.inputPrice !== "number" || typeof model.outputPrice !== "number") continue;
		const cost = model.inputPrice + model.outputPrice;
		if (cost < bestCost || (cost === bestCost && model.inputPrice < bestInput)) {
			best = model;
			bestCost = cost;
			bestInput = model.inputPrice;
		}
	}
	return best;
}

/** What a plugin asks for: the cheapest model right now, or a specific one (the HR manager's later setting). */
export type CurateModelChoice = { provider: string; modelId: string } | "cheapest";

/** The model `choice` names, or the cheapest; undefined when no model can be used (skip tidying, send the raw text). */
export function resolveCurateModel<T extends PricedModel>(
	models: readonly T[],
	choice: CurateModelChoice,
): T | undefined {
	if (choice !== "cheapest") {
		const named = models.find((model) => model.provider === choice.provider && model.modelId === choice.modelId);
		if (named) return named;
		// A model the catalog no longer lists: fall back rather than refuse to forward.
	}
	return pickCheapest(models);
}

/** The one thing the curator needs from a model: one completion, given a prompt and a signal. */
export type CurateModel = { complete(prompt: string, signal: AbortSignal): Promise<string> };

/** Turns a burst's text into the sentence the main conversation reads. Always answers; falls back to `raw`. */
export type Curator = { tidy(raw: string, signal: AbortSignal): Promise<string> };

/** How the tidying is asked for: what it may change, and what it must not. */
export const CURATE_PROMPT = [
	"Rewrite the user's WeChat message as one clear, natural sentence or short paragraph.",
	"Merge sentences that belong together, remove filler words and obvious typos or speech-to-text noise.",
	"Keep every fact, number, name and intent exactly as given. Do not answer the message, do not add information,",
	"do not translate, and do not add any prefix such as the source. Reply with the rewritten text only.",
].join(" ");

/** A curator over `model`; any failure, timeout or empty reply yields `raw` unchanged. */
export function makeCurator(model: CurateModel, timeoutMs = CURATE_TIMEOUT_MS): Curator {
	return {
		async tidy(raw, signal) {
			const prompt = `${CURATE_PROMPT}\n\n<message>\n${raw}\n</message>`;
			// The abort signal is a courtesy (a well-behaved model stops early); the race is the guarantee: a model that
			// ignores it still cannot hold the message past the timeout.
			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new Error("curate timeout"));
				}, timeoutMs);
			});
			const stop = () => controller.abort();
			signal.addEventListener("abort", stop, { once: true });
			try {
				const reply = await Promise.race([model.complete(prompt, controller.signal), timeout]);
				const text = reply.trim();
				return text || raw;
			} catch {
				return raw;
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			}
		},
	};
}

/** What a poll's outcome means for the loop: stop (a lost login), or wait `delayMs` and carry `next` as the backoff. */
export type PollDecision = { stop: true } | { stop: false; delayMs: number; next: number };

/** The next poll's timing: a lost token stops the loop, any other failure backs off, success polls at once. */
export function nextPollDelay(
	result: { ok: true; value: unknown } | { ok: false; code: number; message: string },
	backoff: number,
): PollDecision {
	if (result.ok) return { stop: false, delayMs: 0, next: 1000 };
	if (result.code === -14) return { stop: true };
	return { stop: false, delayMs: backoff, next: Math.min(backoff * 2, 60_000) };
}
