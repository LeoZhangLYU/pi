import { compile } from "@earendil-works/pi-schema";
import { BACKGROUND_CONTEXT, liveIn, withCancel } from "@p2/app/v1";
import {
	detailsOf,
	OutputBlock,
	openLayer,
	type ToolActivity,
	type ToolView,
	useConnected,
	useMessages,
	useObject,
	useReadable,
	useRoute,
	useStatus,
} from "@p2/app/v1/web";
import { useEffect, useState } from "react";
import { CapabilityLookup, type Draft, DraftSchema, type RequestView, SummarySchema } from "./contract.ts";
import { controls } from "./control-messages.ts";
import { LocalNotice } from "./local-panel.tsx";
import { Management } from "./management.tsx";
import { labels } from "./messages.ts";

const summary = compile(SummarySchema);
export const sheetName = "capability-request";

const draftCheck = compile(DraftSchema);
export const draftSheet = "system-proposal";
// 路由只携带短编号，建议正文不写入历史记录。
let selected: { id: string; session: string; draft: Draft } | undefined;
export function useDraft(id: string | undefined, session: string | undefined) {
	const current = selected && selected.id === id && selected.session === session ? selected : undefined;
	useEffect(
		() => () => {
			if (current === selected) selected = undefined;
		},
		[current],
	);
	return current?.draft;
}
export const draftActivity: ToolActivity = {
	hasResult: (tool) => (tool.status === "done" && draftCheck.check(detailsOf(tool)) ? "after" : false),
	Result: ({ tool }) => {
		const { session } = useRoute();
		const { t } = useMessages(controls);
		const details = detailsOf(tool);
		if (!session || !draftCheck.check(details)) return null;
		return (
			<button
				type="button"
				className="capability-result"
				data-testid="system-draft"
				onClick={() => {
					const id = crypto.randomUUID();
					selected = { id, session, draft: details };
					openLayer({ kind: "sheet", name: draftSheet, locator: id });
				}}
			>
				{t("draft")} · {t(details.target === "defaults" ? "defaults" : "task")}
			</button>
		);
	},
};

export function RequestDetails({ id, session, draft }: { id: string; session?: string; draft?: Draft }) {
	const { t } = useMessages(labels);
	const reference = useObject(CapabilityLookup, {});
	const status = useStatus(reference);
	const connected = useConnected();
	const lookup = connected ? liveIn(reference, "owner") : undefined;
	const { t: state } = useMessages(controls);
	const updates = useReadable(lookup?.updates);
	const [result, setResult] = useState<RequestView | null | "error">();
	useEffect(() => {
		if (!lookup || updates === undefined) return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		void lookup.inspect({ id, ...(session === undefined ? {} : { session }) }, context).then(
			(value) => {
				if (!context.abortSignal?.aborted) setResult(value);
			},
			() => {
				if (!context.abortSignal?.aborted) setResult("error");
			},
		);
		return () => cancel();
	}, [lookup, id, session, updates]);
	if (!connected || status === "failed" || status === "ended" || result === "error")
		return <p role="alert">{t("unavailable")}</p>;
	if (!lookup || result === undefined) return <p>{t("loading")}</p>;
	if (!result) return <p role="alert">{t("notFound")}</p>;
	const { assessment, objective, constraints, tool, createdAt } = result;
	const prepared = assessment.steps.length > 0;
	return (
		<div className="capability-details" data-testid="capability-details">
			<LocalNotice />
			<strong>{t(prepared ? "preparing" : assessment.phase)}</strong>
			<dl>
				<dt>{t("objective")}</dt>
				<dd>{objective}</dd>
				{constraints.length > 0 && (
					<>
						<dt>{t("constraints")}</dt>
						<dd>{constraints.join("\n")}</dd>
					</>
				)}
				<dt>{t("basis")}</dt>
				<dd>
					{tool && <code>{tool}</code>}
					{!prepared && t(!tool ? "unspecified" : (assessment.route ?? "missing"))}
				</dd>
				<dt>{t("id")}</dt>
				<dd>{id}</dd>
			</dl>
			{!prepared && <p>{t("idle")}</p>}
			{result.progress?.suspended && (
				<p>
					{t("stopped")} {state(result.progress.phase)}
				</p>
			)}
			{result.progress?.pending && <output>{t("pending")}</output>}
			<time dateTime={new Date(createdAt).toISOString()}>{new Date(createdAt).toLocaleString()}</time>
			{result.progress && <Management target={id} draft={draft} />}
		</div>
	);
}

function Result({ tool }: { tool: ToolView }) {
	const { t } = useMessages(labels);
	const details = detailsOf(tool);
	if (!summary.check(details)) return null;
	return (
		<button
			className="capability-result"
			type="button"
			data-testid="capability-result"
			onClick={() => openLayer({ kind: "sheet", name: sheetName, locator: details.id })}
		>
			{t("title")} · {t(details.steps.length ? "progress" : details.phase)}
		</button>
	);
}

export const requestActivity: ToolActivity = {
	hasResult: (tool) => (tool.status === "done" && summary.check(detailsOf(tool)) ? "after" : false),
	Result,
	Detail: ({ step }) => {
		const { session } = useRoute();
		const details = detailsOf(step.tool);
		return session && summary.check(details) ? (
			<RequestDetails key={`${session}:${details.id}`} session={session} id={details.id} />
		) : (
			<OutputBlock output={step.tool.output} failed={step.status === "error"} />
		);
	},
};
