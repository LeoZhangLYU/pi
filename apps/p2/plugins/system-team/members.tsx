import { useMessages, useObject, useReadable } from "@p2/app/v1/web";
import { useState } from "react";
import { SessionLock, Sessions } from "../sessions/contract.ts";
import { type Change, caps, type Member, roles, type Task, type Team } from "./contract.ts";
import { controls } from "./control-messages.ts";

type Props = { team: Team; preview: (change: Change) => void };

export function Members({ team, preview }: Props) {
	const { t } = useMessages(controls);
	const [editor, setEditor] = useState<Member | "new">();
	return (
		<div data-testid="system-members">
			<p>{t("scope")}</p>
			<div className="system-row">
				<button type="button" data-testid="system-add" onClick={() => setEditor("new")}>
					{t("add")}
				</button>
				<button type="button" onClick={() => preview({ action: "reset" })}>
					{t("reset")}
				</button>
			</div>
			{editor === "new" && (
				<form
					className="system-form"
					onSubmit={(event) => {
						event.preventDefault();
						const data = new FormData(event.currentTarget);
						const role = roles.find((value) => value === data.get("role"));
						if (role) preview({ action: "add", role, name: String(data.get("name")).trim() });
					}}
				>
					<label>
						{t("role")}
						<select name="role" defaultValue="developer">
							{roles.map((r) => (
								<option key={r} value={r}>
									{t(r)}
								</option>
							))}
						</select>
					</label>
					<label>
						{t("name")}
						<input name="name" autoComplete="off" maxLength={48} required data-testid="system-name" />
					</label>
					<FormActions close={() => setEditor(undefined)} />
				</form>
			)}
			{roles.map((role) => (
				<section key={role}>
					<strong>{t(role)}</strong>
					{team.members
						.filter((m) => m.role === role)
						.map((m) => (
							<div key={m.id}>
								<div className="system-row">
									<span>
										{m.name}
										<small>
											{!m.enabled
												? t("disabled")
												: team.assignments[role] === m.id
													? t("responsible")
													: (m.model ?? t("inherit"))}
										</small>
									</span>
									{m.enabled && team.assignments[role] !== m.id && (
										<button type="button" onClick={() => preview({ action: "assign", role, id: m.id })}>
											{t("assign")}
										</button>
									)}
									<button type="button" data-testid={`system-edit-${m.id}`} onClick={() => setEditor(m)}>
										{t("edit")}
									</button>
								</div>
								{editor === m && (
									<Editor member={m} team={team} preview={preview} close={() => setEditor(undefined)} />
								)}
							</div>
						))}
				</section>
			))}
		</div>
	);
}

function FormActions({ close }: { close: () => void }) {
	const { t } = useMessages(controls);
	return (
		<div className="system-row">
			<button type="submit" data-testid="system-save">
				{t("save")}
			</button>
			<button type="button" onClick={close}>
				{t("close")}
			</button>
		</div>
	);
}

