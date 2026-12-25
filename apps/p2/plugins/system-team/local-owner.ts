import { type Context, type FacetHost, forbidden, isOwner, principalKey, type Self, type Watchable } from "@p2/app/v1";
import { Hosts, OwnerConnection, OwnerSocket, serverOf } from "@p2/app/v1/server";
import type { Control } from "./control.ts";
import { drainWorker } from "./delivery.ts";
import { LocalControl } from "./local-contract.ts";

export function serveLocalControl(
	host: FacetHost,
	open: (self: Self) => { changes: Watchable<number>; control: () => Control | undefined },
) {
	host.serve(LocalControl, (_params, principal, self) => {
		if (!isOwner(principal) || principal.access === "relay") throw forbidden("需要直连 Owner");
		const natives = serverOf(self);
		const hosts = self.get(Hosts, {});
		const { changes, control } = open(self);
		function authorize(ctx: Context) {
			const connection = ctx.value(OwnerConnection);
			const gate = natives().local?.current();
			const current = control();
			if (
				!connection ||
				connection.aborted ||
				ctx.abortSignal?.aborted ||
				gate?.kind !== "local" ||
				!current?.budget ||
				(!gate.web && !ctx.value(OwnerSocket))
			)
				throw forbidden("需要可信的本机管理连接");
			return { caller: { actor: principalKey(principal), connection }, control: current, budget: current.budget };
		}
		return {
			variant: "owner",
			members: {
				changes,
				enabled: self.derive([changes], () => {
					const gate = natives().local?.current();
					return gate?.kind === "local" && gate.web;
				}),
				inspect: async ({ target }, ctx) => {
					const { control, budget } = authorize(ctx);
					return budget.inspect(control.inspect(target));
				},
				preview: async ({ target, expectedRevision, change }, ctx) => {
					const { control, budget, caller } = authorize(ctx);
					return change.action === "start"
						? budget.preview(caller, target, expectedRevision)
						: control.preview(caller, { target, expectedRevision, change });
				},
				confirm: async (input, ctx) => {
					const { control, budget, caller } = authorize(ctx);
					return (
						budget.confirm(caller, input) ??
						control.confirm(caller, input, async (issued) => {
							await drainWorker(issued, natives(), hosts.workers.value[issued.session], ctx);
							authorize(ctx);
						})
					);
				},
				receipt: async ({ operationId }, ctx) => {
					const { control, budget, caller } = authorize(ctx);
					return budget.receipt(caller, operationId) ?? control.receipt(caller, operationId);
				},
				discard: async ({ previewId }, ctx) => {
					const { control, budget, caller } = authorize(ctx);
					budget.discard(caller, previewId);
					control.discard(caller, previewId);
					return null;
				},
			},
		};
	});
}
