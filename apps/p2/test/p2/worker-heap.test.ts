// A session worker runs with its own old-space cap: an overgrown one crashes recoverably (Chord restarts it for its
// holders) instead of taking the host down with it. `P2_WORKER_HEAP_MB` overrides the default.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Hosts } from "../../src/runtime/server.ts";
import { type Fixture, holdIn, startFixture, until } from "./helpers.ts";

/** The command line of the session's running worker, once one runs. */
async function workerArgv(fixture: Fixture, session: string): Promise<string[]> {
	const hosts = fixture.server.host.hold(Hosts, {}, BACKGROUND_CONTEXT);
	try {
		const workers = await until(hosts.workers, (value) => Boolean(value?.[session]?.running && value[session]?.pid));
		const pid = workers[session]!.pid!;
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
	} finally {
		hosts.release();
	}
}

test("a session worker runs with the default heap cap", { skip: process.platform !== "linux" }, async (t) => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const session = (
		await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT)
	).id;
	const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
	t.after(() => chat.release());
	const argv = await workerArgv(fixture, session);
	assert.ok(
		argv.includes("--max-old-space-size=512"),
		`the worker's command line should carry the cap: ${argv.join(" ")}`,
	);
});

test("the option overrides the heap cap", { skip: process.platform !== "linux" }, async (t) => {
	const fixture = await startFixture({ workerHeapMb: 256 });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const session = (
		await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd: fixture.workspace }, BACKGROUND_CONTEXT)
	).id;
	const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
	t.after(() => chat.release());
	const argv = await workerArgv(fixture, session);
	assert.ok(
		argv.includes("--max-old-space-size=256"),
		`the worker's command line should carry the cap: ${argv.join(" ")}`,
	);
});
