import { BACKGROUND_CONTEXT, type HeldIn, withCancel } from "@p2/app/v1";
import { useConnected, useMessages, useObject, useReadable } from "@p2/app/v1/web";
import { useEffect, useRef, useState } from "react";
import {
	type Change,
	type ControlView,
	type Draft,
	type Preview,
	roles,
	SystemControl,
	type Team,
} from "./contract.ts";
import { controls } from "./control-messages.ts";
import { Members, TaskControls } from "./members.tsx";

type Api = HeldIn<typeof SystemControl, "owner">;
type Props = { target: string; draft?: Draft };
type Pending = { preview: Preview; operationId: string; fromDraft: boolean };

export function useControl() {
	const api = useObject(SystemControl, {}, { variant: "owner" });
	const enabled = useReadable(api?.enabled);
	const connected = useConnected();
	return connected && enabled ? api : undefined;
}

export function Management(props: Props) {
	const api = useControl();
	const { t } = useMessages(controls);
	if (!api) return props.draft || props.target === "defaults" ? <p role="alert">{t("direct")}</p> : null;
	return <Panel key={props.target} api={api} {...props} />;
}

function resolveDraft(draft: Draft, team: Team): Change | undefined {
	const { action, member, role, name, model, prompt, skills, tools } = draft;
	const entry = team.members.find((m) => m.name === member && (!role || m.role === role));
	switch (action) {
		case "add":
			return role && name ? { action, role, name, model, prompt, skills, tools } : undefined;
		case "remove":
			return entry ? { action, id: entry.id } : undefined;
		case "assign":
		case "reassign":
			return entry ? { action, id: entry.id, role: entry.role } : undefined;
		case "edit":
			return entry ? { action, id: entry.id, name, model, prompt, skills, tools } : undefined;
		default:
			return { action };
	}
}

