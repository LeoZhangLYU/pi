import { obj, str } from "@earendil-works/pi-schema";
import { contribute, defineFacet } from "@p2/app/v1";
import { defineP2Tool, Extensions } from "@p2/app/v1/worker";

const tool = defineP2Tool({
	name: "word_count",
	description: "Count whitespace-separated words in a text.",
	parameters: obj({ text: str({ maxLength: 100000 }) }),
	replay: "safe",
	execute: async ({ text }: { text: string }) => ({
		output: [{ type: "text", text: `Words: ${text.match(/\S+/gu)?.length ?? 0}` }],
	}),
});
export default defineFacet((host) => {
	contribute(host, "example.word-count-tools", (self) => {
		self.contribute(Extensions, { "word-count": { name: "word-count", tools: [tool] } });
	});
});