function Editor({ member: m, team, preview, close }: Props & { member: Member; close: () => void }) {
	const { t } = useMessages(controls);
	return (
		<form
			className="system-form"
			onSubmit={(event) => {
				event.preventDefault();
				const data = new FormData(event.currentTarget);
				preview({
					action: "edit",
					id: m.id,
					name: String(data.get("name")).trim(),
					enabled: data.has("enabled"),
					model: String(data.get("model")).trim() || null,
					reportsTo: String(data.get("reportsTo")) || null,
					prompt: String(data.get("prompt")),
					skills: String(data.get("skills"))
						.split(/[,，]/)
						.map((s) => s.trim())
						.filter(Boolean),
					tools: caps[m.role].filter((tool) => data.has(tool)),
				});
			}}
		>
			<small>
				{t("id")} · {m.id}
			</small>
			<label>
				{t("name")}
				<input name="name" data-testid="system-name" defaultValue={m.name} maxLength={48} required />
			</label>
			<label className="system-check">
				<input type="checkbox" name="enabled" defaultChecked={m.enabled} />
				{t("enabled")}
			</label>
			<label>
				{t("reportsTo")}
				<select name="reportsTo" defaultValue={m.reportsTo ?? ""}>
					<option value="">{t("none")}</option>
					{team.members
						.filter(
							(other) =>
								other.role === "manager" && other.id !== m.id && (other.enabled || other.id === m.reportsTo),
						)
						.map((other) => (
							<option value={other.id} key={other.id}>
								{other.name}
							</option>
						))}
				</select>
			</label>
			<label>
				{t("model")}
				<input
					name="model"
					maxLength={240}
					autoComplete="off"
					defaultValue={m.model ?? ""}
					placeholder={t("inherit")}
				/>
			</label>
			<label>
				{t("prompt")}
				<textarea name="prompt" rows={4} defaultValue={m.prompt} maxLength={4000} />
			</label>
			<label>
				{t("skills")}
				<input name="skills" defaultValue={m.skills.join(", ")} />
			</label>
			{caps[m.role].length > 0 && (
				<div className="system-row">
					{t("tools")}
					{caps[m.role].map((tool) => (
						<label key={tool} className="system-check">
							<input type="checkbox" name={tool} defaultChecked={m.tools.includes(tool)} />
							{tool}
						</label>
					))}
				</div>
			)}
			<small>{t("noSecrets")}</small>
			<FormActions close={close} />
			{m.role !== m.id && (
				<button type="button" onClick={() => preview({ action: "remove", id: m.id })}>
					{t("remove")}
				</button>
			)}
		</form>
	);
}

function AccessState({ session }: { session: string }) {
	const { t } = useMessages(controls);
	const locks = useReadable(useObject(SessionLock, {}, { variant: "owner" })?.locks);
	const sessions = useReadable(useObject(Sessions, {}, { variant: "owner" })?.sessions);
	if (!locks || !sessions) return t("loading");
	const row = sessions.find((s) => s.id === session);
	if (!row) return t("source");
	return t(locks[session] || row.archivedAt !== null ? "suspended" : "ready");
}

