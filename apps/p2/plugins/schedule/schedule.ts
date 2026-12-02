// When a task runs next (the server's local time, no third-party library) and what a schedule input means. Everything
// here is pure: the scheduler's clock is injected as `after`, so tests pin time without waiting.
//
// Local time comes from `Intl.DateTimeFormat`: an instant is read back as the wall-clock fields a person sees, and a
// wall time is resolved to the instant the local zone has for it (a civil time skipped by a DST gap does not exist, so
// that day's run is skipped rather than firing at a different hour).

import { compile } from "@earendil-works/pi-schema";
import { type Schedule, ScheduleSchema } from "./contract.ts";

const isSchedule = compile(ScheduleSchema).check;

/** The largest day offset `nextRunAt` searches: a week covers every weekly choice, one more day covers the edge. */
const SEARCH_DAYS = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The wall-clock fields of an instant in the local zone. */
type LocalFields = { year: number; month: number; day: number; hour: number; minute: number; second: number };

/** A formatter for the zone the process runs in; a new default zone (`TZ`) applies to the next call. */
function localFormatter(): Intl.DateTimeFormat {
	return new Intl.DateTimeFormat("en-US", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	});
}

/** The local wall-clock fields of `instant`. */
function fieldsOf(formatter: Intl.DateTimeFormat, instant: number): LocalFields {
	const parts = formatter.formatToParts(new Date(instant));
	const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
	return {
		year: read("year"),
		month: read("month"),
		day: read("day"),
		hour: read("hour"),
		minute: read("minute"),
		second: read("second"),
	};
}

/** The offset, in ms, the local zone has at `instant` (`local - utc`). */
function offsetAt(formatter: Intl.DateTimeFormat, instant: number): number {
	const fields = fieldsOf(formatter, instant);
	return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second) - instant;
}

/**
 * The instant at which the local clock reads `year-month-day hour:minute`. In a DST overlap both instants read the
 * same wall time and the earlier one wins; in a gap the result reads another time (see `nextRunAt`).
 */
function instantOf(formatter: Intl.DateTimeFormat, fields: Omit<LocalFields, "second">): number {
	const guess = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
	const candidate = guess - offsetAt(formatter, guess);
	const settled = guess - offsetAt(formatter, candidate);
	return settled;
}

/** A schedule that names a time of day (everything but `interval`). */
type TimeOfDay = Exclude<Schedule, { kind: "interval" }>;

/** Whether the local calendar day holding `instant` is a day this schedule's time-of-day applies to. */
function dayMatches(schedule: TimeOfDay, weekday: number): boolean {
	switch (schedule.kind) {
		case "daily":
			return true;
		case "weekdays":
			return weekday >= 1 && weekday <= 5;
		case "weekly":
			return schedule.days.includes(weekday);
	}
}

/** `HH:MM` as the hour and minute it names. */
function clockOf(at: string): { hour: number; minute: number } {
	const [hour, minute] = at.split(":").map(Number);
	return { hour: hour!, minute: minute! };
}

/** The next time-of-day run strictly after `after`, searching a week and a day forward from the local day of `after`. */
function nextAtTimeOfDay(schedule: TimeOfDay, after: number, formatter: Intl.DateTimeFormat): number {
	const { hour, minute } = clockOf(schedule.at);
	const base = fieldsOf(formatter, after);
	// Calendar days from the date alone: no zone arithmetic, so month and year endings come out right.
	const firstDay = Date.UTC(base.year, base.month - 1, base.day);
	for (let offset = 0; offset <= SEARCH_DAYS; offset++) {
		const day = new Date(firstDay + offset * DAY_MS);
		const year = day.getUTCFullYear();
		const month = day.getUTCMonth() + 1;
		const date = day.getUTCDate();
		if (!dayMatches(schedule, day.getUTCDay())) continue;
		const candidate = instantOf(formatter, { year, month, day: date, hour, minute });
		if (candidate <= after) continue;
		// A wall time a DST gap skipped has no instant: `instantOf` lands on another time, and the day does not run.
		const settled = fieldsOf(formatter, candidate);
		if (
			settled.year !== year ||
			settled.month !== month ||
			settled.day !== date ||
			settled.hour !== hour ||
			settled.minute !== minute
		)
			continue;
		return candidate;
	}
	// Every day of a week matches at least one of the four kinds; a longer gap means the system clock is unusable.
	throw new Error(`no next run within ${SEARCH_DAYS} days`);
}

/**
 * The first firing strictly after `after` (ms since the epoch), in the process's local time zone. `interval` schedules
 * align to a fixed grid from the epoch, so two schedulers compute the same times.
 */
export function nextRunAt(schedule: Schedule, after: number): number {
	if (schedule.kind === "interval") {
		const step = schedule.everyMinutes * 60_000;
		return (Math.floor(after / step) + 1) * step;
	}
	return nextAtTimeOfDay(schedule, after, localFormatter());
}

/** A schedule input's meaning, or why it is not one. */
export type ParsedSchedule =
	| { readonly ok: true; readonly value: Schedule }
	| { readonly ok: false; readonly error: string };

/**
 * Reads a schedule a caller supplied (a tool's arguments, a stored row): its schema, with a weekly schedule's days
 * deduplicated and in week order, as `nextRunAt` and the UI read them.
 */
export function parseSchedule(value: unknown): ParsedSchedule {
	if (!isSchedule(value))
		return { ok: false, error: "a schedule is daily, weekdays or weekly at HH:MM, or an interval" };
	if (value.kind === "weekly")
		return { ok: true, value: { ...value, days: [...new Set(value.days)].sort((a, b) => a - b) } };
	return { ok: true, value };
}
