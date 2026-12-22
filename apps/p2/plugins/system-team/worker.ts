import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { contribute, defineFacet, expectVariant, forbidden, signalOf, untilAborted } from "@p2/app/v1";
import {
	CommitSignal,
	ConversationStops,
	ExtensionSwitches,
	Extensions,
	harnessOf,
	mainConversation,
	sessionLock,
	workerOf,
} from "@p2/app/v1/worker";
import {
	CapabilityPrepare,
	CapabilityRequests,
	CapabilityResult,
	CapabilityTextStats,
	ResultAccess,
	VerifyTextStats,
} from "./contract.ts";
import { ACTIVATION_SAMPLE, textStats } from "./text-count.ts";
import { textStatsTool } from "./text-stats.ts";
import { requestTool, suggestion } from "./tool.ts";
import { ResultCommits, stopWaiting } from "./wait.ts";

export default defineFacet((host) => {
	const commits = new ResultCommits();
	const waiting = new Set<number>();
	contribute(host, "p2.result-wake", (self) => {
		const { isolation, values } = workerOf(self)().init;
		if (!isolation || values.session.resume === false || values.capabilityRequests !== true) return;
		const access = self.get(ResultAccess, {});
		const harness = harnessOf(self);
		// 排队重置或原轮次未结束时不轮询、不启动业务；下一次输入结算或收件箱变化再试。
		const progress = self.open(
			async () =>
				new CommitSignal(harness().durable, ({ changes }) => {
					if (!waiting.size) return false;
					return changes.some((change) => {
						if (change.type === "submission" && change.value.type === "input")
							return waiting.delete(change.value.conversationId);
						return (
							change.type === "document" &&
							change.record.kind === InboxDoc.definition.kind &&
							change.conversationId !== undefined &&
							waiting.delete(change.conversationId)
						);
					});
				}),
			(signal) => signal.close(),
		);
		self.onLive(async (ctx) => {
			const signal = progress.value;
			const abort = signalOf(ctx);
			while (!abort.aborted) {
				const seen = signal.version;
				await expectVariant(access, "worker").wake(ctx);
				await signal.next(seen, abort);
			}
		});
	});
	host.serve(VerifyTextStats, ({ session }, principal, self) => {
		if (principal.kind !== "server") throw forbidden("Server only");
		const worker = workerOf(self),
			harness = harnessOf(self);
		return {
			variant: "server",
			members: {
				verify: async ({ conversation }, ctx) => {
					const { init } = worker();
					const { durable, verifyIsolation } = harness();
					if (
						!init.isolation ||
						!verifyIsolation ||
						init.values.session.id !== session ||
						init.values.session.resume === false ||
						init.values.capabilityRequests !== true
					)
						throw forbidden("Protected session required");
					await verifyIsolation();
					if ((await sessionLock(durable, ctx)) || (await mainConversation(durable, ctx)) !== conversation)
						throw forbidden("Original conversation required");
					const count = textStats(ACTIVATION_SAMPLE);
					await verifyIsolation();
					return { generation: init.generation, count };
				},
			},
		};
	});
	host.serve(CapabilityResult, ({ session }, principal, self) => {
		if (principal.kind !== "server") throw forbidden("Server only");
		const worker = workerOf(self),
			harness = harnessOf(self);
		return {
			variant: "server",
			members: {
				deliver: (event, ctx) =>
					worker().liveness.call(async () => {
						const { init, root } = worker();
						const { durable, verifyIsolation } = harness();
						if (
							!init.isolation ||
							!verifyIsolation ||
							init.values.session.id !== session ||
							init.values.session.resume === false ||
							init.values.capabilityRequests !== true
						)
							throw forbidden("Protected session required");
						const receipt = { requestId: event.requestId, eventId: event.eventId, generation: init.generation };
						const id = await mainConversation(durable, ctx);
						if (id !== event.conversation) return { ...receipt, state: "inactive" as const };
						const target = await durable.conversation(id, ctx);
						if (!target) throw forbidden("Missing conversation");
						await verifyIsolation();
						const interrupted =
							(await durable.snapshot(LiveDoc, id, ctx))?.run &&
							(await durable.inspect(ctx)).scheduling === "paused";
						// 先布置唤醒，再检查是否需要暂缓，以免错过提交与回执之间的变化。
						const alreadyWaiting = waiting.has(id);
						waiting.add(id);
						const state = await commits.deliver(
							target,
							session,
							event,
							async (context) => {
								const access = await root(
									async (call) => expectVariant(await call.get(ResultAccess, {}), "worker").check(event, call),
									context,
								);
								return interrupted && access === "resume" ? "notify" : access;
							},
							ctx,
						);
						if (!alreadyWaiting && state !== "deferred") waiting.delete(id);
						return { ...receipt, state };
					}),
				drain: async (key, ctx) => {
					await commits.drain(key, ctx);
					return { ...key, generation: worker().init.generation };
				},
			},
		};
	});
	contribute(host, "p2.system-team-tools", (self) => {
		const worker = workerOf(self);
		const { values, isolation } = worker().init;
		if (isolation && values.session.resume !== false) {
			const harness = harnessOf(self);
			self.contribute(ConversationStops, {
				"system-team": async (conversation, ctx) => {
					await stopWaiting(harness().durable, conversation, ctx);
					return false;
				},
			});
		}
		if (values.capabilityRequests !== true || values.session.resume === false) return;
		const tool = requestTool(
			(call, context) =>
				worker().root(
					async (ctx) => call(expectVariant(await ctx.get(CapabilityRequests, {}), "worker"), ctx),
					context,
				),
			isolation
				? {
						session: values.session.id,
						request: (input, context) =>
							worker().root(
								async (ctx) =>
									expectVariant(await ctx.get(CapabilityPrepare, {}), "worker").prepare(input, ctx),
								context,
							),
					}
				: undefined,
		);
		self.contribute(Extensions, {
			"system-team": { name: "system-team", tools: isolation ? [tool, suggestion] : [tool] },
		});
	});
	contribute(host, "p2.text-stats-tools", (self) => {
		const worker = workerOf(self);
		const { values, isolation } = worker().init;
		if (!isolation || values.capabilityRequests !== true || values.session.resume === false) return;
		const view = self.get(CapabilityTextStats, {});
		const enabled = self.writable(false);
		const name = "system-text-stats";
		self.contribute(
			ExtensionSwitches,
			self.derive([enabled, view.state], ([on, state]) => ({ [name]: on && state.kind === "live" })),
		);
		const tool = textStatsTool((conversation, context) =>
			worker().root(
				async (ctx) =>
					expectVariant(await ctx.get(CapabilityTextStats, {}), "worker").allowed({ conversation }, ctx),
				context,
			),
		);
		self.contribute(Extensions, { [name]: { name, tools: [tool] } });
		self.onLive(async (ctx) => {
			const watch = await expectVariant(view, "worker").enabled.watch(ctx);
			try {
				enabled.set(watch.value);
				watch.start(async (call) => {
					enabled.set(call.kind === "value" && call.value);
				});
				await untilAborted(ctx);
			} finally {
				await watch.stop();
			}
		});
	});
});
