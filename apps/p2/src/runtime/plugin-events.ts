import { defineRegistry, local } from "@earendil-works/chord";
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, type Static, str } from "@earendil-works/pi-schema";

const event = obj({
	seq: int({ minimum: 1 }),
	id: int({ minimum: 1 }),
	member: str(),
	status: oneOf(["done", "failed", "stopped"]),
	at: int(),
});
export type TeamCompletion = Static<typeof event>;
export const TeamEvents = local("p2.team-events", { version: 1, params: {}, members: { recent: arr(event) } });

/** 设置变更必须按事务顺序读取事件，不能依赖可能延迟的订阅通知。 */
type ReadTeamEvents = (tx: Tx) => Promise<readonly TeamCompletion[]>;
export const TeamEventReader = defineRegistry<ReadTeamEvents, ReadTeamEvents | undefined>("p2.team-event-reader", {
	version: 1,
});

/** 在同一事务中等待整批处理成功再更新游标，异常让事务整体回滚。 */
export async function consumeTeamEvents(
	cursor: { through: number; missed: number },
	events: readonly TeamCompletion[],
	apply: (event: TeamCompletion) => void | Promise<void>,
) {
	const first = events[0];
	const last = events.at(-1);
	if (!first || !last || last.seq <= cursor.through) return;
	for (const item of events) if (item.seq > cursor.through) await apply(item);
	cursor.missed += Math.max(0, first.seq - 1 - cursor.through);
	cursor.through = last.seq;
}

/** 插件名和文档名共同决定会话内的持久化地址，版本升级须保留此地址。 */
export function pluginDocument<T extends JsonObject>(
	plugin: string,
	name: string,
	definition: { version: number; initial: () => T; migrate?: (value: JsonObject, fromVersion: number) => T },
) {
	if (![plugin, name].every((key) => /^[a-z][a-z0-9-]{0,63}$/.test(key)))
		throw new Error("Invalid plugin document name");
	return defineDoc<T>({
		...definition,
		scope: "session",
		kind: `p2.plugin.${plugin}.${name}`,
		checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
	});
}
