// The schedule plugin's worker facet: the main agent's `schedule` tool, whose calls go to the server's scheduler through
// `ScheduleService`'s worker variant.

import { contribute, defineFacet, expectVariant } from "@p2/app/v1";
import { Extensions, workerOf } from "@p2/app/v1/worker";
import { ScheduleService } from "./contract.ts";
import { createScheduleExtension } from "./tool.ts";

export default defineFacet((host) => {
	contribute(host, "p2.schedule-tools", (self) => {
		const worker = workerOf(self);
		const extension = createScheduleExtension(
			(request, context) =>
				worker().root(async (ctx) => {
					const service = expectVariant(await ctx.get(ScheduleService, {}), "worker");
					switch (request.action) {
						case "list":
							return { tasks: await service.list(ctx) };
						case "create":
							return { task: await service.create(request.task, ctx) };
						case "update":
							return { task: await service.update(request.change, ctx) };
						case "remove":
							await service.remove({ id: request.id }, ctx);
							return { removed: true };
					}
				}, context),
			() => worker().init.values.session.id,
		);
		self.contribute(Extensions, { [extension.name]: extension });
	});
});
