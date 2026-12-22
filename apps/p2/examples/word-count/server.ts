import { constant, defineFacet, forbidden, isOwner } from "@p2/app/v1";
import { WordCount } from "./contract.ts";
export default defineFacet((host) => {
	host.serve(WordCount, (_params, principal) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		return { variant: "owner", members: { status: constant("Server ready") } };
	});
});
