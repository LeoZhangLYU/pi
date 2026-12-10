// A server close with a call that never settles (a plugin's routine that ignores its scope): the host's `closeTimeout`
// bounds the drain, so the close stays inside the process's deadline instead of waiting Chord's 30 s default — which
// outlasts the deadline and turned stops into FAILUREs.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, defineFacet, local, whenLive } from "@p2/app/v1";
import { startFixture } from "./helpers.ts";

/** A contract nothing else serves: the probe object's only purpose is its never-settling `onLive`. */
const Probe = local("p2.test-close-probe", { version: 1, params: {}, members: {} });

const stuck = defineFacet((host) => {
	host.serve(Probe, (_params, self) => {
		self.onLive(() => new Promise<void>(() => {}));
		return {};
	});
});

describe("a server close with a call that never settles", () => {
	it("ends at the host's close timeout, not at Chord's 30 s default", { timeout: 90_000 }, async () => {
		const fixture = await startFixture({ facets: [{ name: "@p2/test-close-probe", facet: stuck }] });
		try {
			await whenLive(fixture.server.host.hold(Probe, {}, BACKGROUND_CONTEXT));
			const started = Date.now();
			const closing = fixture.close();
			const outcome = await Promise.race([closing.then(() => "closed"), sleep(9_000).then(() => "hung")]);
			assert.equal(outcome, "closed", `the close outlasted its own bound (${Date.now() - started} ms so far)`);
		} finally {
			await fixture.close().catch(() => {});
		}
	});
});