export function TaskControls({
	team,
	task,
	preview,
	suspended,
	awaitingBudget,
}: Props & { task: Task; suspended?: boolean; awaitingBudget?: boolean }) {
	const { t } = useMessages(controls);
	const work = task.work;
	const artifact = work?.artifacts.find((a) => a.digest === work.current);
	const stopped = ["cancelled", "ready", "revoked", "rejected"].includes(task.phase);
	const action = (
		action:
			| "takeover"
			| "pause"
			| "cancel"
			| "return"
			| "reset"
			| "clear"
			| "grant_text_stats"
			| "revoke_text_stats"
			| "reject_text_stats",
	) => (
		<button type="button" data-testid={`system-${action}`} onClick={() => preview({ action })}>
			{t(action)}
		</button>
	);
	return (
		<>
			<strong data-testid={work ? "system-progress" : undefined}>
				{suspended && (task.phase === "ready" || task.phase === "waiting") ? (
					t("halted")
				) : task.phase === "ready" && work ? (
					<AccessState session={work.projectId} />
				) : (
					t(awaitingBudget ? "start" : task.active && !task.pending && !work ? "running" : task.phase)
				)}
				{task.active &&
					!task.pending &&
					` · ${t(task.active.role)}: ${task.slots.find((m) => m.id === task.active?.id)?.name}`}
				{!stopped && ` · ${t(task.control)}`}
			</strong>
			{work && (
				<section>
					<p>
						{t(!suspended && task.phase === "ready" ? "statsEnabled" : "textStats")} · v{work.version}
					</p>
					<small>
						{t("calls")}: {work.calls} · {work.tokens} tokens · ≈ ${work.usd.toFixed(4)} · {t("rounds")}:{" "}
						{work.rework}/2
					</small>
					{work.reason && task.phase === "paused" && (
						<output>{t(work.reason === "scope" ? "scopeDenied" : work.reason)}</output>
					)}
					{work.plan && (
						<details>
							<summary>{t("manager")}</summary>
							{(["operator", "developer", "reviewer"] as const).map((role) => (
								<p key={role}>
									{t(role)}: {work.plan?.[role]}
								</p>
							))}
						</details>
					)}
					{artifact && (
						<p>
							{t("sample")}: <code>{JSON.stringify(artifact.sample)}</code> → {artifact.expected}
							<small>{artifact.digest}</small>
						</p>
					)}
					{work.review && (
						<p>
							{t("reviewer")} · {t("checks")}: {work.review.tests} · {t("completed")}
						</p>
					)}
					<details>
						<summary>
							{t("runs")} ({work.history.length})
						</summary>
						{work.history.map((h) => (
							<p key={h.epoch}>
								{t(h.role)} · {h.name} · {t(h.state)}
								<small>
									{h.model} · {h.tools.join(", ") || t("none")} · {h.tokens} tokens
									{h.digest && ` · ${h.digest.slice(0, 12)}`}
								</small>
							</p>
						))}
					</details>
					{task.phase === "awaiting_owner" && (
						<div className="system-row">
							{!suspended && action("grant_text_stats")}
							{action("reject_text_stats")}
						</div>
					)}
					{(task.phase === "ready" || task.phase === "verifying") && (
						<>
							<output>{t(task.phase === "ready" ? "verifiedSample" : "checkingSample")}</output>
							{action("revoke_text_stats")}
						</>
					)}
					{!suspended &&
						!task.active &&
						!task.pending &&
						work.attempt > 0 &&
						work.clearedThrough !== work.attempt &&
						task.phase !== "waiting" &&
						action("clear")}
				</section>
			)}
			{task.pending && (
				<output>
					{t(task.pending)} · {t("stopHint")}
				</output>
			)}
			{!stopped && (
				<div className="system-row">
					{task.control === "auto" && action("takeover")}
					{(task.phase === "waiting" || (!!task.active && !task.pending)) && action("pause")}
					{task.phase === "paused" && !task.pending && !suspended && action("return")}
					{action("cancel")}
				</div>
			)}
			{task.checkpoint && (
				<p>
					{t("checkpoint")}: {task.checkpoint}
				</p>
			)}
			{!stopped && !task.pending && !suspended && task.control === "manual" ? (
				<form
					className="system-form"
					onSubmit={(event) => {
						event.preventDefault();
						preview({ action: "note", text: String(new FormData(event.currentTarget).get("note")) });
					}}
				>
					<label>
						{t("next")}
						<textarea
							name="note"
							data-testid="system-note"
							defaultValue={task.note}
							maxLength={1000}
							rows={3}
							required
						/>
					</label>
					<small>{t("noSecrets")}</small>
					<button type="submit" data-testid="system-handoff">
						{t("note")}
					</button>
				</form>
			) : (
				task.note && (
					<p>
						{t("next")}: {task.note}
					</p>
				)
			)}
			<section>
				{!work && <small>{t("roleHint")}</small>}
				{task.slots.map((m) => (
					<div className="system-row" key={m.role}>
						<span>
							{t(m.role)} · {m.name}
							<small>{m.enabled ? (m.model ?? t("inherit")) : t("disabled")}</small>
						</span>
						{!stopped && !task.pending && !suspended && (
							<select
								aria-label={`${t("reassign")} · ${t(m.role)}`}
								data-testid={`system-reassign-${m.role}`}
								value=""
								onChange={(event) =>
									preview({ action: "reassign", role: m.role, id: event.currentTarget.value })
								}
							>
								<option value="" disabled>
									{t("reassign")}
								</option>
								{team.members
									.filter((other) => other.enabled && other.role === m.role)
									.map((other) => (
										<option value={other.id} key={other.id}>
											{other.name}
										</option>
									))}
							</select>
						)}
					</div>
				))}
				{!stopped && !task.pending && !suspended && (
					<>
						<small>{t("once")}</small>
						{action("reset")}
					</>
				)}
			</section>
		</>
	);
}
