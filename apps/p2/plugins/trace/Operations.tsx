import { type Context, liveIn } from "@p2/app/v1";
import {
	closeLayers,
	openLayer,
	Sheet,
	setMultiSidebarOpen,
	useMessages,
	useNavigation,
	useObject,
	useOwner,
	useReadable,
	useRoute,
	useSheet,
	useStatus,
} from "@p2/app/v1/web";
import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { Sessions } from "../sessions/contract.ts";
import { SessionStatus } from "../status/contract.ts";
import { type Child, roleOfChild, Subagents, TeamWork, teamRows } from "../subagents/contract.ts";
import { WechatHealth } from "../wechat/contract.ts";
import { warnings } from "./alerts.ts";
import { labels } from "./labels.ts";
import { metrics } from "./metrics.ts";
import { Monitor, type Report } from "./monitor.ts";
import { type Snapshot, TeamPulse } from "./operations.ts";
import { QuestBoard } from "./QuestBoard.tsx";
import { useSample } from "./use-sample.ts";
import "./operations.css";

const name = "operations";
function show() {
	openLayer({ kind: "sheet", name });
}
export function TeamButton() {
	const { t } = useMessages(labels);
	return useOwner() ? (
		<button
			type="button"
			className="foot-button"
			onClick={() => {
				if (!window.matchMedia("(min-width: 1280px)").matches) setMultiSidebarOpen("team", false);
				show();
			}}
		>
			{t("title")}
		</button>
	) : null;
}
export function OperationsButton() {
	const { t } = useMessages(labels);
	return useOwner() ? (
		<button type="button" className="foot-button" data-testid="operations-open" onClick={show}>
			{t("title")}
		</button>
	) : null;
}

export function useReport(range: "recent" | "day" | "week" | "month" | undefined, session?: string) {
	const ref = liveIn(useObject(Monitor, range ? {} : undefined), "owner");
	const read = useMemo(
		() =>
			ref && range
				? (ctx: Context) =>
						ref.usage({ range, zone: -new Date().getTimezoneOffset(), ...(session ? { session } : {}) }, ctx)
				: undefined,
		[ref, range, session],
	);
	return useSample<Report>(read, range === "recent" ? 30000 : 120000);
}

