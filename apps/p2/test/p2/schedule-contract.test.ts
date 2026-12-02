// The schedule plugin's contracts: a task validates only when its name, prompt and owner are all there, the four
// schedule kinds check their own fields, and the two remotes declare the names and versions their consumers bind.

import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import {
	ScheduledTaskSchema,
	ScheduledTasks,
	ScheduleRun,
	ScheduleSchema,
	ScheduleService,
} from "../../plugins/schedule/contract.ts";

const isTask = compile(ScheduledTaskSchema).check;
const task = (patch: Record<string, unknown> = {}) => ({
	id: "a",
	name: "Weekly report",
	prompt: "Summarize the week",
	session: "6f0f5b9e-1c1d-4e0f-9a2b-3c4d5e6f7a8b",
	manager: "manager",
	schedule: { kind: "daily", at: "08:00" },
	enabled: true,
	createdAt: 1_796_000_000_000,
	nextRunAt: 1_796_100_000_000,
	...patch,
});

test("a stored task validates with and without its run outcome", () => {
	assert(isTask(task()));
	assert(isTask(task({ lastRunAt: 1, lastStatus: "failed", lastError: "manager archived" })));
	assert(!isTask(task({ prompt: "" })));
	assert(!isTask(task({ schedule: { kind: "daily", at: "8:00" } })));
	assert(!isTask(task({ lastStatus: "unknown" })));
});

test("the schedule union takes the four kinds and refuses malformed ones", () => {
	const isSchedule = compile(ScheduleSchema).check;
	for (const schedule of [
		{ kind: "daily", at: "00:00" },
		{ kind: "weekdays", at: "23:59" },
		{ kind: "weekly", days: [0, 6], at: "12:00" },
		{ kind: "interval", everyMinutes: 15 },
	])
		assert(isSchedule(schedule), JSON.stringify(schedule));
	assert(!isSchedule({ kind: "weekly", days: [], at: "12:00" }));
	assert(!isSchedule({ kind: "weekly", days: [7], at: "12:00" }));
	assert(!isSchedule({ kind: "interval", everyMinutes: 0 }));
	assert(!isSchedule({ kind: "monthly", at: "12:00" }));
});

test("the list schema is an array of tasks", () => {
	const isList = compile(ScheduledTasks).check;
	assert(isList([]));
	assert(isList([task()]));
	assert(!isList([{ id: "a" }]));
});

test("the two remotes are the names and versions their consumers declare", () => {
	// A worker's tool and the server's scheduler each declare their own copy: the name, version and fingerprint are what
	// make them bind, so a change here (without bumping the version) would be a contract mismatch at run time.
	assert.deepEqual(
		{ name: ScheduleService.name, version: ScheduleService.version, kind: ScheduleService.kind },
		{ name: "p2.schedule-service", version: 1, kind: "remote" },
	);
	assert.deepEqual(
		{ name: ScheduleRun.name, version: ScheduleRun.version, kind: ScheduleRun.kind },
		{ name: "p2.schedule-run", version: 1, kind: "remote" },
	);
});
