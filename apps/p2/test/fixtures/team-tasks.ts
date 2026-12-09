// Browser-only component fixture, bundled by `Browser.loadFixture`: the Tasks panel with more work given out than the
// registry keeps (the newest rows kept, the count of everything given out).
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import type { DelegationInfo } from "../../plugins/subagents/contract.ts";
import { TeamTasksPanel } from "../../plugins/subagents/TeamTasksPanel.tsx";

const work: DelegationInfo[] = [
	{ id: 144, from: "main", to: "lead", text: "ship the release notes", status: "working", createdAt: 1 },
	{
		id: 143,
		from: "lead",
		to: "exec-1",
		text: "collect the commits",
		status: "done",
		createdAt: 1,
		endedAt: 2,
		result: "collected",
	},
	{
		id: 142,
		from: "lead",
		to: "exec-2",
		text: "draft the notes",
		status: "done",
		createdAt: 1,
		endedAt: 2,
		result: "drafted",
	},
];
const element = document.createElement("div");
document.body.replaceChildren(element);
createRoot(element).render(createElement(TeamTasksPanel, { work }));
