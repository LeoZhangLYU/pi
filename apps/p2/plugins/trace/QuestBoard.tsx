import { BACKGROUND_CONTEXT, liveIn } from "@p2/app/v1";
import { useMessages, useObject, useReadable, useStatus } from "@p2/app/v1/web";
import { useState } from "react";
import { type DelegationInfo, delegationsGivenOut, TeamWork } from "../subagents/contract.ts";
import { labels } from "./labels.ts";
import { questMessages } from "./quest-messages.ts";
import { type Card, type Change, lanes, Quests } from "./quests.ts";

export function QuestBoard({ session }: { session: string }) {
	const { t } = useMessages(questMessages);
	const ref = useObject(Quests, { session });
	const status = useStatus(ref);
	const board = liveIn(ref, "owner");
	const cards = useReadable(board?.cards);
	const work = useReadable(liveIn(useObject(TeamWork, { session }), "reader")?.delegations);
	const [draft, set] = useState<Change>();
	const [saving, busy] = useState(false);
	const [error, fail] = useState(false);
	if (status === "failed" || status === "ended") return <output>{t("failed")}</output>;
	if (!cards || !board || !work) return <output>{t("loading")}</output>;
	function edit(card?: Card) {
		fail(false);
		set(
			card
				? {
						title: card.title,
						notes: card.notes,
						lane: card.lane,
						links: card.links,
						edit: { id: card.id, revision: card.revision },
					}
				: { requestId: crypto.randomUUID(), title: "", notes: "", lane: "todo", links: [] },
		);
	}
	const byId = new Map(work.map((w) => [w.id, w]));
	if (draft) {
		const options = [...draft.links, ...work.map((w) => w.id).filter((id) => !draft.links.includes(id))];
		return (
			<form
				className="quest-form"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!draft.title.trim() || saving) return;
					busy(true);
					fail(false);
					try {
						await board.save(draft, BACKGROUND_CONTEXT);
						set(undefined);
					} catch {
						fail(true);
					} finally {
						busy(false);
					}
				}}
			>
				<fieldset disabled={saving}>
					<label>
						{t("title")}
						<input
							data-testid="quest-title"
							required
							className="input"
							maxLength={120}
							value={draft.title}
							onChange={(e) => set({ ...draft, title: e.target.value })}
						/>
					</label>
					<label>
						{t("notes")}
						<textarea
							className="input"
							rows={3}
							maxLength={2000}
							value={draft.notes}
							onChange={(e) => set({ ...draft, notes: e.target.value })}
						/>
					</label>
					<label>
						{t("state")}
						<select
							data-testid="quest-lane"
							className="input"
							value={draft.lane}
							onChange={(e) => {
								const lane = lanes.find((v) => v === e.target.value);
								if (lane) set({ ...draft, lane });
							}}
						>
							{lanes.map((l) => (
								<option key={l} value={l}>
									{t(l)}
								</option>
							))}
						</select>
					</label>
					<div className="ops-tabs">
						<button type="button" onClick={() => set(undefined)}>
							{t("cancel")}
						</button>
						<button type="submit" data-testid="quest-save" disabled={!draft.title.trim()}>
							{t(saving ? "saving" : "save")}
						</button>
					</div>
					{error && <output role="alert">{t("error")}</output>}
					<h3>
						{t("links")} ({draft.links.length})
					</h3>
					{delegationsGivenOut(work) > work.length && <small>{t("retained")}</small>}
					{draft.links.length >= 32 && <small>{t("limit")}</small>}
					{options.map((id) => {
						const linked = draft.links.includes(id);
						return (
							<label className="quest-option" key={id}>
								<input
									type="checkbox"
									checked={linked}
									disabled={!linked && draft.links.length >= 32}
									onChange={() =>
										set({
											...draft,
											links: linked ? draft.links.filter((x) => x !== id) : [...draft.links, id],
										})
									}
								/>
								<Job id={id} job={byId.get(id)} />
							</label>
						);
					})}
				</fieldset>
			</form>
		);
	}
	const active = cards.filter((c) => c.lane !== "archived");
	return (
		<>
			<div className="ops-node">
				<strong>
					{t("completed")} {active.filter((c) => c.lane === "done").length}/{active.length}
				</strong>
				<button
					type="button"
					className="ops-link"
					data-testid="quest-new"
					disabled={cards.length >= 256}
					onClick={() => edit()}
				>
					{t("create")}
				</button>
			</div>
			<small>{t(cards.length >= 256 ? "full" : "help")}</small>
			<div className="quest-board">
				{lanes.map((l) => {
					const items = cards.filter((c) => c.lane === l).toSorted((a, b) => b.updatedAt - a.updatedAt);
					if (l === "archived" && !items.length) return null;
					return (
						<section key={l} data-lane={l}>
							<h3>
								{t(l)} ({items.length})
							</h3>
							{!items.length && <p className="empty-note">{t("none")}</p>}
							{items.map((c) => (
								<article key={c.id}>
									<strong>
										#{c.id} {c.title}
									</strong>
									{c.notes && <p>{c.notes}</p>}
									{c.links.length > 0 && (
										<details>
											<summary>
												{t("count")} {c.links.filter((id) => byId.get(id)?.status === "done").length}/
												{c.links.length}
											</summary>
											{c.links.map((id) => (
												<Job key={id} id={id} job={byId.get(id)} />
											))}
										</details>
									)}
									<small>{new Date(c.updatedAt).toLocaleString()}</small>
									<button type="button" className="ops-link" data-testid="quest-edit" onClick={() => edit(c)}>
										{t("edit")}
									</button>
								</article>
							))}
						</section>
					);
				})}
			</div>
		</>
	);
}

function Job({ id, job }: { id: number; job?: DelegationInfo }) {
	const { t } = useMessages(labels);
	const missing = useMessages(questMessages).t("unavailable");
	return (
		<span>
			#{id} {job ? `${job.from} → ${job.to} · ${t(job.status)}` : missing}
			{job && <small>{job.text}</small>}
		</span>
	);
}
