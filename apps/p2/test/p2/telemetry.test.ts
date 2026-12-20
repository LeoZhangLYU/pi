// Host telemetry: by default the server records its own work into `<data>/telemetry.sqlite` and ingests what the
// session worker sends (Durable's spans and provider requests, stamped with the session host); `P2_TELEMETRY=off`
// records nothing and opens no store.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { openTelemetryStore, type SqliteTelemetryStore } from "@earendil-works/chord/telemetry-sqlite/node";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import type { StoredSpan } from "@earendil-works/pi-telemetry";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Session } from "../../src/runtime/chord.ts";
import { telemetryStore } from "../../src/runtime/host-dirs.ts";
import { type Fixture, holdIn, poll, startFixture, until } from "./helpers.ts";

const answerText = (view: ConversationView | null | undefined): string => {
	const message = (view?.entries ?? [])
		.flatMap((entry) => {
			const candidate = entry.model?.[0];
			return candidate?.role === "assistant" ? [candidate as AssistantMessage] : [];
		})
		.at(-1);
	return message?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "";
};

/** Every stored span of the store's newest traces. */
async function spansOf(store: SqliteTelemetryStore): Promise<StoredSpan[]> {
	const { traces } = await store.findTraces({ limit: 100 });
	return traces.flatMap((trace) => [...trace.spans]);
}

/** Starts a fixture, holds a session and sends one message; returns the fixture, session id and a store reader. */
async function converse(): Promise<{ fixture: Fixture; sessionId: string; store: SqliteTelemetryStore }> {
	const fixture = await startFixture({ idleMs: 1500 });
	const store = await openTelemetryStore(telemetryStore(fixture.dataDir));
	const browser = fixture.browser();
	const sessions = await holdIn(browser, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "telemetry" }, BACKGROUND_CONTEXT);
	const chat = await holdIn(browser, Chat, { session: session.id, conversation: 1 }, "participant");
	await chat.send({ text: "hello", requestId: "r1" }, BACKGROUND_CONTEXT);
	await until(chat.view, (value) => answerText(value) === "Echo: hello");
	return { fixture, sessionId: session.id, store };
}

describe("host telemetry", () => {
	it("records the session worker's spans stamped with its session host, and the server's own", async () => {
		const { fixture, sessionId, store } = await converse();
		try {
			const workerHost = Session({ id: sessionId }).key;
			await poll(
				async () => {
					const spans = await spansOf(store);
					return (
						spans.some((span) => span.name === "pi.ai.request" && span.attributes["chord.host"] === workerHost) &&
						spans.some(
							(span) => span.name === "pi.durable.phase" && span.attributes["chord.host"] === workerHost,
						) &&
						spans.some(
							(span) => span.name === "pi.durable.submit" && span.attributes["chord.host"] === workerHost,
						)
					);
				},
				20_000,
				"worker spans in the telemetry store",
			);
			const spans = await spansOf(store);
			const server = spans.filter((span) => span.attributes["chord.host"] === "server");
			assert.ok(server.length > 0, "the server's own spans are stored with chord.host server");
			assert.ok(
				spans.some((span) => span.name === "chord.method" && span.attributes["chord.host"] === "server"),
				"the server's method span is stored",
			);
			await fixture.server.close();
			// Closing the server drained the worker's and the store's partial metric intervals; the reader still reads.
			for (const name of ["pi.ai.request.duration", "pi.durable.phase.duration", "chord.commit.duration"]) {
				const metrics = await store.findMetrics({ name });
				assert.ok(metrics.length > 0 && metrics.some((metric) => metric.count > 0), `${name} recorded`);
			}
		} finally {
			await store.close().catch(() => {});
			await fixture.close();
		}
	});

	it("records nothing with P2_TELEMETRY=off", async () => {
		const previous = process.env.P2_TELEMETRY;
		process.env.P2_TELEMETRY = "off";
		let fixture: Fixture | undefined;
		try {
			fixture = await startFixture();
			const browser = fixture.browser();
			const sessions = await holdIn(browser, Sessions, {}, "owner");
			const session = await sessions.create({ cwd: fixture.workspace, title: "quiet" }, BACKGROUND_CONTEXT);
			const chat = await holdIn(browser, Chat, { session: session.id, conversation: 1 }, "participant");
			await chat.send({ text: "hello", requestId: "r1" }, BACKGROUND_CONTEXT);
			await until(chat.view, (value) => answerText(value) === "Echo: hello");
			assert.equal(existsSync(telemetryStore(fixture.dataDir)), false);
		} finally {
			await fixture?.close();
			if (previous === undefined) delete process.env.P2_TELEMETRY;
			else process.env.P2_TELEMETRY = previous;
		}
	});
});
