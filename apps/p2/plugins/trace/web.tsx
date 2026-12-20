import {
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	liveIn,
	Translations,
	withCancel,
} from "@p2/app/v1";
import {
	closeLayers,
	openLayer,
	RefreshIcon,
	SearchIcon,
	SessionId,
	Sheet,
	Slots,
	TraceAction,
	useMessages,
	useNavigation,
	useObject,
	useOwner,
	useReadable,
	useRoute,
	useSheet,
	useStatus,
} from "@p2/app/v1/web";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { Sessions } from "../sessions/contract.ts";
import { type Delivery, WECHAT_SESSION_ID, WechatDelivery } from "../wechat/contract.ts";
import { type Chain, MessageTrace, TeamTrace, type Trace } from "./contract.ts";
import { labels } from "./labels.ts";
import { traceMessages } from "./messages.ts";
import { metrics } from "./metrics.ts";
import { OperationsButton, OperationsHost, TeamButton } from "./Operations.tsx";
import { questMessages } from "./quest-messages.ts";
import "./style.css";

const name = "message-trace";

export default defineFacet((host) => {
	contribute(host, "p2.web-message-trace", (self) => {
		self.contribute(Slots, {
			[name]: TraceLayer,
			"operations-alerts": OperationsHost,
			"team-operations": TeamButton,
			"sidebar-foot:operations": OperationsButton,
		});
		self.contribute(Translations, [
			...traceMessages.translations,
			...labels.translations,
			...metrics.translations,
			...questMessages.translations,
		]);
	});
});

function TraceLayer({ children }: { children?: ReactNode }) {
	const owner = useOwner();
	const session = useContext(SessionId);
	const route = useRoute();
	const sheet = useSheet(name);
	if (!owner || !session || session !== route.session) return children;
	const target = /^(?:(\d+):)?(\d+)$/.exec(sheet?.locator ?? "");
	const conversation = target?.[1] ? Number(target[1]) : route.conversation;
	const entry = Number.isSafeInteger(conversation) && conversation > 0 ? Number(target?.[2]) : NaN;
	return (
		<TraceAction.Provider value={Button}>
			{children}
			{sheet && (
				<TraceSheet
					key={`${session}:${conversation}:${entry}`}
					session={session}
					conversation={conversation}
					entry={entry}
				/>
			)}
		</TraceAction.Provider>
	);
}

function Button({ entry }: { entry: number }) {
	const { t } = useMessages(traceMessages);
	return (
		<button
			type="button"
			className="copy trace-action"
			title={t("title")}
			aria-label={t("title")}
			data-testid="trace-action"
			onClick={() => openLayer({ kind: "sheet", name, locator: String(entry) })}
		>
			<SearchIcon />
		</button>
	);
}

type Reader<T> = { lookup(args: { entry: number }, ctx: Context): Promise<T> };

function useLookup<T>(ref: Reader<T> | undefined, status: string | undefined, entry: number) {
	const [result, setResult] = useState<T | "failed">();
	useEffect(() => {
		if (!ref || status !== "live") return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		setResult(undefined);
		void ref.lookup({ entry }, context).then(
			(value) => {
				if (!context.abortSignal?.aborted) setResult(value);
			},
			() => {
				if (!context.abortSignal?.aborted) setResult("failed");
			},
		);
		return cancel;
	}, [ref, status, entry]);
	if (status === "failed" || status === "ended") return "failed";
	return status === "live" ? result : undefined;
}

type Target = { session: string; conversation: number; entry: number };

function TraceSheet(target: Target) {
	const { t } = useMessages(traceMessages);
	const [version, refresh] = useState(0);
	const nav = useNavigation();
	const route = useRoute();
	return (
		<Sheet
			title={t("title")}
			onClose={closeLayers}
			onBack={
				route.layers.length > 1 ? () => void nav.close((r) => ({ ...r, layers: r.layers.slice(0, -1) })) : undefined
			}
			className="trace-sheet"
			testId={name}
		>
			{Number.isSafeInteger(target.entry) && target.entry > 0 ? (
				<>
					<button
						type="button"
						className="trace-refresh"
						data-testid="trace-refresh"
						onClick={() => refresh((v) => v + 1)}
					>
						<RefreshIcon />
						{t("refresh")}
					</button>
					<TraceBody key={version} {...target} />
				</>
			) : (
				t("missing")
			)}
		</Sheet>
	);
}

