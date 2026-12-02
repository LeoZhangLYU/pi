// `nextRunAt` against a fixed local zone (Asia/Shanghai, UTC+8, no DST): daily across midnight, weekdays skipping the
// weekend, weekly advancing across the week, and intervals on a fixed grid. Each expectation is written as an ISO
// instant in the zone, so the test reads like a calendar. One test moves the zone to America/New_York for DST.

import assert from "node:assert/strict";
import { test } from "node:test";
import { nextRunAt, parseSchedule } from "../../plugins/schedule/schedule.ts";

// This file's process runs in one zone. The module reads it per call (its formatter is built then), not at load, so
// setting it here is enough; the DST test moves it and restores it.
process.env.TZ = "Asia/Shanghai";

/** A wall time in the pinned zone, as ms since the epoch. */
const at = (iso: string): number => new Date(iso).getTime();

const MINUTE = 60_000;

test("daily fires at the same local time tomorrow once today's has passed", () => {
	const schedule = { kind: "daily" as const, at: "08:00" };
	assert.equal(nextRunAt(schedule, at("2026-12-02T00:00:00+08:00")), at("2026-12-02T08:00:00+08:00"));
	assert.equal(nextRunAt(schedule, at("2026-12-02T09:00:00+08:00")), at("2026-12-03T08:00:00+08:00"));
});

test("daily crossing a month and a year ending", () => {
	const schedule = { kind: "daily" as const, at: "08:00" };
	assert.equal(nextRunAt(schedule, at("2026-12-31T09:00:00+08:00")), at("2027-01-01T08:00:00+08:00"));
});

test("a run exactly at the trigger point moves to the next one, never the same instant", () => {
	const schedule = { kind: "daily" as const, at: "08:00" };
	const run = at("2026-12-02T08:00:00+08:00");
	assert.equal(nextRunAt(schedule, run), at("2026-12-03T08:00:00+08:00"));
	assert.ok(nextRunAt(schedule, run) > run);
});

test("weekdays skips Saturday and Sunday", () => {
	const schedule = { kind: "weekdays" as const, at: "08:00" };
	// 2026-12-04 is a Friday: after Friday's run comes Monday's.
	assert.equal(nextRunAt(schedule, at("2026-12-04T09:00:00+08:00")), at("2026-12-07T08:00:00+08:00"));
	// From Saturday morning, Monday is still next.
	assert.equal(nextRunAt(schedule, at("2026-12-05T00:00:00+08:00")), at("2026-12-07T08:00:00+08:00"));
});

test("weekly advances through the chosen days, and wraps to next week", () => {
	const schedule = { kind: "weekly" as const, days: [1, 3], at: "08:00" }; // Monday, Wednesday
	// 2026-12-07 is a Monday; 12-09 a Wednesday.
	assert.equal(nextRunAt(schedule, at("2026-12-07T09:00:00+08:00")), at("2026-12-09T08:00:00+08:00"));
	assert.equal(nextRunAt(schedule, at("2026-12-09T09:00:00+08:00")), at("2026-12-14T08:00:00+08:00"));
});

test("weekly with several days still fires once per chosen day", () => {
	const schedule = { kind: "weekly" as const, days: [0, 6], at: "20:00" }; // Sunday, Saturday
	// 2026-12-05 is a Saturday.
	assert.equal(nextRunAt(schedule, at("2026-12-05T21:00:00+08:00")), at("2026-12-06T20:00:00+08:00"));
});

test("interval aligns to a fixed grid from the epoch", () => {
	const schedule = { kind: "interval" as const, everyMinutes: 30 };
	const grid = 30 * MINUTE;
	assert.equal(nextRunAt(schedule, 0), grid);
	assert.equal(nextRunAt(schedule, grid), 2 * grid);
	assert.equal(nextRunAt(schedule, grid + 1), 2 * grid);
	assert.equal(nextRunAt(schedule, 7 * grid + grid / 2), 8 * grid);
});

test("nextRunAt is strictly greater than after for every kind", () => {
	const schedules = [
		{ kind: "daily" as const, at: "08:00" },
		{ kind: "weekdays" as const, at: "08:00" },
		{ kind: "weekly" as const, days: [2], at: "12:30" },
		{ kind: "interval" as const, everyMinutes: 5 },
	];
	for (const schedule of schedules) {
		for (const after of [at("2026-12-02T08:00:00+08:00"), at("2026-12-02T08:00:00.001+08:00"), 0, 1])
			assert.ok(nextRunAt(schedule, after) > after, `${schedule.kind} after ${after}`);
	}
});

test("parseSchedule accepts the four kinds and refuses the rest", () => {
	assert.deepEqual(parseSchedule({ kind: "daily", at: "08:00" }), {
		ok: true,
		value: { kind: "daily", at: "08:00" },
	});
	assert.equal(parseSchedule({ kind: "daily", at: "24:00" }).ok, false);
	assert.equal(parseSchedule({ kind: "weekly", days: [], at: "08:00" }).ok, false);
	assert.equal(parseSchedule({ kind: "interval", everyMinutes: 0 }).ok, false);
	assert.equal(parseSchedule({ kind: "monthly", at: "08:00" }).ok, false);
	assert.equal(parseSchedule(undefined).ok, false);
});

test("parseSchedule deduplicates and orders a weekly schedule's days", () => {
	assert.deepEqual(parseSchedule({ kind: "weekly", days: [3, 1, 3], at: "08:00" }), {
		ok: true,
		value: { kind: "weekly", days: [1, 3], at: "08:00" },
	});
});

test("a DST gap skips that day's run; an overlap keeps the earlier instant", () => {
	const zone = process.env.TZ;
	process.env.TZ = "America/New_York";
	try {
		const daily = { kind: "daily" as const, at: "02:30" };
		// 2027-03-14, 02:30 does not exist (02:00 jumps to 03:00): the run moves to 03-15.
		assert.equal(nextRunAt(daily, at("2027-03-13T09:00:00-05:00")), at("2027-03-15T02:30:00-04:00"));
		// 2027-11-07, 01:30 happens twice; the first (EDT, -04:00) is the run, and the next is the following day: a
		// task fires once per local day, not again when the clock falls back over the same hour.
		const overlap = { kind: "daily" as const, at: "01:30" };
		assert.equal(nextRunAt(overlap, at("2027-11-06T09:00:00-04:00")), at("2027-11-07T01:30:00-04:00"));
		assert.equal(nextRunAt(overlap, at("2027-11-07T01:30:00-04:00")), at("2027-11-08T01:30:00-05:00"));
	} finally {
		process.env.TZ = zone;
	}
});
