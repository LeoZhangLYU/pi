import { BACKGROUND_CONTEXT, type Context, withCancel } from "@p2/app/v1";
import { useEffect, useState } from "react";

/** 只在前台采样，前一次结束后才安排下一次。切换对象时不返回之前的会话数据。 */
export function useSample<T>(read: ((ctx: Context) => Promise<T>) | undefined, interval: number) {
	const [sample, set] = useState<{ read: typeof read; value: T | "failed" }>();
	useEffect(() => {
		if (!read) return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			if (!document.hidden && read) {
				let value: T | "failed";
				try {
					value = await read(context);
				} catch {
					value = "failed";
				}
				if (context.abortSignal?.aborted) return;
				set({ read, value });
			}
			timer = setTimeout(tick, interval);
		}
		void tick();
		return () => {
			cancel();
			clearTimeout(timer);
		};
	}, [read, interval]);
	return read && sample?.read === read ? sample.value : undefined;
}
