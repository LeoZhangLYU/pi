import { arr, int, obj, oneOf, type Static, str } from "@earendil-works/pi-schema";
import { method, param, remote, sessionHost } from "@p2/app/v1";

const mode = oneOf(["all", "failed", "off"]);
const counter = int({ minimum: 0 });
const state = obj({
	through: counter,
	read: counter,
	missed: counter,
	mode,
	revision: counter,
	items: arr(
		obj({ seq: counter, id: counter, member: str(), at: counter, status: oneOf(["done", "failed", "stopped"]) }),
	),
});
export type Inbox = Static<typeof state>;
export const Notices = remote("task-notices.inbox", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		owner: {
			state: { inbox: state },
			methods: { ack: method(obj({ through: counter })), configure: method(obj({ mode, revision: counter })) },
		},
	},
});
