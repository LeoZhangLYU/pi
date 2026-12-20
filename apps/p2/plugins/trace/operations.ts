import { arr, bool, int, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { method, param, remote, sessionHost } from "@p2/app/v1";

const PulseSchema = obj({
	conversation: int(),
	tokens: num(),
	cost: num(),
	unpriced: bool(),
	running: bool(),
	tools: arr(str()),
	queued: int(),
	compacting: bool(),
	retry: opt(int()),
	failure: opt(str()),
	at: opt(num()),
	since: opt(num()),
	entry: opt(int()),
	fallback: bool(),
	finalize: bool(),
});
export type Pulse = Static<typeof PulseSchema>;
const SnapshotSchema = obj({ rows: arr(PulseSchema), partial: bool(), at: num() });
export type Snapshot = Static<typeof SnapshotSchema>;
export const TeamPulse = remote("p2.team-pulse", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		owner: {
			methods: {
				snapshot: method(undefined, SnapshotSchema),
				recent: method(
					obj({ conversation: int({ minimum: 1 }) }),
					arr(obj({ entry: int(), answer: opt(int()), failed: bool(), at: opt(num()) })),
				),
			},
		},
	},
});
