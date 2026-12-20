// The hosts' telemetry (Chord's "The server is the one place telemetry is stored" and "Who a span was for"): the
// server records its own work in `<data>/telemetry.sqlite` and serves Chord's worker telemetry object
// (`telemetryIngestFacet`); each session worker records in memory and sends its batches over its link
// (`sendWorkerTelemetry`), and the server stamps every worker span with the session host's address (`chord.host`).
// With `P2_TELEMETRY=off` no host records: the server opens no store and serves no object, no worker keeps a recorder.
// A worker reads the variable from the environment it inherited from the server.

import { setTimeout as sleep } from "node:timers/promises";
import { privateDirectory, privateStore } from "@earendil-works/chord/app/files";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { telemetryIngestFacet } from "@earendil-works/chord/telemetry-ingest";
import { createSqliteTelemetry, type SqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import { type Facet, type Host, Session } from "./chord.ts";
import { telemetryStore } from "./host-dirs.ts";
import { isWorker, type P2Principal } from "./principals.ts";

/** Whether this process records telemetry: on unless `P2_TELEMETRY=off`. */
export const telemetryEnabled = (): boolean => process.env.P2_TELEMETRY !== "off";

/** The data directory's telemetry store open in the server process: its own recorder and the workers' ingest. */
export type ServerTelemetry = {
	readonly store: SqliteTelemetry;
	/** Stops recording, drains what is queued (spans of the last second, partial metric intervals), closes the file. */
	close(): Promise<void>;
};

/** How long the close waits for the store to drain: past it the server's own shutdown does not wait longer. */
const DRAIN_MS = 2_000;

/** Opens (and migrates) `<data>/telemetry.sqlite`, private beside the hosts' stores. */
export async function openTelemetry(dataDir: string): Promise<ServerTelemetry> {
	await privateDirectory(dataDir);
	await privateStore(telemetryStore(dataDir));
	const db = await openNodeSqliteDatabase(telemetryStore(dataDir));
	try {
		const store = await createSqliteTelemetry(db);
		return {
			store,
			close: async () => {
				const drained = store
					.close()
					.then(() => db.close())
					.catch((error: unknown) => console.error("p2 telemetry:", error));
				await Promise.race([drained, sleep(DRAIN_MS, undefined, { ref: false })]);
			},
		};
	} catch (error) {
		await db.close().catch(() => {});
		throw error;
	}
}

/** The server's worker telemetry object: each session worker's spans and metrics, stamped with its session host. */
export function telemetryFacet(host: Host, store: SqliteTelemetry): Facet {
	return telemetryIngestFacet<P2Principal>({
		target: store,
		workerHost: (principal) => (isWorker(principal) ? Session({ id: principal.session }).key : undefined),
		principalAttributes: (principal) => host.principalAttributes(principal, BACKGROUND_CONTEXT),
	});
}
