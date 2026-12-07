# p2 docs

`apps/p2` is an experimental, unsupported web UI composed from Chord plugins. This page separates what describes p2 as
it is today from the records of what it was or was going to be. Read the current references before changing code; the
historical records are for the reasoning behind a decision, never as instructions.

## Current references

| File | What it is | For |
| --- | --- | --- |
| [p2-notes.md](p2-notes.md) | The facts of the implementation: processes, plugins, Chord v2 usage, UI behavior, tests | anyone working in `apps/p2` |
| [handoff.md](handoff.md) | The cold-start guide: what p2 is, how to run and test it, open work | whoever continues p2 |
| [plugin-practices.md](plugin-practices.md) | Rules for writing and reviewing p2 plugin code, each with the mistake it prevents | plugin authors and reviewers |
| [tool-ui.md](tool-ui.md) | How a plugin gives its tool calls a look in the web chat (`ToolActivities`) | plugin authors with tools |
| [tree.md](tree.md) | `/tree` branching: Durable forks per branch, labels, the web's Edit / Branch from here | anyone touching branches |
| [workflows.md](workflows.md) | Orchestrating one-shot agents from a code mode script | anyone building multi-agent flows |
| [remote-envs.md](remote-envs.md) | SSH environments and sandboxes: setup, trust, locations, tests | anyone using or changing remote work |
| [history-tool.md](history-tool.md) | The `history_search` / `history_read` / `history_handoff` tools | anyone touching context loss |
| [optimistic-ui.md](optimistic-ui.md) | The optimistic-UI pattern (`useOptimisticCall`) and its reducers | plugin authors writing web actions |

## Historical records

Each was true when written; the banner at its top says what superseded or removed it. Kept as the design record; not
current references.

| File | What it records | Superseded by / note |
| --- | --- | --- |
| [plugin-hooks.md](plugin-hooks.md) | Every hook a p2 plugin could reach, on Chord v1 | Chord v2 (`packages/chord/docs/design.md`); TUI, sharing, chat mode removed |
| [plugin-loading.md](plugin-loading.md) | The loader design (revision 4) | Implemented in `src/hosts/plugins.ts`; global/project plugins remain a design |
| [p2-tui-port.md](p2-tui-port.md) | Porting pi's TUI to p2, feature by feature | TUI removed in `c388fd259`; web is the only client |
| [target-design.md](target-design.md) | The first target design (drain-based handover, fences) | `packages/chord/docs/design.md` |
| [changes.md](changes.md) | Decided changes while walking through Chord's concepts | `packages/chord/docs/design.md`, `decisions.md` |
| [questions.md](questions.md) | The Questions service design | Never built as designed; `packages/chord/docs/design.md` |
| [durable-request.md](durable-request.md) | A request to Durable to share its transaction core | p2 builds its own store in Chord (`target-design.md` §9) |
| [mcp-durable.md](mcp-durable.md) | The MCP work plan; WP1-8 shipped, WP9 open | Build record; the code is `plugins/mcp` |
| [chord-walkthrough.md](chord-walkthrough.md) | A guided introduction to Chord and p2 | `packages/chord/docs/design.md` |
| [chord-next-walkthrough.md](chord-next-walkthrough.md) | The Chord v2 concepts as a walkthrough | Still readable as teaching; rules live in `design.md` |
| [p3-walkthrough.md](p3-walkthrough.md) | The whole p3 / Chord v2 target design as a walkthrough | `chord-next-walkthrough.md`; p3 status in `../../p3/docs/status-2026-11-09.md` |
| [p3-functions/](p3-functions/) | The functionality map the p3 objects were derived from | Historical design input; p3 paused (`../../p3/README.md`) |
| [p3-reviews/](p3-reviews/) | 26 design reviews and summaries of the p3 / Chord v2 work | **Do not move:** `packages/chord/docs/store/book.md`, `store/walkthrough.md` and `decisions.md` link these paths |
| [research/](research/) | Research notes (Chord on Durable Objects, trace history) | Historical research |
| [superpowers/](superpowers/) | Specs and plans of completed work (wechat bot, scheduled tasks, member delete) | Records; each carries its status line |
