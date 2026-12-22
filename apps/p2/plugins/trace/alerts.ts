import type { BotHealth } from "../wechat/contract.ts";
import type { Health, Report } from "./monitor.ts";
import type { Snapshot } from "./operations.ts";
export type Conditions = {
	health?: Health;
	bot?: BotHealth;
	team?: Snapshot;
	recent?: Report;
	workers: number;
	overBudget?: boolean;
};
export type Warning =
	| "pollLag"
	| "sending"
	| "stale"
	| "starts"
	| "workerError"
	| "expired"
	| "lowDisk"
	| "http400"
	| "slow"
	| "repeatedEmpty"
	| "budgetExceeded"
	| "modelErrors";
export function warnings({ health, bot, team, recent, workers, overBudget }: Conditions): Warning[] {
	const alerts: Warning[] = [];
	if (workers) alerts.push("workerError");
	if ((health?.starts ?? 0) >= 3) alerts.push("starts");
	if (health?.disk !== undefined && health.disk < 1024 ** 3) alerts.push("lowDisk");
	if (bot?.configured) {
		if (bot.expired) alerts.push("expired");
		else if (health && (bot.lastPoll ? health.at - bot.lastPoll > 120000 : health.uptime > 120))
			alerts.push("pollLag");
		if ((bot.pending ?? 0) > 0 && ((bot.overdue ?? 0) > 0 || (bot.attempts ?? 0) > 0)) alerts.push("sending");
	}
	if (team?.rows.some((row) => row.running && row.at !== undefined && team.at - row.at >= 600000))
		alerts.push("stale");
	if (recent?.state === "ready") {
		if (recent.total.http400 >= 2) alerts.push("http400");
		if (recent.total.errors > recent.total.http400) alerts.push("modelErrors");
		if (recent.total.slow) alerts.push("slow");
		if (recent.total.finalizes >= 2) alerts.push("repeatedEmpty");
	}
	if (overBudget) alerts.push("budgetExceeded");
	return alerts;
}
