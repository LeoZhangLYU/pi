# p2 docs

`apps/p2` is an experimental, unsupported web UI composed from Chord plugins. This page separates what describes p2 as
it is today from the records of what it was or was going to be. Read the current references before changing code; the
historical records are for the reasoning behind a decision, never as instructions.

## Current references

| File | What it is | For |
| --- | --- | --- |
| [p2-notes.md](p2-notes.md) | The facts of the implementation: processes, plugins, Chord v2 usage, UI behavior, tests | anyone working in `apps/p2` |
| [handoff.md](handoff.md) | The cold-start guide: what p2 is, how to run and test it, open work | whoever continues p2 |
| [development.md](development.md) | Development: the server and web bundle, commands, dev mode, tests, the security boundary | anyone developing in `apps/p2` |
| [plugin-practices.md](plugin-practices.md) | Rules for writing and reviewing p2 plugin code, each with the mistake it prevents | plugin authors and reviewers |
| [tool-ui.md](tool-ui.md) | How a plugin gives its tool calls a look in the web chat (`ToolActivities`) | plugin authors with tools |
| [tree.md](tree.md) | `/tree` branching: Durable forks per branch, labels, the web's Edit / Branch from here | anyone touching branches |
| [workflows.md](workflows.md) | Orchestrating one-shot agents from a code mode script | anyone building multi-agent flows |
| [remote-envs.md](remote-envs.md) | SSH environments and sandboxes: setup, trust, locations, tests | anyone using or changing remote work |
| [history-tool.md](history-tool.md) | The `history_search` / `history_read` / `history_handoff` tools | anyone touching context loss |
| [optimistic-ui.md](optimistic-ui.md) | The optimistic-UI pattern (`useOptimisticCall`) and its reducers | plugin authors writing web actions |

## Historical records

Everything under [`history/`](history/) was true when written; most entries carry a banner saying what superseded or
removed them. Kept as the design record; not current references. The p3 design material lives in `apps/p3/docs/` now
([`p3-functions/`](../../p3/docs/inventory/p3-functions/), [`p3-reviews/`](../../p3/docs/reviews/)).

| File | What it records | Superseded by / note |
| --- | --- | --- |
| [history/design/plugin-hooks.md](history/design/plugin-hooks.md) | Every hook a p2 plugin could reach, on Chord v1 | Chord v2 (`packages/chord/docs/design.md`); TUI, sharing, chat mode removed |
| [history/design/plugin-loading.md](history/design/plugin-loading.md) | The loader design (revision 4) | Implemented in `src/hosts/plugins.ts`; global/project plugins remain a design |
| [history/records/p2-tui-port.md](history/records/p2-tui-port.md) | Porting pi's TUI to p2, feature by feature | TUI removed in `c388fd259`; web is the only client |
| [history/design/target-design.md](history/design/target-design.md) | The first target design (drain-based handover, fences) | `packages/chord/docs/design.md` |
| [history/design/changes.md](history/design/changes.md) | Decided changes while walking through Chord's concepts | `packages/chord/docs/design.md`, `decisions.md` |
| [history/design/questions.md](history/design/questions.md) | The Questions service design | Never built as designed; `packages/chord/docs/design.md` |
| [history/design/durable-request.md](history/design/durable-request.md) | A request to Durable to share its transaction core | p2 builds its own store in Chord (`history/design/target-design.md` §9) |
| [history/records/mcp-durable.md](history/records/mcp-durable.md) | The MCP work plan; WP1-8 shipped, WP9 open | Build record; the code is `plugins/mcp` |
| [history/walkthroughs/chord-walkthrough.md](history/walkthroughs/chord-walkthrough.md) | A guided introduction to Chord and p2 | `packages/chord/docs/design.md` |
| [history/walkthroughs/chord-next-walkthrough.md](history/walkthroughs/chord-next-walkthrough.md) | The Chord v2 concepts as a walkthrough | Still readable as teaching; rules live in `design.md` |
| [history/walkthroughs/p3-walkthrough.md](history/walkthroughs/p3-walkthrough.md) | The whole p3 / Chord v2 target design as a walkthrough | `history/walkthroughs/chord-next-walkthrough.md`; p3 status in `../../p3/docs/status-2026-11-09.md` |
| [history/research/](history/research/) | Research notes (Chord on Durable Objects, trace history) | Historical research |
| [history/superpowers/](history/superpowers/) | Design specs of completed work (wechat bot, scheduled tasks, member delete) | Records; each carries its status line |
