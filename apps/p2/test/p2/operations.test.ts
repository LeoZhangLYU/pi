import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, whenLive } from "@p2/app/v1";
import { warnings } from "../../plugins/trace/alerts.ts";
import { Monitor } from "../../plugins/trace/monitor.ts";
import { WechatHealth } from "../../plugins/wechat/contract.ts";
import { expectChord, holdIn, startFixture } from "./helpers.ts";

test("监控区分活跃、长时间无记录和微信重试，恢复后提示消失", () => {
	const at = 2000000;
	const health = { at, uptime: 900, starts: 3, cpu: 10, rss: 100 };
	const bot = { configured: true, expired: false, lastPoll: at - 160000, pending: 1, attempts: 3 };
	const row = {
		conversation: 7,
		tokens: 5,
		cost: 0,
		unpriced: true,
		tools: [],
		queued: 1,
		running: true,
		compacting: false,
		finalize: false,
		fallback: false,
		at: at - 650000,
	};
	assert.deepEqual(warnings({ health, bot, team: { at, partial: false, rows: [row] }, workers: 1 }).sort(), [
		"pollLag",
		"sending",
		"stale",
		"starts",
		"workerError",
	]);
	assert.deepEqual(
		warnings({
			health: { ...health, starts: 1 },
			bot: { ...bot, lastPoll: at, pending: 0, attempts: 0 },
			team: { at, partial: false, rows: [{ ...row, running: false }] },
			workers: 0,
		}),
		[],
	);
});

test("监控只向 Owner 返回资源标量，未配置微信不误报", async (t) => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const ref = await holdIn(owner, Monitor, {}, "owner");
	const health = await ref.snapshot(ctx);
	assert.ok(health.uptime > 0 && health.rss > 0 && health.disk && health.disk > 0);
	assert.ok(health.starts);
	assert.ok(!JSON.stringify(health).includes(fixture.dataDir));
	const bot = await holdIn(owner, WechatHealth, {}, "owner");
	assert.deepEqual(await bot.snapshot(ctx), { configured: false, expired: false });
	const worker = fixture.as({ kind: "worker", session: "test", generation: 1 });
	await expectChord(whenLive(worker.hold(Monitor, {}, ctx)), "forbidden");
	await expectChord(whenLive(worker.hold(WechatHealth, {}, ctx)), "forbidden");
});
