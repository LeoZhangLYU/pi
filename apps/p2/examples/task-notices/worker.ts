import { contribute, defineFacet, forbidden, invalid, isOwner, nativeOf } from "@p2/app/v1";
import {
	consumeTeamEvents,
	harnessOf,
	pluginDocument,
	type TeamCompletion,
	TeamEventReader,
	TeamEvents,
	workerOf,
} from "@p2/app/v1/worker";
import { type Inbox, Notices } from "./contract.ts";

const store = pluginDocument<Inbox>("task-notices", "inbox", {
	version: 1,
	initial: () => ({ through: 0, read: 0, missed: 0, revision: 0, mode: "all", items: [] }),
});

function receive(box: Inbox, events: readonly TeamCompletion[]) {
	return consumeTeamEvents(box, events, (event) => {
		if (box.mode === "off" || (box.mode === "failed" && event.status !== "failed")) return;
		box.items.push(event);
		if (box.items.length > 100) box.items.shift();
	});
}

export default defineFacet((host) => {
	contribute(host, "task-notices.consumer", (self) => {
		if (workerOf(self)().init.values.session.resume === false) return;
		const harness = harnessOf(self);
		const feed = self.get(TeamEvents, {});
		self.on(feed.recent, async ({ value }, ctx) => {
			const last = value.at(-1);
			if (!last) return;
			const durable = harness().durable;
			if ((await durable.snapshot(store, ctx))?.through === last.seq) return;
			await durable.commit(async (tx) => {
				await receive(await tx.doc(store), value);
			}, ctx);
		});
	});
	host.serve(Notices, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		const readEvents = nativeOf(self, TeamEventReader, "TeamEvents");
		const inbox = self.follow(async (observer, ctx) => {
			const durable = harness().durable;
			const existing = await durable.observeDoc(store, observer, ctx);
			if (existing) return existing;
			await durable.commit(async (tx) => {
				await tx.doc(store);
			}, ctx);
			return durable.observeDoc(store, observer, ctx);
		});
		return {
			variant: "owner",
			members: {
				inbox,
				ack: ({ through }, ctx) =>
					worker().liveness.call(() =>
						harness().durable.commit(async (tx) => {
							const box = await tx.doc(store);
							if (through > box.through) throw invalid("args", "Unknown sequence");
							box.read = Math.max(box.read, through);
							return null;
						}, ctx),
					),
				configure: ({ mode, revision }, ctx) =>
					worker().liveness.call(() =>
						harness().durable.commit(async (tx) => {
							const box = await tx.doc(store);
							if (revision !== box.revision) throw invalid("args", "Stale preferences");
							await receive(box, await readEvents()(tx));
							box.mode = mode;
							box.revision++;
							return null;
						}, ctx),
					),
			},
		};
	});
});