function TraceBody({ session, conversation, entry }: Target) {
	const { t } = useMessages(traceMessages);
	const reader = useObject(MessageTrace, { session, conversation });
	const sessions = liveIn(useObject(Sessions, session === WECHAT_SESSION_ID ? {} : undefined), "owner");
	const main = useReadable(sessions?.sessions)?.find((s) => s.id === session)?.main;
	const trace = useLookup<Trace | null>(reader, useStatus(reader), entry);
	if (trace === "failed") return <output>{t("unavailable")}</output>;
	if (!trace) return <output>{trace === null ? t("missing") : t("loading")}</output>;
	const first = trace.inputs[0]?.at;
	return (
		<>
			<div className="trace-summary">
				<strong className={trace.status === "unanswered" || trace.emptyAnswer ? "trace-error" : undefined}>
					{trace.emptyAnswer ? t("empty") : t(trace.status)}
				</strong>
				{first !== undefined && <span>{new Date(first).toLocaleDateString()}</span>}
			</div>
			{trace.problem && <div className="trace-error">{t(trace.problem)}</div>}
			{trace.partial && <div className="muted">{t("partial")}</div>}
			{session === WECHAT_SESSION_ID && conversation === main && trace.answer !== undefined && (
				<DeliveryRow entry={trace.answer} />
			)}
			<ChainSection session={session} conversation={conversation} entry={entry} />
			<ol className="trace-steps">
				{[...trace.inputs, ...trace.events]
					.sort((a, b) => a.entry - b.entry)
					.map((event) =>
						"kind" in event ? (
							<Step key={event.entry} event={event} />
						) : (
							<li key={event.entry} className="trace-line">
								<Clock at={event.at} />
								<div>
									{t(event.source)} #{event.entry}
									{event.reportedFinalize && <div>{t("reportedFinalize")}</div>}
									{event.prior && <Prior value={event.prior} />}
									<small>
										{t("submission")} #{event.submission}
									</small>
								</div>
							</li>
						),
					)}
				{trace.status !== "placed" && (
					<li className="trace-line">
						<Clock at={trace.endedAt} />
						<div>
							{trace.answer === undefined ? t("unanswered") : `${t("answer")} #${trace.answer}`}
							{trace.reason && ` · ${trace.reason}`}
							{trace.endTask !== undefined && (
								<small>
									{t("task")} #{trace.endTask}
								</small>
							)}
						</div>
					</li>
				)}
			</ol>
		</>
	);
}

function ChainSection({ session, conversation, entry }: Target) {
	const { t } = useMessages(traceMessages);
	const [shown, toggle] = useState(false);
	const ref = useObject(TeamTrace, shown ? { session, conversation } : undefined);
	const chain = useLookup<Chain | null>(ref, useStatus(ref), entry);
	return (
		<div>
			<button
				className="ops-link"
				type="button"
				data-testid="team-trace"
				aria-expanded={shown}
				onClick={() => toggle(!shown)}
			>
				{t("chain")}
			</button>
			{shown &&
				(!chain || chain === "failed" ? (
					<output>{chain === undefined ? t("loading") : t("unavailable")}</output>
				) : (
					<>
						<div>
							{chain.tokens.toLocaleString()} Token · {t("estimate")}{" "}
							{chain.cost > 0 ? chain.cost.toFixed(5) : "—"}
							{chain.unpriced > 0 && ` · ${t("unpriced")}`}
						</div>
						{chain.partial && <output>{t("partial")}</output>}
						{!chain.hops.length && <output>{t("noLink")}</output>}
						<ol className="trace-steps">
							{chain.hops.map((h, i) => (
								<li className="trace-line" key={`${h.parent}:${i}`} data-hop={h.via}>
									<div>
										#{h.parent}
										<small>{t(h.via)}</small>
									</div>
									<div>
										<strong>{h.name}</strong> {h.delegation !== undefined && `#${h.delegation}`}{" "}
										{h.status && hopStatus(h.status, t)}
										{h.entry !== undefined && (
											<button
												type="button"
												className="ops-link"
												onClick={() =>
													openLayer({ kind: "sheet", name, locator: `${h.conversation}:${h.entry}` })
												}
											>
												#{h.entry}
											</button>
										)}
										{h.shared ? (
											<small>{t("shared")}</small>
										) : (
											h.entry !== undefined && (
												<>
													<small>
														{t("calls")} {h.models} · {t("tools")} {h.tools} ·{" "}
														{h.finalizeProblem ? "—" : h.tokens.toLocaleString()} Token
													</small>
													{h.at !== undefined && h.endedAt !== undefined && (
														<small>
															{t("elapsed")} {Math.max(0, h.endedAt - h.at)} ms
														</small>
													)}
													{(h.errors > 0 || h.retries > 0) && (
														<small>
															{t("errors")} {h.errors} · {t("retries")} {h.retries}
														</small>
													)}
													{h.fallback && <small>{t("fallback")}</small>}
													{h.finalize && <small>{t(h.finalizeProblem ?? "finalize")}</small>}
												</>
											)
										)}
									</div>
								</li>
							))}
						</ol>
					</>
				))}
		</div>
	);
}

