# p3 (Pi Roam)

p3 was the planned successor to p2: a design exploration on top of Chord v2 — a personal Pi instance whose page, session
worker and server are all plugins, with a minimal base. **No p3 application code was ever committed to this
repository**: step 0 and step 0a were specced here and built locally (the reload fixes step 0a found landed in Chord as
`c32730f46`; step 0b stayed an open item in the status), but `apps/p3` itself only ever tracked docs. **The effort has
been paused since 2026-11-09** (last commit `130ce6dc7`). This directory holds the design record only.

## Read in this order

1. [status-2026-11-09.md](docs/status-2026-11-09.md) — the state of the design discussion: direction (Pi Roam),
   guiding principle, what was decided and what stayed open.
2. [decisions.md](docs/decisions.md) — the owner's p3 decisions, newest last, with superseded entries marked.
3. [direction-pi-roam.md](docs/direction-pi-roam.md) — the Pi Roam direction notes (nothing decided there yet).

## What is here

| Path | Role | Date |
| --- | --- | --- |
| [docs/status-2026-11-09.md](docs/status-2026-11-09.md) | Latest state of the design; start here | 2026-11-09 |
| [docs/decisions.md](docs/decisions.md) | The owner's decisions for p3 | 2026-11-06..09 (annotated 2026-12-06) |
| [docs/direction-pi-roam.md](docs/direction-pi-roam.md) | Pi Roam direction notes, undecided | 2026-11-09 |
| [docs/handoff.md](docs/handoff.md) | The 2026-11-06 handoff; superseded by the status | 2026-11-06 |
| [docs/step-0/](docs/step-0/) | The step-0 skeleton spec (built, with step 0a) | 2026-11-06 |
| [docs/step-0a/](docs/step-0a/) | The step-0a spec: three reload fixes in Chord (`c32730f46`) | 2026-11-06 |
| [docs/map/](docs/map/) | A map of where the p3 steps lead (not a spec) | 2026-11-06 |
| [docs/resource-model/](docs/resource-model/) | The session resource model, third edition | 2026-11-08 |
| [docs/resources-code/](docs/resources-code/) | Resources in code; superseded by `resource-model/` | 2026-11-08 |
| [docs/accounts/](docs/accounts/) | Users, accounts and access | 2026-11-07 |
| [docs/base-inventory/](docs/base-inventory/) | Use-case inventory reports from three agents | 2026-11-09 |
| [docs/model-stress/](docs/model-stress/) | A stress test of the proposed data model against every p2 feature | 2026-11-07 |
| [docs/reload-loop/](docs/reload-loop/) | Reload-loop explainer | 2026-11-06 |
| [docs/startup-telemetry/](docs/startup-telemetry/) | Startup/apply telemetry spec (never built) | 2026-11-06 |
| [docs/layouts/](docs/layouts/) | Layout mocks | 2026-11-08 |
| [docs/coding-flow/](docs/coding-flow/) | A coding-flow walkthrough artifact | 2026-11-08 |
| [docs/p3-features/](docs/p3-features/) | Meeting prep for p3, moved here from Chord's docs | 2026-11-03 |
| [docs/p3-functions/](docs/p3-functions/) | The functionality map the p3 objects were derived from (moved here from `apps/p2/docs`) | 2026-11-03 |
| [docs/p3-reviews/](docs/p3-reviews/) | 26 design reviews and summaries of the p3 / Chord v2 work (moved here from `apps/p2/docs`) | 2026-11-03 |

`docs/step-0a/` is linked by path from `packages/chord/docs/slices.md` and
`packages/chord/docs/decisions.md` — do not move it.