function Panel({ api, target, draft }: Props & { api: Api }) {
	const { t } = useMessages(controls);
	const [view, setView] = useState<ControlView>();
	const [pending, setPending] = useState<Pending>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<"failed" | "expired" | "noDraft">();
	const [reload, setReload] = useState(0);
	const [saved, setSaved] = useState(false);
	const [recovery, setRecovery] = useState<"recovered" | "unknown">();
	const key = `p2.system-team.last-operation:${target}`;
	const panel = useRef<HTMLDivElement>(null);
	const changes = useReadable(api.changes);
	const watching = !!view?.task?.work && !pending && !busy;
	useEffect(() => {
		if (!watching || changes === undefined) return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		void api.inspect({ target }, context).then(
			(next) => {
				if (!context.abortSignal?.aborted) setView((prev) => (prev && prev.revision < next.revision ? next : prev));
			},
			() => {
				if (!context.abortSignal?.aborted) setError("failed");
			},
		);
		return () => cancel();
	}, [changes, watching, api, target]);
	useEffect(() => {
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		setView(undefined);
		setError(undefined);
		setPending(undefined);
		async function load() {
			try {
				const operationId = sessionStorage.getItem(key);
				let recovered = false;
				if (operationId) {
					const result = await api.receipt({ operationId }, context);
					if (context.abortSignal?.aborted) return;
					recovered = result?.target === target;
					if (recovered) {
						setRecovery("recovered");
						if (sessionStorage.getItem(key) === operationId) sessionStorage.removeItem(key);
					} else setRecovery("unknown");
				}
				const current = await api.inspect({ target }, context);
				if (context.abortSignal?.aborted) return;
				if (!recovered && draft && reload === 0) {
					const change = resolveDraft(draft, current.team);
					if (!change) setError("noDraft");
					else {
						const preview = await api.preview({ target, expectedRevision: current.revision, change }, context);
						if (context.abortSignal?.aborted) return;
						setPending({ preview, operationId: crypto.randomUUID(), fromDraft: true });
					}
				}
				setView(current);
			} catch {
				if (!context.abortSignal?.aborted) setError("failed");
			}
		}
		void load();
		return () => cancel();
	}, [api, target, draft, reload, key]);
	useEffect(() => {
		if (!pending) return;
		const { expiresAt, previewId } = pending.preview;
		panel.current?.scrollIntoView({ block: "nearest" });
		const timer = setTimeout(
			() => {
				setError("expired");
				setPending(undefined);
			},
			Math.max(0, expiresAt - Date.now()),
		);
		return () => {
			clearTimeout(timer);
			void api.discard({ previewId }, BACKGROUND_CONTEXT).catch(() => {
				// 断线后服务端已经封存该连接的全部预览。
			});
		};
	}, [api, pending]);
	function refresh() {
		setPending(undefined);
		setView(undefined);
		setReload((n) => n + 1);
	}
	async function propose(change: Change) {
		if (!view || busy) return;
		setBusy(true);
		setSaved(false);
		setError(undefined);
		try {
			const preview = await api.preview({ target, expectedRevision: view.revision, change }, BACKGROUND_CONTEXT);
			setPending({ preview, operationId: crypto.randomUUID(), fromDraft: false });
		} catch {
			setError("failed");
			panel.current?.scrollIntoView({ block: "start" });
		} finally {
			setBusy(false);
		}
	}
	async function confirm() {
		if (!pending || busy) return;
		setBusy(true);
		setRecovery(undefined);
		try {
			// 只保存非授权操作号，重连时查收据，绝不重放确认。
			sessionStorage.setItem(key, pending.operationId);
			await api.confirm(
				{ previewId: pending.preview.previewId, operationId: pending.operationId },
				BACKGROUND_CONTEXT,
			);
			if (sessionStorage.getItem(key) === pending.operationId) sessionStorage.removeItem(key);
			setSaved(true);
			refresh();
		} catch {
			setError("failed");
			setPending(undefined);
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="system-controls" ref={panel} aria-busy={busy}>
			<div className="system-row">
				<strong>
					{t(target === "defaults" ? "defaults" : "task")}
					{view && ` · ${t("version")} ${view.revision}`}
				</strong>
				<button
					type="button"
					disabled={busy}
					onClick={() => {
						setSaved(false);
						refresh();
					}}
				>
					{t("refresh")}
				</button>
			</div>
			{error && <p role="alert">{t(error)}</p>}
			{saved && <output>{t("changed")}</output>}
			{recovery && <output>{t(recovery)}</output>}
			{!view && !error && <p>{t("loading")}</p>}
			{view && (
				<fieldset disabled={busy}>
					{pending && (
						<Review pending={pending} team={view.team} dismiss={() => setPending(undefined)} confirm={confirm} />
					)}
					<div hidden={!!pending} key={view.revision}>
						{view.task ? (
							<TaskControls task={view.task} team={view.team} preview={propose} />
						) : (
							<Members team={view.team} preview={propose} />
						)}
						{view.history.length > 0 && (
							<details>
								<summary>{t("history")}</summary>
								{view.history.map((r) => (
									<p key={r.operationId}>
										{view.task && r.target === "defaults" && `${t("defaults")} · `}
										{t(r.action)} · {t("version")} {r.revision}
										{r.fields.length > 0 && <small>{r.fields.join(", ")}</small>}
										{r.members.length > 0 && (
											<small>
												{t("id")}: {r.members.join(", ")}
											</small>
										)}
										<small>
											{r.actor} · {new Date(r.at).toLocaleString()}
										</small>
									</p>
								))}
							</details>
						)}
					</div>
				</fieldset>
			)}
		</div>
	);
}

function Review({
	pending,
	team,
	confirm,
	dismiss,
}: {
	pending: Pending;
	team: Team;
	confirm: () => void;
	dismiss: () => void;
}) {
	const { t } = useMessages(controls);
	const { preview: p } = pending;
	const global = p.target === "defaults";
	function label(field: string) {
		const [prefix, suffix] = field.split(".");
		const key = suffix ?? prefix;
		const attr = (
			[
				...roles,
				"name",
				"id",
				"role",
				"model",
				"prompt",
				"enabled",
				"reportsTo",
				"skills",
				"tools",
				"phase",
				"control",
				"pending",
				"note",
				"session",
				"conversation",
				"version",
				"capability",
				"access",
				"artifact",
				"reviewAttempt",
				"binding",
			] as const
		).find((k) => k === key);
		const role = roles.find((r) => r === prefix);
		const subject =
			prefix === "default"
				? t("responsible")
				: global
					? (team.members.find((m) => m.id === prefix)?.name ?? prefix)
					: role
						? t(role)
						: prefix;
		return (suffix ? `${subject} · ` : "") + (attr ? t(attr) : key);
	}
	function display(field: string, value: string) {
		if (field.startsWith("default.") || field.endsWith(".reportsTo"))
			return team.members.find((m) => m.id === value)?.name ?? (value || "—");
		if (field === "control" || field === "phase" || field === "pending") {
			const state = (
				[
					"waiting",
					"working",
					"reviewing",
					"awaiting_owner",
					"applying",
					"verifying",
					"awaiting_activation",
					"revoked",
					"rejected",
					"ready",
					"paused",
					"cancelled",
					"auto",
					"manual",
					"stop",
					"reconcile",
				] as const
			).find((s) => s === value);
			if (state) return t(state);
		}
		if (field.endsWith(".enabled") && value) return t(value === "true" ? "enabled" : "disabled");
		return value || "—";
	}
	return (
		<section data-testid="system-preview" className="system-preview">
			{pending.fromDraft && <small>{t("suggestion")}</small>}
			<strong>{t(p.action)}</strong>
			<p>
				{p.action === "grant_text_stats"
					? t("grantHint")
					: p.action === "revoke_text_stats"
						? t("revokeHint")
						: p.action === "reject_text_stats"
							? t("rejectHint")
							: p.action === "clear"
								? t("clearHint")
								: global
									? t("global")
									: t("only")}
			</p>
			{!global && <small>{p.target}</small>}
			{global && p.action === "reset" && <p>{t("defaultsNote")}</p>}
			{p.affected.length > 0 && (
				<p>
					{t("affected")} ({p.affected.length}): {p.affected.join(", ")}
				</p>
			)}
			{p.diff.map((d) => (
				<div key={d.field}>
					<strong>{label(d.field)}</strong>
					<small>
						{t("before")}: {display(d.field, d.before)}
					</small>
					<div>
						{t("after")}: {display(d.field, d.after)}
					</div>
				</div>
			))}
			<small>
				{t("expiry")} · {new Date(p.expiresAt).toLocaleTimeString()}
			</small>
			<div className="system-row">
				<button type="button" data-testid="system-dismiss" onClick={dismiss}>
					{t("dismiss")}
				</button>
				<button type="button" data-testid="system-confirm" onClick={confirm}>
					{t("confirm")}
				</button>
			</div>
		</section>
	);
}
