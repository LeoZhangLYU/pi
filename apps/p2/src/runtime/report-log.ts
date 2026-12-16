/** A Durable report error as one worker log line: newlines collapsed and the text bounded. */
export function singleLine(error: unknown): string {
	const text = (error instanceof Error ? error.message : String(error)).replace(/\s*\r?\n\s*/g, " ").trim();
	return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

/** The worker's stderr line for a failed run report: one line, with the reason and the error text. */
export function runFailedLine(report: { readonly reason: string; readonly error: unknown }): string {
	return `p2 worker: durable run failed: ${report.reason}: ${singleLine(report.error)}`;
}

/**
 * Whether a worker stderr line becomes an owner notice. Every `p2 worker:` line does, except cancelled tasks' `aborted:`
 * ones; a failed-run line is never dropped for mentioning `aborted:`, since the model's error text may.
 */
export function isWorkerNotice(line: string): boolean {
	if (line.startsWith("p2 worker: durable run failed:")) return true;
	return line.startsWith("p2 worker:") && !line.includes("aborted:");
}
