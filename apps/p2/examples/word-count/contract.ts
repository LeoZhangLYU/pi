import { str } from "@earendil-works/pi-schema";
import { remote, serverHost } from "@p2/app/v1";
export const WordCount = remote("example.word-count", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: { owner: { state: { status: str() } } },
});