const budgetKey = "p2.operations-token-budget";
export function OperationsHost() {
	const { t } = useMessages(metrics);
	const strings = useMessages(labels);
	const title = strings.t("title");
	const teamLabel = strings.t("team");
	const noSession = strings.t("noSession");
	const sheet = useSheet(name);
	const route = useRoute();
	const nav = useNavigation();
	const [budget, changeBudget] = useState(() => {
		try {
			return localStorage.getItem(budgetKey) ?? "";
		} catch {
			return "";
		}
	});
	const tab = sheet?.locator ?? "team";
	const detail = Number(/^member:([1-9]\d*)$/.exec(tab)?.[1]);
	const monitor = liveIn(useObject(Monitor, {}), "owner");
	const health = useSample(monitor?.snapshot, 30000);
	const bot = useSample(liveIn(useObject(WechatHealth, {}), "owner")?.snapshot, 30000);
	const recent = useReport("recent");
	const daily = useReport(Number(budget) > 0 ? "day" : undefined);
	const statuses = useReadable(liveIn(useObject(SessionStatus, {}), "reader")?.statuses);
	const state = Object.values(statuses ?? {});
	const workers = state.filter((s) => s.error).length;
	const session = route.session;
	const active = session && statuses?.[session]?.busy.length;
	const teamRef = useObject(TeamPulse, session && (active || sheet) ? { session } : undefined);
	const useStatusValue = useStatus(teamRef);
	const team = useSample(liveIn(teamRef, "owner")?.snapshot, sheet ? 3000 : 30000);
	const alerts = warnings({
		health: health === "failed" ? undefined : health,
		bot: bot === "failed" ? undefined : bot,
		team: team === "failed" ? undefined : team,
		recent: recent === "failed" ? undefined : recent,
		workers,
		overBudget: !!daily && daily !== "failed" && daily.state === "ready" && tokens(daily.total) >= Number(budget),
	});
	const select = (locator: string) => openLayer({ kind: "sheet", name, locator });
	const fallback = (value: unknown) => (value === undefined ? t("loading") : t("unavailable"));
	const timestamp = (at?: number) => (at ? new Date(at).toLocaleString() : "—");
	const size = (bytes?: number) =>
		bytes === undefined ? "—" : `${(bytes / 1024 ** 2).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;
	const back = () => void nav.close((r) => ({ ...r, layers: r.layers.slice(0, -1) }));
	return (
		<>
			{alerts.length > 0 && (
				<button
					type="button"
					className="ops-warning"
					aria-live="polite"
					title={alerts.map((a) => t(a)).join(" · ")}
					onClick={() => select("health")}
				>
					{t("alerts")} {alerts.length}
				</button>
			)}
			{sheet && (
				<Sheet
					className="ops"
					title={title}
					testId={name}
					onClose={closeLayers}
					onBack={route.layers.length > 1 ? back : undefined}
				>
					<div className="ops-tabs">
						{(["team", "health", "usage", "quests"] as const).map((key) => (
							<button
								key={key}
								type="button"
								data-tab={key}
								aria-pressed={tab === key}
								onClick={() => {
									if (tab !== key) select(key);
								}}
							>
								{key === "team" ? teamLabel : key === "quests" ? "Quest" : t(key)}
							</button>
						))}
					</div>
					{session && Number.isSafeInteger(detail) ? (
						<Activity key={`${session}:${detail}`} session={session} conversation={detail} />
					) : tab === "health" ? (
						<>
							<h3>{t("alerts")}</h3>
							{alerts.length ? (
								alerts.map((a) => (
									<p className="ops-warning" key={a}>
										{t(a)}
									</p>
								))
							) : (
								<small>{t("noAlerts")}</small>
							)}
							<h3>{t("overview")}</h3>
							{statuses ? (
								<Facts
									rows={[
										[t("active"), state.filter((s) => s.running).length],
										[t("busy"), state.reduce((n, s) => n + s.busy.length, 0)],
										[t("tasks"), state.reduce((n, s) => n + s.tasks, 0)],
										[t("workers"), workers],
									]}
								/>
							) : (
								fallback(statuses)
							)}
							<WorkerList />
							<h3>{t("local")}</h3>
							{team && team !== "failed" ? (
								<Facts
									rows={[
										[t("queue"), team.rows.reduce((n, r) => n + r.queued, 0)],
										[t("busy"), team.rows.filter((r) => r.running).length],
										[t("failed"), team.rows.filter((r) => r.failure).length],
										[t("fallback"), team.rows.filter((r) => r.fallback).length],
										[t("finalize"), team.rows.filter((r) => r.finalize).length],
									]}
								/>
							) : session ? (
								fallback(team)
							) : (
								"—"
							)}
							<h3>{t("wechat")}</h3>
							{bot && bot !== "failed" ? (
								bot.configured ? (
									<Facts
										rows={[
											[t("lastPoll"), timestamp(bot.lastPoll)],
											[t("inbound"), timestamp(bot.lastInbound)],
											[t("outbound"), timestamp(bot.lastAccepted)],
											[t("pending"), bot.pending ?? "—"],
											[t("retry"), bot.attempts ?? "—"],
										]}
									/>
								) : (
									t("unconfigured")
								)
							) : (
								fallback(bot)
							)}
							<h3>{t("recent")}</h3>
							{recent && recent !== "failed" ? (
								recent.state === "ready" ? (
									<>
										<SummaryFacts value={recent.total} />
										{recent.partial && <small>{t("partial")}</small>}
									</>
								) : (
									t(recent.state === "off" ? "off" : "unavailable")
								)
							) : (
								fallback(recent)
							)}
							<h3>{t("service")}</h3>
							{health && health !== "failed" ? (
								<>
									<Facts
										rows={[
											[t("version"), health.version ?? "—"],
											[t("uptime"), duration(health.uptime * 1000)],
											[t("startCount"), health.starts ?? "—"],
											[t("cpu"), `${health.cpu.toFixed(1)}%`],
											["RSS", size(health.rss)],
											[t("free"), size(health.disk)],
											[t("db"), size(health.database)],
										]}
									/>
									<small>
										{t("asOf")} {timestamp(health.at)}
									</small>
								</>
							) : (
								fallback(health)
							)}
							<label>
								{t("budget")}
								<input
									className="input"
									type="number"
									min="1"
									placeholder={t("unlimited")}
									value={budget}
									onChange={(e) => {
										changeBudget(e.target.value);
										try {
											localStorage.setItem(budgetKey, e.target.value);
										} catch {
											/* 存储受限时仅保留当前页面的预算。 */
										}
									}}
								/>
							</label>
						</>
					) : tab === "usage" ? (
						<Usage key={session} session={session} team={team === "failed" ? undefined : team} />
					) : session && tab === "quests" ? (
						<QuestBoard key={session} session={session} />
					) : session ? (
						<Team key={session} session={session} pulse={team} status={useStatusValue} />
					) : (
						<p className="empty-note">{noSession}</p>
					)}
				</Sheet>
			)}
		</>
	);
}

function WorkerList() {
	const { t } = useMessages(metrics);
	const sessions = useReadable(liveIn(useObject(Sessions, {}), "owner")?.sessions);
	const statuses = useReadable(liveIn(useObject(SessionStatus, {}), "reader")?.statuses);
	if (!sessions || !statuses) return null;
	const visible = sessions.filter((s) => statuses[s.id]?.running || statuses[s.id]?.error);
	if (!visible.length) return null;
	return (
		<details data-testid="ops-workers">
			<summary>
				{t("name")} ({visible.length})
			</summary>
			{visible.map((s) => {
				const row = statuses[s.id]!;
				return (
					<div className="ops-node" key={s.id}>
						<span>{s.title || s.id.slice(0, 8)}</span>
						<small>
							{row.error ? t("workerError") : `${t("tasks")} ${row.tasks} · ${t("busy")} ${row.busy.length}`}
						</small>
					</div>
				);
			})}
		</details>
	);
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
	return (
		<dl className="ops-facts">
			{rows.map(([k, v]) => (
				<div key={k}>
					<dt>{k}</dt>
					<dd>{v}</dd>
				</div>
			))}
		</dl>
	);
}

export function tokens(s: Report["total"]) {
	return s.input + s.output + s.read + s.write;
}
export function SummaryFacts({ value: s }: { value: Report["total"] }) {
	const { t } = useMessages(metrics);
	return (
		<Facts
			rows={[
				[t("calls"), s.calls],
				[t("success"), s.calls ? `${((s.successes * 100) / s.calls).toFixed(1)}%` : "—"],
				[t("latency"), s.calls ? `${Math.round(s.durationMs / s.calls)} ms` : "—"],
				[t("errors"), s.errors],
				["HTTP 400", s.http400],
				[t("retry"), s.retries],
				[t("finalize"), s.finalizes],
				[t("compactions"), s.compactions],
			]}
		/>
	);
}

function price(cost: number) {
	return cost > 0 ? `$${cost.toLocaleString(undefined, { maximumSignificantDigits: 5 })}` : "—";
}
function Breakdown({ value: s }: { value: Report["total"] }) {
	const { t } = useMessages(metrics);
	const prompt = s.input + s.read + s.write;
	return (
		<>
			<Facts
				rows={[
					[t("tokens"), tokens(s).toLocaleString()],
					[t("price"), price(s.cost)],
					[t("unpriced"), s.unpriced],
					[t("input"), s.input.toLocaleString()],
					[t("output"), s.output.toLocaleString()],
					[t("read"), s.read.toLocaleString()],
					[t("write"), s.write.toLocaleString()],
					[t("cache"), prompt ? `${((s.read * 100) / prompt).toFixed(1)}%` : "—"],
					[t("retryTokens"), s.retryTokens.toLocaleString()],
					[t("compactTokens"), s.compactTokens.toLocaleString()],
					[t("costPer"), s.completed && !s.unpriced ? price(s.cost / s.completed) : "—"],
				]}
			/>
			<SummaryFacts value={s} />
		</>
	);
}
function Usage({ session, team }: { session?: string; team?: Snapshot }) {
	const { t } = useMessages(metrics);
	const main = useMessages(labels).t("main");
	const [range, setRange] = useState<"day" | "week" | "month">("day");
	const [local, setLocal] = useState(!!session);
	const report = useReport(range, local ? session : undefined);
	const members = useReadable(liveIn(useObject(Subagents, {}), "reader")?.children)?.[session ?? ""];
	return (
		<>
			<div className="ops-tabs">
				{(["day", "week", "month"] as const).map((r) => (
					<button type="button" key={r} aria-pressed={r === range} onClick={() => setRange(r)}>
						{t(r)}
					</button>
				))}
			</div>
			{session && (
				<div className="ops-tabs">
					{([true, false] as const).map((v) => (
						<button type="button" key={String(v)} aria-pressed={v === local} onClick={() => setLocal(v)}>
							{t(v ? "here" : "all")}
						</button>
					))}
				</div>
			)}
			{!report ? (
				t("loading")
			) : report === "failed" || report.state === "missing" ? (
				t("unavailable")
			) : report.state === "off" ? (
				t("off")
			) : (
				<>
					<small>
						{new Date(report.since).toLocaleString()} – {new Date(report.at).toLocaleString()}
					</small>
					{report.partial && <small>{t("partial")}</small>}
					{!report.total.calls ? (
						<p className="empty-note">{t("empty")}</p>
					) : (
						<>
							<strong>
								{tokens(report.total).toLocaleString()} {t("tokens")} · {price(report.total.cost)}
							</strong>
							<small>{t("estimated")}</small>
							{(
								[
									["model", report.models],
									["task", report.tasks],
									["daily", report.days],
								] as const
							).map(
								([heading, rows]) =>
									rows.length > 0 && (
										<section key={heading}>
											<h3>{t(heading)}</h3>
											{rows.map((row) => (
												<details key={row.key}>
													<summary>
														{row.key} · {tokens(row).toLocaleString()} {t("tokens")} · {price(row.cost)}
													</summary>
													<Breakdown value={row} />
												</details>
											))}
										</section>
									),
							)}
							<h3>{t("total")}</h3>
							<Breakdown value={report.total} />
						</>
					)}
				</>
			)}
			{local && team && (
				<>
					<h3>{t("agent")}</h3>
					{team.partial && <small>{t("partial")}</small>}
					<Facts
						rows={team.rows.map((r, i) => [
							i === 0
								? main
								: (members?.find((m) => m.conversationId === r.conversation)?.name ?? `#${r.conversation}`),
							`${r.tokens.toLocaleString()} · ${price(r.cost)}${r.unpriced ? " *" : ""}`,
						])}
					/>
					{team.rows.some((r) => r.unpriced) && <small>* {t("unpriced")}</small>}
				</>
			)}
		</>
	);
}

