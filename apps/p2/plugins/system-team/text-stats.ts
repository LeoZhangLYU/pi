import { obj, str } from "@earendil-works/pi-schema";
import { awaitWithContext, type Context, forbidden, withAbortSignal } from "@p2/app/v1";
import { defineP2Tool } from "@p2/app/v1/worker";
import { textStats } from "./text-count.ts";

export function textStatsTool(allowed: (conversation: number, context: Context) => Promise<boolean>) {
	async function check(conversation: number, context: Context) {
		const deadline = withAbortSignal(AbortSignal.timeout(3000), context);
		try {
			return await awaitWithContext(allowed(conversation, deadline), deadline);
		} catch {
			context.abortSignal?.throwIfAborted();
			// 无法确认时等同于拒绝；普通回复无需等待控制服务恢复。
			return false;
		}
	}
	return defineP2Tool({
		name: "text_stats",
		description: "统计纯文本中的 Unicode 码点数，不读取文件。",
		parameters: obj({ text: str({ maxLength: 1_000_000 }) }),
		origin: "owner",
		scope: "main",
		locked: "never",
		callers: ["model"],
		replay: "safe",
		mayOffer: check,
		execute: async ({ text }, api, context) => {
			if (!(await check(api.conversationId, context))) throw forbidden("Text statistics is not enabled");
			context.abortSignal?.throwIfAborted();
			const count = textStats(text);
			return { output: [{ type: "text", text: `Code points: ${count}` }], details: { count } };
		},
	});
}
