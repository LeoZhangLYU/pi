import { BACKGROUND_CONTEXT, type Context, contribute, defineFacet, Translations, withCancel } from "@p2/app/v1";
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
	useObject,
	useOwner,
	useRoute,
	useSheet,
	useStatus,
} from "@p2/app/v1/web";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { type Delivery, WECHAT_SESSION_ID, WechatDelivery } from "../wechat/contract.ts";
import { MessageTrace, type Trace } from "./contract.ts";
import { traceMessages } from "./messages.ts";
import "./style.css";

const name = "message-trace";

export default defineFacet((host) => {
	contribute(host, "p2.web-message-trace", (self) => {
		self.contribute(Slots, { [name]: TraceLayer });
		self.contribute(Translations, traceMessages.translations);
	});
});

function TraceLayer({ children }: { children?: ReactNode }) {
	const owner = useOwner();
	const session = useContext(SessionId);
	const route = useRoute();
	const sheet = useSheet(name);
	if (!owner || !session || session !== route.session) return children;
	const entry = Number(sheet?.locator);
	return (
		<TraceAction.Provider value={Button}>
			{children}
			{sheet && (
				<TraceSheet
					key={`${session}:${route.conversation}:${entry}`}
					session={session}
					conversation={route.conversation}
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
	return (
		<Sheet title={t("title")} onClose={closeLayers} className="trace-sheet" testId={name}>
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
			{session === WECHAT_SESSION_ID && trace.answer !== undefined && <DeliveryRow entry={trace.answer} />}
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
