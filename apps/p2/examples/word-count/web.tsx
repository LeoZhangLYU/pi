import { contribute, defineFacet, liveIn } from "@p2/app/v1";
import { closeLayers, openLayer, Sheet, Slots, useNavigation, useObject, useReadable, useSheet } from "@p2/app/v1/web";
import { WordCount } from "./contract.ts";

const name = "word-count";
function Button() {
	return (
		<button
			type="button"
			data-testid="word-count-open"
			className="foot-button"
			onClick={() => openLayer({ kind: "sheet", name })}
		>
			Word count
		</button>
	);
}
function Page() {
	const nav = useNavigation();
	const open = useSheet(name);
	const service = liveIn(useObject(WordCount, open ? {} : undefined), "owner");
	const status = useReadable(service?.status);
	return open ? (
		<Sheet
			title="Word count"
			testId="word-count-page"
			onBack={() => nav.close((route) => ({ ...route, layers: route.layers.slice(0, -1) }))}
			onClose={closeLayers}
		>
			<p>{status}</p>
			<p>Ask your agent to use word_count to count whitespace-separated words.</p>
		</Sheet>
	) : null;
}
export default defineFacet((host) => {
	contribute(host, "example.word-count-web", (self) => {
		self.contribute(Slots, { "settings:word-count": Button, "owner-pages:word-count": Page });
	});
});