function hopStatus(
	status: string,
	t: (key: "complete" | "working" | "waiting" | "stopping" | "stopped" | "failed" | "placed" | "unanswered") => string,
) {
	if (status === "done") return t("complete");
	if (
		status === "working" ||
		status === "waiting" ||
		status === "stopping" ||
		status === "stopped" ||
		status === "failed" ||
		status === "placed" ||
		status === "unanswered"
	)
		return t(status);
	return "";
}

function Clock({ at }: { at?: number }) {
	if (at === undefined) return <span />;
	const date = new Date(at);
	return (
		<time title={date.toLocaleString()}>
			{date.toTimeString().slice(0, 8)}.{String(date.getMilliseconds()).padStart(3, "0")}
		</time>
	);
}

function Prior({ value }: { value: NonNullable<Trace["inputs"][number]["prior"]> }) {
	const { t } = useMessages(traceMessages);
	return (
		<small>
			{value.fallback ? t("priorFallback") : t("prior")} · {t("tokens", value.input, value.output)} ·{" "}
			{t("cache", value.cacheRead, value.cacheWrite)}
		</small>
	);
}

function Step({ event }: { event: Trace["events"][number] }) {
	const { t } = useMessages(traceMessages);
	return (
		<li className="trace-line" data-trace-step={event.kind}>
			<Clock at={event.at} />
			<div>
				{event.kind === "tool" ? (
					<>
						{t("tool")} · {event.name} {event.failed && <span className="trace-error">{t("failed")}</span>}
					</>
				) : (
					<>
						{event.retry > 0 ? t("retry", event.retry) : t("model")} · {event.model}
						{event.fallback && <div>{t("fallback")}</div>}
						{event.finalize && <div>{t("finalize")}</div>}
						{event.prior && <Prior value={event.prior} />}
						{event.problem && (
							<div className="trace-error">
								{event.http && event.problem === "model_error" && `HTTP ${event.http} · `}
								{t(event.problem)}
							</div>
						)}
						<small>
							{event.provider} / {event.api} · {event.stop}
							{event.thinking && ` · ${t("thinking")} ${event.thinking}`}
						</small>
						<small>
							{t("tokens", event.input, event.output)}
							{(event.cacheRead > 0 || event.cacheWrite > 0) &&
								` · ${t("cache", event.cacheRead, event.cacheWrite)}`}
						</small>
					</>
				)}
				<small>
					#{event.entry}
					{event.task !== undefined && ` · ${t("task")} #${event.task}`}
					{event.durationMs !== undefined && ` · ${Math.round(event.durationMs)} ms`}
				</small>
			</div>
		</li>
	);
}

function DeliveryRow({ entry }: { entry: number }) {
	const { t } = useMessages(traceMessages);
	const reader = useObject(WechatDelivery, {});
	const value = useLookup<Delivery>(reader, useStatus(reader), entry);
	let detail: ReactNode;
	if (!value) detail = t("loading");
	else if (value === "failed") detail = t("unchecked");
	else if (value.status === "unknown") detail = t("unknown");
	else if (value.status === "accepted")
		detail = (
			<>
				{t("accepted", value.attempts)} <Clock at={value.acceptedAt} />
			</>
		);
	else if (!value.attempts) detail = t("pending");
	else
		detail = (
			<>
				{t("retrying", value.attempts)} <Clock at={value.nextAt} />
			</>
		);
	return (
		<div className="trace-delivery">
			{t("delivery")} · {detail}
		</div>
	);
}
