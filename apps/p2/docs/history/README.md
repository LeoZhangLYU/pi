# p2 docs — history

Everything here was true when written and is kept as the design record; none of it is a current reference. The
current references are one level up in the [parent README](../README.md). The p3 design material moved to
`apps/p3/docs/` ([`p3-functions/`](../../../p3/docs/inventory/p3-functions/), [`p3-reviews/`](../../../p3/docs/reviews/)).

The record is grouped by kind:

- `walkthroughs/`: the guided introductions (`chord-walkthrough.md`, `chord-next-walkthrough.md`, `p3-walkthrough.md`)
  to Chord, Chord v2 and the p3 target design. The rules now live in `packages/chord/docs/design.md` and `decisions.md`.
- `design/`: the design discussions (`changes.md`, `questions.md`, `target-design.md`, `durable-request.md`) and the
  Chord v1 plugin model (`plugin-hooks.md`, `plugin-loading.md`).
- `records/`: `p2-tui-port.md`, the TUI port feature by feature (the TUI was removed in `c388fd259`), and
  `mcp-durable.md`, the MCP work plan (the code is `plugins/mcp`).
- `research/`: research notes (Chord on Durable Objects, trace history).
- `superpowers/specs/`: the design specs of completed work (wechat bot, scheduled tasks, member delete); each carries
  its status line. The plans beside them were never tracked (the root `.gitignore` excludes `plans/`).
