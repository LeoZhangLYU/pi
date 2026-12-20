// Team Members Sidebar: displays team members with archived members collapsible
import {
	CloseIcon,
	PluginSlots,
	Slot,
	setMultiSidebarOpen,
	toggleShowArchived,
	useMessages,
	useShowArchived,
} from "@p2/app/v1/web";
import { type Child, isTeamExecutor, roleOfChild, teamRows } from "./contract.ts";
import { teamMessages } from "./messages.ts";

export function TeamMembersPanel({
	members,
	busy,
	main,
}: {
	members: readonly Child[];
	busy: readonly number[];
	/** The session's main conversation, which works without being one of its members. */
	main?: number;
}) {
	const { t } = useMessages(teamMessages);
	const showArchived = useShowArchived();
	const rows = teamRows(members);

	// Separate active and archived members
	const activeMembers = rows.filter((child) => !child.archived);
	const archivedMembers = rows.filter((child) => child.archived);
	const mainWorking = main !== undefined && busy.includes(main);

	const roleLabel = (child: Child): string => {
		const role = roleOfChild(child);
		if (role === "hr") return t("roleHr");
		if (role === "manager") return t("roleManager");
		return child.manager === undefined ? t("directExecutor") : t("executorOf", child.manager);
	};

	return (
		<aside className="side-panel team-members-panel" data-testid="team-members-panel">
			<header className="side-panel-head">
				<h2>{t("teamMembersTitle")}</h2>
				<button
					type="button"
					className="icon-button"
					onClick={() => setMultiSidebarOpen("team", false)}
					aria-label={t("close")}
				>
					<CloseIcon />
				</button>
			</header>

			<div className="side-panel-body">
				<Slot name="team-operations" />
				<PluginSlots prefix="team-actions" />
				{/* The main conversation, then the active members */}
				{(main !== undefined || activeMembers.length > 0) && (
					<div className="team-list">
						{main !== undefined && (
							<div
								className="team-row"
								data-testid="team-member-main"
								data-status={mainWorking ? "working" : "idle"}
							>
								<span>
									<strong>{t("mainConversation")}</strong>
									<small>{t("roleMain")}</small>
								</span>
								<small>{mainWorking ? t("working") : t("idle")}</small>
							</div>
						)}
						{activeMembers.map((child) => {
							const isWorking = busy.includes(child.conversationId);
							const role = roleLabel(child);
							const info = [role, child.duty].filter(Boolean);

							return (
								<div
									className={`team-row ${isTeamExecutor(child, rows) ? "team-executor" : ""}`}
									key={child.conversationId}
									data-testid="team-member"
									data-status={isWorking ? "working" : "idle"}
								>
									<span>
										<strong>{child.name}</strong>
										{info.length > 0 && (
											<small>
												{info.map((item, i) => (
													<span key={`${i}:${item}`}>
														{i > 0 && " / "}
														{item}
													</span>
												))}
											</small>
										)}
									</span>
									<small>{isWorking ? t("working") : t("idle")}</small>
								</div>
							);
						})}
					</div>
				)}
				{activeMembers.length === 0 && <p className="empty-note">{t("noMembers")}</p>}

				{/* Members that are channels rather than agents (the wechat plugin's bot). */}
				<Slot name="team-members-extra" />

				{/* Show archived button */}
				{archivedMembers.length > 0 && (
					<button type="button" className="show-archived-button" onClick={toggleShowArchived}>
						{showArchived ? t("hideArchived") : t("showArchived", archivedMembers.length)}
					</button>
				)}

				{/* Archived members (conditionally rendered) */}
				{showArchived && archivedMembers.length > 0 && (
					<div className="team-list archived-members">
						{archivedMembers.map((child) => {
							const role = roleLabel(child);
							const info = [role, child.duty].filter(Boolean);

							return (
								<div
									className={`team-row ${isTeamExecutor(child, rows) ? "team-executor" : ""} archived`}
									key={child.conversationId}
									data-testid="team-member-archived"
									data-status="archived"
								>
									<span>
										<strong>{child.name}</strong>
										{info.length > 0 && (
											<small>
												{info.map((item, i) => (
													<span key={`${i}:${item}`}>
														{i > 0 && " / "}
														{item}
													</span>
												))}
											</small>
										)}
									</span>
									<small>{t("archived")}</small>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</aside>
	);
}
