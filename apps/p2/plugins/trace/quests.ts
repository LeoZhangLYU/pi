import { arr, int, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { method, param, remote, sessionHost } from "@p2/app/v1";

export const lanes = ["todo", "doing", "blocked", "done", "archived"] as const;
const id = int({ minimum: 1 });
const fields = {
	title: str({ minLength: 1, maxLength: 120 }),
	notes: str({ maxLength: 2000 }),
	lane: oneOf(lanes),
	links: arr(id, { maxItems: 32 }),
};
const CardSchema = obj({ ...fields, id, revision: id, updatedAt: int() });
export type Card = Static<typeof CardSchema>;
const change = obj({
	...fields,
	requestId: opt(str({ pattern: "^[a-f0-9-]{36}$" })),
	edit: opt(obj({ id, revision: id })),
});
export type Change = Static<typeof change>;
export const Quests = remote("p2.quests", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: { owner: { state: { cards: arr(CardSchema) }, methods: { save: method(change, id) } } },
});
