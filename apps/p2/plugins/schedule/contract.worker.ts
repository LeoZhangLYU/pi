// The session's team registry as the schedule tool reads it. A plugin may not import another plugin's files, so this is
// a copy of the subagents plugin's `p2.subagents` v2 document with only the members' role and archive flag: Chord binds a
// document by its kind, scope and version, and the tool never writes it.

import { defineDoc, type TaskId } from "@earendil-works/pi-durable";

/** A team member's role; absent (a subagent from before roles): an executor. */
export type TeamRole = "hr" | "manager" | "executor";

/** What the schedule tool checks of a member. */
export type TeamMember = { role?: TeamRole; archived?: true };

export type TeamState = { agents: Record<string, TeamMember>; reporters: Record<string, TaskId> };

/** The subagents plugin's registry document, read-only here (`subagents/contract.worker.ts`). */
export const TeamDoc = defineDoc<TeamState>({
	kind: "p2.subagents",
	version: 2,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ agents: {}, reporters: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
