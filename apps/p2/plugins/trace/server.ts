import { readFile, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { arr, compile, num, obj, str } from "@earendil-works/pi-schema";
import { contribute, defineFacet, forbidden, isOwner, signalOf } from "@p2/app/v1";
import { processLogs, telemetryStore } from "@p2/app/v1/node";
import { privateWrite, Server } from "@p2/app/v1/server";
import { type Health, Monitor } from "./monitor.ts";
import { UsageLedger } from "./usage.ts";

const isStarts = compile(arr(num(), { maxItems: 128 })).check;
const isManifest = compile(obj({ sha: str({ pattern: "^[a-f0-9]{7,40}$" }) }, { open: true })).check;
const hour = 3600000;

export default defineFacet((host) => {
	let starts: number[] | undefined;
	let ledger: UsageLedger | undefined;
	const usage = (directory: string) => {
		ledger ??= new UsageLedger(directory);
		return ledger;
	};
	contribute(host, "p2.operations-sampling", (self) => {
		const server = self.get(Server, {});
		self.onLive(async (ctx) => {
			if (process.env.P2_TELEMETRY === "off") {
				await privateWrite(join(server.info.value.dataDir, "operations-coverage"), "off");
				return;
			}
			const signal = signalOf(ctx);
			while (!signal.aborted) {
				try {
					await sleep(15 * 60000, undefined, { signal });
				} catch (e) {
					if (signal.aborted) return;
					throw e;
				}
				await usage(server.info.value.dataDir).refresh();
			}
		});
	});
	contribute(host, "p2.operations-starts", (self) => {
		const server = self.get(Server, {});
		self.onLive(async () => {
			const path = join(server.info.value.dataDir, "operations-starts.json");
			try {
				const value: unknown = JSON.parse(
					await readFile(path, "utf8").catch((e: unknown) => {
						if (e instanceof Error && "code" in e && e.code === "ENOENT") return "[]";
						throw e;
					}),
				);
				if (!isStarts(value)) throw new Error("invalid start history");
				const current = Math.floor(performance.timeOrigin);
				starts = [...value.filter((at) => at > current - hour && at < current).slice(-127), current];
				await privateWrite(path, JSON.stringify(starts));
			} catch {
				starts = undefined;
				processLogs.append("operations", "error", "无法记录启动时间");
			}
		});
	});
	host.serve(Monitor, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owners only");
		const server = self.get(Server, {});
		return {
			variant: "owner",
			members: {
				snapshot: async () => {
					const { app, dataDir } = server.info.value;
					const now = Date.now();
					const cpu = process.cpuUsage();
					const uptime = process.uptime();
					const health: Health = {
						at: now,
						uptime,
						cpu: (cpu.user + cpu.system) / Math.max(1, uptime * 10000),
						rss: process.memoryUsage.rss(),
					};
					if (starts) health.starts = starts.filter((at) => at > now - hour).length;
					try {
						const raw: unknown = JSON.parse(await readFile(join(app, "../../release.json"), "utf8"));
						if (isManifest(raw)) health.version = raw.sha;
					} catch {
						/* 本地运行没有发布清单。 */
					}
					try {
						const disk = await statfs(dataDir);
						health.disk = disk.bavail * disk.bsize;
					} catch {
						/* 移动设备可能不支持 statfs。 */
					}
					if (process.env.P2_TELEMETRY !== "off")
						try {
							health.database = (await stat(telemetryStore(dataDir))).size;
						} catch {
							/* 不把缺失的遥测文件当成零字节。 */
						}
					return health;
				},
				usage: (args, ctx) => usage(server.info.value.dataDir).usage(args, signalOf(ctx)),
			},
		};
	});
});
