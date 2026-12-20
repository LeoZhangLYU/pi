import { defineDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { deriveTyped, type FacetHost, forbidden, invalid, isOwner } from "@p2/app/v1";
import { harnessOf, workerOf } from "@p2/app/v1/worker";
import { Subagents } from "../subagents/contract.worker.ts";
import { type Card, Quests } from "./quests.ts";

const Board = defineDoc<{ next: number; cards: Card[]; created: Record<string, number> }>({
	kind: "p2.quests",
	version: 1,
	scope: "session",
	initial: () => ({ next: 1, cards: [], created: {} }),
	checkpointWhen: () => true,
});

export function serveBoard(host: FacetHost) {
	host.serve(Quests, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		const board = self.follow(async (observer, ctx) => {
			const durable = harness().durable;
			const existing = await durable.observeDoc(Board, observer, ctx);
			if (existing) return existing;
			await durable.commit(async (tx) => {
				await tx.doc(Board);
			}, ctx);
			return durable.observeDoc(Board, observer, ctx);
		});
		return {
			variant: "owner",
			members: {
				cards: deriveTyped(self, [board], ([value]) => value.cards),
				save: ({ edit, title, notes, lane, links, requestId }, ctx) =>
					worker().liveness.call(() =>
						harness().durable.commit(async (tx) => {
							if (!title.trim() || new Set(links).size !== links.length) throw invalid("args", "Invalid quest");
							const state = await tx.doc(Board);
							if (!edit) {
								if (!requestId) throw invalid("args", "Missing request ID");
								const saved = state.created[requestId];
								if (saved !== undefined) return saved;
							}
							const index = edit ? state.cards.findIndex((c) => c.id === edit.id) : -1;
							const current = state.cards[index];
							if (edit && current?.revision !== edit.revision) throw invalid("args", "Stale quest");
							if (!edit && state.cards.length >= 256) throw invalid("args", "Board is full");
							const added = links.filter((id) => !current?.links.includes(id));
							if (added.length) {
								const registry = await tx.doc(Subagents, ROOT_CONVERSATION_ID);
								if (added.some((id) => !registry.delegations?.[id]))
									throw invalid("args", "Unknown delegation");
							}
							const id = edit?.id ?? state.next++;
							const card = {
								id,
								title: title.trim(),
								notes,
								lane,
								links,
								updatedAt: Date.now(),
								revision: (edit?.revision ?? 0) + 1,
							};
							if (edit) state.cards[index] = card;
							else {
								state.cards.push(card);
								state.created[requestId!] = id;
							}
							return id;
						}, ctx),
					),
			},
		};
	});
}
