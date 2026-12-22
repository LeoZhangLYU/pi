// 本地 Owner 通过同一条 Chord 连接预览和确认，不直接访问任务存储。
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { compile } from "@earendil-works/pi-schema";
import { WebSocket } from "ws";
import { ChangeSchema, type Confirmation, SystemControl } from "../plugins/system-team/contract.ts";
import { createHost } from "../src/runtime/chord.ts";
import { dataDirectory, localOwnerSignIn } from "../src/runtime/local-owner.ts";
import { SERVER } from "../src/runtime/principals.ts";
import { liveIn, whenLive } from "../src/runtime/refs.ts";

async function main() {
	const origin = new URL(`http://127.0.0.1:${Number(process.env.PORT ?? 8788)}`);
	const login = await localOwnerSignIn(origin, dataDirectory());
	if (login.kind !== "signed-in") throw new Error(login.message);
	const socket = new WebSocket(`ws://${origin.host}/chord`, {
		headers: { Origin: origin.origin, Cookie: login.cookie },
	});
	const host = createHost({
		onError: () => {
			/* 命令失败通过引用返回，避免向终端输出连接细节。 */
		},
	});
	const input = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
	const lines = input[Symbol.asyncIterator]();
	socket.once("close", () => input.close());
	// ws 实现了 Chord 使用的 WebSocket 子集，但事件类型声明不同。
	host.connect(webSocketLink(socket as unknown as WebSocketLike), { principal: SERVER }, BACKGROUND_CONTEXT);
	try {
		await host.load([], BACKGROUND_CONTEXT);
		const ref = host.hold(SystemControl, {}, BACKGROUND_CONTEXT);
		const startup = AbortSignal.timeout(10000);
		await Promise.race([
			whenLive(ref),
			new Promise<never>((_, reject) =>
				startup.addEventListener("abort", () => reject(new Error("等待系统管理服务超时")), { once: true }),
			),
		]);
		const api = liveIn(ref, "owner");
		if (!api) throw new Error("需要已启用保护模式的实例");
		const schema = compile(ChangeSchema);
		let pending: Confirmation | undefined;
		const command = async (line: string) => {
			const [verb, target, ...json] = line.trim().split(/\s+/);
			if (verb === "confirm" && !target && pending) {
				console.log(`操作号: ${pending.operationId}`);
				const receipt = await api.confirm(pending, BACKGROUND_CONTEXT);
				pending = undefined;
				return receipt;
			}
			if (pending) {
				await api.discard({ previewId: pending.previewId }, BACKGROUND_CONTEXT);
				pending = undefined;
			}
			if (verb === "receipt" && target && !json.length)
				return (
					(await api.receipt({ operationId: target }, BACKGROUND_CONTEXT)) ?? "暂未查到操作回执，请核对当前状态"
				);
			if (verb === "discard") return "已取消预览";
			if ((verb !== "preview" && verb !== "inspect") || !target)
				throw new Error(
					"inspect <defaults|申请编号> / preview <目标> <JSON> / confirm / receipt <操作号> / discard / exit",
				);
			const view = await api.inspect({ target }, BACKGROUND_CONTEXT);
			if (verb === "inspect") return view;
			if (!api.enabled.value) throw new Error("系统团队已停发，仅支持 inspect 和 receipt");
			const value: unknown = JSON.parse(line.trim().replace(/^preview\s+\S+\s+/, ""));
			if (!json.length || !schema.check(value)) throw new Error("变更格式不正确");
			const { previewId, ...preview } = await api.preview(
				{ target, expectedRevision: view.revision, change: value },
				BACKGROUND_CONTEXT,
			);
			pending = { previewId, operationId: randomUUID() };
			return preview;
		};
		const args = process.argv.slice(2);
		if (args.length) {
			if (args[0] !== "inspect" && args[0] !== "receipt") throw new Error("变更请在交互连接中预览后确认");
			console.log(JSON.stringify(await command(args.join(" ")), null, 2));
			return;
		}
		if (process.stdin.isTTY)
			console.log("inspect defaults / preview <目标> <JSON> / confirm / receipt <操作号> / discard / exit");
		for await (const line of lines) {
			if (line.trim() === "exit") break;
			if (!line.trim()) continue;
			try {
				console.log(JSON.stringify(await command(line), null, 2));
			} catch (error) {
				pending = undefined;
				if (!process.stdin.isTTY) throw error;
				console.error(
					error instanceof SyntaxError ? "无效的 JSON" : error instanceof Error ? error.message : "操作失败",
				);
			}
		}
	} finally {
		input.close();
		await host.close(BACKGROUND_CONTEXT);
		socket.close();
	}
}
main().catch((error) => {
	console.error(error instanceof SyntaxError ? "无效的 JSON" : error instanceof Error ? error.message : "操作失败");
	process.exitCode = 1;
});
