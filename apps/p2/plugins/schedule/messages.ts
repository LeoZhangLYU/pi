// The scheduled tasks in the languages p2 offers. `en` is the source catalog: the settings sheet's list.

import { defineMessages } from "@p2/app/v1";

export const scheduleMessages = defineMessages("p2.schedule", {
	en: {
		scheduled: "Scheduled tasks",
		empty: "No scheduled tasks. Ask your agent to create one.",
		manager: "Manager",
		nextRun: "Next",
		lastRun: "Last",
		never: "never",
		disabled: "Paused",
		statusOk: "ok",
		statusFailed: "failed",
		statusRunning: "running",
		scheduleDaily: (at: string) => `daily ${at}`,
		scheduleWeekdays: (at: string) => `weekdays ${at}`,
		scheduleWeekly: (days: string, at: string) => `weekly ${days} ${at}`,
		scheduleInterval: (minutes: number) => `every ${minutes} min`,
	},
	"zh-CN": {
		scheduled: "定时任务",
		empty: "暂无定时任务，通过你的 agent 创建。",
		manager: "经理",
		nextRun: "下次",
		lastRun: "上次",
		never: "从未",
		disabled: "已暂停",
		statusOk: "成功",
		statusFailed: "失败",
		statusRunning: "进行中",
		scheduleDaily: (at: string) => `每天 ${at}`,
		scheduleWeekdays: (at: string) => `工作日 ${at}`,
		scheduleWeekly: (days: string, at: string) => `每周 ${days} ${at}`,
		scheduleInterval: (minutes: number) => `每 ${minutes} 分钟`,
	},
});
