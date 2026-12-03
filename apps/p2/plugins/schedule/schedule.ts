// When a task runs next (the server's local time, no third-party library) and what a schedule input means. Everything
// here is pure: the scheduler's clock is injected as `after`, so tests pin time without waiting.
//
// Local time comes from `Intl.DateTimeFormat`: an instant is read back as the wall-clock fields a person sees, and a
// wall time is resolved to the instant the local zone has for it (a civil time skipped by a DST gap does not exist, so
// that day's run is skipped rather than firing at a different hour; a wall time the clock passes twice runs once, at
// its first instant).

import { compile } from "@earendil-works/pi-schema";
import { type Schedule, ScheduleSchema } from "./contract.ts";

const isSchedule = compile(ScheduleSchema).check;

/** The largest day offset `nextRunAt` searches: one skipped week (a DST gap) still finds the week after it. */
const SEARCH_DAYS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The wall-clock fields of an instant in the local zone. */
type LocalFields = { year: number; month: number; day: number; hour: number; minute: number; second: number };

/** A formatter for `timeZone`, or the zone the process runs in (a new `TZ` applies to the next call). */
function localFormatter(timeZone?: string): Intl.DateTimeFormat {
	return new Intl.DateTimeFormat("en-US", {
		...(timeZone === undefined ? {} : { timeZone }),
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

/** Whether the local clock reads exactly `fields` at `instant`. */
function readsWallTime(formatter: Intl.DateTimeFormat, instant: number, fields: Omit<LocalFields, "second">): boolean {
	const settled = fieldsOf(formatter, instant);
	return (
		settled.year === fields.year &&
		settled.month === fields.month &&
		settled.day === fields.day &&
		settled.hour === fields.hour &&
		settled.minute === fields.minute
	);
}

/**
 * Every instant at which the local clock reads `year-month-day hour:minute`, earliest first: none in a DST gap (the
 * civil time does not exist), two in an overlap (the clock falls back over it). The offsets a day before and after the
 * guess are both tried, since the offset at the guessed instant is not necessarily the one that applies after it.
 */
function instantsOf(formatter: Intl.DateTimeFormat, fields: Omit<LocalFields, "second">): number[] {
	const guess = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
	const offsets = [offsetAt(formatter, guess - DAY_MS), offsetAt(formatter, guess + DAY_MS)];
	return [...new Set(offsets.map((offset) => guess - offset))]
		.filter((instant) => readsWallTime(formatter, instant, fields))
		.sort((a, b) => a - b);
}

/** A schedule that names a time of day (everything but `interval`). */
type TimeOfDay = Exclude<Schedule, { kind: "interval" }>;

/** A local calendar day, without a time of day. */
type LocalDay = Pick<LocalFields, "year" | "month" | "day">;

/** Whether the local calendar day `day` is one this schedule's time-of-day applies to. */
function dayMatches(schedule: TimeOfDay, day: LocalDay): boolean {
	const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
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

/**
 * The next time-of-day run strictly after `after`, searching forward from the local day holding `after`. A day whose
 * time falls in a DST gap does not run; the search reaches the following week (`SEARCH_DAYS`).
 */
function nextAtTimeOfDay(schedule: TimeOfDay, after: number, formatter: Intl.DateTimeFormat): number {
	const { hour, minute } = clockOf(schedule.at);
	const base = fieldsOf(formatter, after);
	// Calendar days from the date alone: no zone arithmetic, so month and year endings come out right.
	const firstDay = Date.UTC(base.year, base.month - 1, base.day);
	for (let offset = 0; offset <= SEARCH_DAYS; offset++) {
		const counted = new Date(firstDay + offset * DAY_MS);
		const day = { year: counted.getUTCFullYear(), month: counted.getUTCMonth() + 1, day: counted.getUTCDate() };
		if (!dayMatches(schedule, day)) continue;
		// A day runs once, at the first instant its wall time reads: in a DST overlap the earlier one, so a task that
		// already fired does not fire again when the clock falls back over the hour.
		const [first] = instantsOf(formatter, { ...day, hour, minute });
		if (first !== undefined && first > after) return first;
	}
	throw new Error(`no next run within ${SEARCH_DAYS} days`);
}

/**
 * The first firing strictly after `after` (ms since the epoch), in the process's local time zone, or in `timeZone`
 * (an IANA name) when given — the tests use it to pin zones. `interval` schedules align to a fixed grid from the
 * epoch, so two schedulers compute the same times.
 */
export function nextRunAt(schedule: Schedule, after: number, timeZone?: string): number {
	if (schedule.kind === "interval") {
		const step = schedule.everyMinutes * 60_000;
		return (Math.floor(after / step) + 1) * step;
	}
	return nextAtTimeOfDay(schedule, after, localFormatter(timeZone));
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

/** The weekday abbreviations a schedule's days print as, `Sun` first as `Date#getDay` numbers them. */
export const WEEKDAY_NAMES: readonly string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A schedule in the words the agent's reply and the settings list use: "daily 08:00", "every 30 min". */
export function describeSchedule(schedule: Schedule): string {
	switch (schedule.kind) {
		case "daily":
			return `daily ${schedule.at}`;
		case "weekdays":
			return `weekdays ${schedule.at}`;
		case "weekly":
			return `weekly ${schedule.days.map((day) => WEEKDAY_NAMES[day]).join(",")} ${schedule.at}`;
		case "interval":
			return `every ${schedule.everyMinutes} min`;
	}
}

/**
 * The schedule the tool's primitive arguments mean. `every` picks the kind and takes only that kind's fields: `day` and
 * `weekdays` take `at` (`HH:MM`, 09:00 when unnamed), `weekday:MON,THU` takes `at`, and `interval` takes `everyMinutes`
 * and no `at`. A field the kind does not take is an error, never silently dropped.
 */
export function parseEvery(every: string, at: string | undefined, everyMinutes: number | undefined): ParsedSchedule {
	const clock = at ?? "09:00";
	const unknownEvery = () =>
		({
			ok: false,
			error: `every is "day", "weekdays", "weekday:MON,THU" (day names) or "interval".`,
		}) as const;
	const unexpected = (field: string, kind: string) =>
		({ ok: false, error: `${field} does not go with every "${kind}".` }) as const;
	const named = every.toLowerCase().startsWith("weekday:")
		? every
				.slice("weekday:".length)
				.split(",")
				.map((name) => WEEKDAY_NAMES.findIndex((known) => known.toUpperCase() === name.trim().toUpperCase()))
		: undefined;
	let value: unknown;
	if (every === "day" || every === "weekdays") {
		if (everyMinutes !== undefined) return unexpected("everyMinutes", every);
		value = { kind: every === "day" ? "daily" : "weekdays", at: clock };
	} else if (named !== undefined) {
		if (everyMinutes !== undefined) return unexpected("everyMinutes", every);
		if (named.some((day) => day < 0)) return unknownEvery();
		value = { kind: "weekly", days: named, at: clock };
	} else if (every === "interval") {
		if (at !== undefined) return unexpected("at", every);
		if (everyMinutes === undefined) return { ok: false, error: 'every "interval" needs everyMinutes.' };
		value = { kind: "interval", everyMinutes };
	} else return unknownEvery();
	return parseSchedule(value);
}
