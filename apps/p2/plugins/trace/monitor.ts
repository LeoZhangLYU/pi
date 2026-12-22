import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { method, remote, serverHost } from "@p2/app/v1";

const HealthSchema = obj({
	at: num(),
	uptime: num(),
	version: opt(str()),
	starts: opt(int()),
	rss: num(),
	cpu: num(),
	disk: opt(num()),
	database: opt(num()),
});
export type Health = Static<typeof HealthSchema>;
const SummarySchema = obj({
	key: str(),
	calls: int(),
	errors: int(),
	http400: int(),
	retries: int(),
	retryTokens: num(),
	finalizes: int(),
	slow: int(),
	durationMs: num(),
	input: num(),
	output: num(),
	read: num(),
	write: num(),
	cost: num(),
	unpriced: int(),
	compactions: int(),
	compactTokens: num(),
	successes: int(),
	completed: int(),
});
export type Summary = Static<typeof SummarySchema>;
const ReportSchema = obj({
	at: num(),
	since: num(),
	partial: bool(),
	state: oneOf(["ready", "off", "missing"]),
	total: SummarySchema,
	models: arr(SummarySchema),
	tasks: arr(SummarySchema),
	days: arr(SummarySchema),
});
export type Report = Static<typeof ReportSchema>;
export const Monitor = remote("p2.operations", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			methods: {
				snapshot: method(undefined, HealthSchema),
				usage: method(
					obj({
						range: oneOf(["recent", "day", "week", "month"]),
						zone: int({ minimum: -840, maximum: 840 }),
						session: opt(str()),
					}),
					ReportSchema,
				),
			},
		},
	},
});
