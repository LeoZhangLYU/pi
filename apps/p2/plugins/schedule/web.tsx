// The schedule plugin's web facet: the settings sheet's read-only list of scheduled tasks. A task is created and changed
// by the agent's `schedule` tool; this block only shows what the scheduler holds.

import "./style.css";
import { contribute, defineFacet, Translations } from "@p2/app/v1";
import { Slots, useMessages, useObject, useOwner, useReadable } from "@p2/app/v1/web";
import { type Schedule, type ScheduledTask, ScheduleService } from "./contract.ts";
import { scheduleMessages } from "./messages.ts";

/** The catalog's key for each weekday, `Sun` first as `Date#getDay` numbers them. */
const WEEKDAY_KEYS = ["weekday0", "weekday1", "weekday2", "weekday3", "weekday4", "weekday5", "weekday6"] as const;

/** The last run's row: its status, then when it ran. */
function describeLast(
	task: ScheduledTask,
	t: (key: "never" | "statusOk" | "statusFailed" | "statusRunning" | "statusSkipped") => string,
): string {
	if (task.lastStatus === undefined) return t("never");
	const when = task.lastRunAt === undefined ? "" : ` ${new Date(task.lastRunAt).toLocaleString()}`;
	return `${t(statusKey(task.lastStatus))}${when}`;
}

/** The catalog's key for a run's outcome. */
function statusKey(
	status: NonNullable<ScheduledTask["lastStatus"]>,
): "statusOk" | "statusFailed" | "statusRunning" | "statusSkipped" {
	switch (status) {
		case "ok":
			return "statusOk";
		case "failed":
			return "statusFailed";
		case "running":
			return "statusRunning";
		case "skipped":
			return "statusSkipped";
	}
}

/** The settings sheet's block: the tasks the scheduler holds, nothing clickable. */
function ScheduleSetting() {
	const { t } = useMessages(scheduleMessages);
	const owner = useOwner();
	const service = useObject(ScheduleService, owner ? {} : undefined, { variant: "owner" });
	const tasks = useReadable(service?.tasks);
	if (!owner) return null;
	/** The task's schedule in the current language (the worker tool's `describeSchedule` stays English). */
	const describeTaskSchedule = (schedule: Schedule): string => {
		switch (schedule.kind) {
			case "daily":
				return t("scheduleDaily", schedule.at);
			case "weekdays":
				return t("scheduleWeekdays", schedule.at);
			case "weekly":
				return t("scheduleWeekly", schedule.days.map((day) => t(WEEKDAY_KEYS[day]!)).join(","), schedule.at);
			case "interval":
				return t("scheduleInterval", schedule.everyMinutes);
		}
	};
	// No reference (not live yet) is not an empty scheduler: show nothing rather than "no tasks" until it reads.
	if (tasks === undefined) return null;
	if (!tasks.length)
		return (
			<div className="schedule-setting">
				<small className="row-note">{t("empty")}</small>
			</div>
		);
	return (
		<div className="schedule-setting">
			<small className="schedule-heading">{t("scheduled")}</small>
			{tasks.map((task) => (
				<div className="schedule-row" key={task.id}>
					<span>
						<strong>{task.name}</strong>
						<small>
							{t("manager")}: {task.manager} · {describeTaskSchedule(task.schedule)}
							{task.enabled ? "" : ` · ${t("disabled")}`}
							{task.ownerOrigin ? ` · ${t("ownerAuthority")}` : ""}
						</small>
						<small>
							{t("nextRun")}: {new Date(task.nextRunAt).toLocaleString()} · {t("lastRun")}:{" "}
							{describeLast(task, t)}
						</small>
					</span>
				</div>
			))}
		</div>
	);
}

export default defineFacet((host) => {
	contribute(host, "p2.web-schedule", (self) => {
		self.contribute(Slots, { "sidebar-foot:scheduled": ScheduleSetting });
		self.contribute(Translations, scheduleMessages.translations);
	});
});