export function duration(ms: number) {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function Activity({ session, conversation }: { session: string; conversation: number }) {
	const { t } = useMessages(labels);
	const ref = liveIn(useObject(TeamPulse, { session }), "owner");
	const read = useMemo(
		() => (ref ? (ctx: Context) => ref.recent({ conversation }, ctx) : undefined),
		[ref, conversation],
	);
	const rows = useSample(read, 5000);
	const members = useReadable(liveIn(useObject(Subagents, {}), "reader")?.children)?.[session];
	const member = members?.find((m) => m.conversationId === conversation);
	return (
		<section data-conversation={conversation}>
			<h3>
				{member?.name ?? `#${conversation}`} · {t("readonly")}
			</h3>
			{rows === "failed" ? (
				t("missing")
			) : !rows ? (
				t("loading")
			) : !rows.length ? (
				<p className="empty-note">{t("empty")}</p>
			) : (
				rows.map((r) => (
					<div key={r.entry} className="ops-node">
						<button
							type="button"
							className="ops-link"
							onClick={() =>
								openLayer({ kind: "sheet", name: "message-trace", locator: `${conversation}:${r.entry}` })
							}
						>
							{t("input")} #{r.entry} ·{" "}
							{r.answer ? `${t("reply")} #${r.answer}` : t(r.failed ? "failed" : "working")}
						</button>
						<small>{r.at !== undefined && new Date(r.at).toLocaleString()}</small>
					</div>
				))
			)}
		</section>
	);
}

function Team({
	session,
	pulse,
	status,
}: {
	session: string;
	pulse: Snapshot | "failed" | undefined;
	status: string | undefined;
}) {
	const { t } = useMessages(labels);
	const current = useReadable(liveIn(useObject(Sessions, {}), "owner")?.sessions)?.find((s) => s.id === session);
	const members = useReadable(liveIn(useObject(Subagents, {}), "reader")?.children)?.[session];
	const work = useReadable(liveIn(useObject(TeamWork, { session }), "reader")?.delegations);
	if (status === "failed" || status === "ended" || pulse === "failed") return <output>{t("missing")}</output>;
	if (!current || !pulse || !work) return <output>{t("loading")}</output>;
	const rows = teamRows(members ?? []).filter((a) => !a.archived);
	const managers = new Set(rows.filter((a) => roleOfChild(a) === "manager").map((a) => a.name));
	const attached = (a: Child) => a.manager !== undefined && managers.has(a.manager) && roleOfChild(a) === "executor";
	function node(id: number, label: string, role: string, model: string, children?: ReactNode) {
		const row = pulse !== "failed" ? pulse?.rows.find((r) => r.conversation === id) : undefined;
		const jobs =
			work?.filter(
				(w) => w.to === label && (w.status === "working" || w.status === "waiting" || w.status === "stopping"),
			) ?? [];
		const state = !row ? "missing" : row.running ? "working" : (jobs[0]?.status ?? (row.failure ? "failed" : "idle"));
		const since = row?.since ?? jobs.at(-1)?.createdAt;
		return (
			<li key={id} data-member={label}>
				<div className="ops-node">
					<button
						type="button"
						title={t("open")}
						onClick={() => openLayer({ kind: "sheet", name, locator: `member:${id}` })}
					>
						<strong>{label}</strong> {role}
						<small>{model}</small>
					</button>
					<div className="ops-state">
						{t(state)}
						{since !== undefined && pulse && pulse !== "failed" && (
							<small>
								{t("elapsed")} {duration(pulse.at - since)}
							</small>
						)}
					</div>
				</div>
				{row && (
					<div className="ops-detail">
						{row.tokens.toLocaleString()} {t("tokens")}
						{row.at !== undefined && ` · ${t("last")} ${new Date(row.at).toLocaleString()}`}
						{row.tools.length > 0 && <div>{row.tools.join(", ")}</div>}
						{row.queued > 0 && ` · ${t("queued")} ${row.queued}`}
						{row.compacting && ` · ${t("compacting")}`}
						{row.retry !== undefined && ` · ${t("backoff")} ${row.retry}`}
						{row.failure && ` · ${row.failure}`}
						{row.fallback && ` · ${t("fallback")}`}
						{row.finalize && ` · ${t("finalize")}`}
						{row.entry !== undefined && (
							<button
								type="button"
								className="ops-link"
								onClick={() =>
									openLayer({ kind: "sheet", name: "message-trace", locator: `${id}:${row.entry}` })
								}
							>
								{t("trace")} #{row.entry}
							</button>
						)}
					</div>
				)}
				{jobs.map((job) => (
					<small key={job.id}>
						#{job.id} · {t(job.status)} · {job.text}
					</small>
				))}
				{children}
			</li>
		);
	}
	const member = (m: Child, children?: ReactNode) =>
		node(
			m.conversationId,
			m.name,
			m.manager && !attached(m) ? t("unassigned") : t(roleOfChild(m)),
			m.model,
			children,
		);
	return (
		<>
			{pulse.partial && <output>{t("partial")}</output>}
			<ul className="ops-tree">
				{node(
					current.main,
					t("main"),
					"",
					current.model.modelId,
					<ul>
						{rows
							.filter((m) => !attached(m))
							.map((m) => {
								const children = rows.filter((c) => attached(c) && c.manager === m.name);
								return member(m, children.length ? <ul>{children.map((c) => member(c))}</ul> : null);
							})}
					</ul>,
				)}
			</ul>
		</>
	);
}
