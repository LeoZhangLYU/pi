# Chord docs

Documents for `@earendil-works/chord`; the package starts at [the README](../README.md). This directory holds the
current references at the top and, under [`history/`](history/), the specs, proposals and explainers that led to them.

## Current references

| File | What it is |
|------|------------|
| [`design.md`](design.md) | The rule book: the one current statement of every rule. |
| [`decisions.md`](decisions.md) | The decision log: why each rule was chosen, in the order it was made. |
| [`slices.md`](slices.md) | The build plan: which slice builds what, and its carry-over. |
| [`plugin-authoring.md`](plugin-authoring.md) | The guide for agents and people writing plugins. |
| [`tutorial/book.md`](tutorial/book.md) | `Together`, a todo app built with the app kit end to end; its code and output blocks are checked by [`test/examples/61-tutorial/tutorial.test.ts`](../test/examples/61-tutorial/tutorial.test.ts). |
| [`benchmarks.md`](benchmarks.md) | The measurement archive: scripts and numbers per slice, run by hand. |
| [`../src/*/README.md`](../src/) | Each layer's README: `contracts`, `data`, `host`, `link`, `remote`, `store`, `surfaces`, `documents`, `web`, `tui` and the rest, plus `../src/node/*/README.md` (`app`, `http`, `plugins`, `surfaces`, `tui`, `workers`). |

## Historical records

Everything under [`history/`](history/) was true when written. All slice specs are built; `slices.md` states the
current build, `design.md` the current rules. The table groups them by kind; [`history/README.md`](history/README.md) and the layer specs carry a Historical
marker, and each book directory carries a provenance note on its rendered cover.

| What it is | Superseded by |
|------------|---------------|
| [`history/slices/slice-*.md`](history/slices/) | The slice specs, one page each, written before each build. All built. `slices.md` for the current state; `design.md` for the rules. |
| [`history/slices/slice-7b/`](history/slices/slice-7b/) | The multi-chapter design brief that preceded the slice 7b spec ("A brief before the slice 7b spec"). Built. |
| [`history/layers/layer-1.md`](history/layers/layer-1.md), [`history/layers/layer-2.md`](history/layers/layer-2.md) | The layer specs of the first bottom-up attempt. L1 is built; L2 was discarded. `src/contracts/README.md`, `src/data/README.md`; `slices.md` for what replaced L2. |
| [`history/books/guide-plugins-hosts/`](history/books/guide-plugins-hosts/) | An earlier tutorial for building on Chord v2. `tutorial/book.md`. |
| [`history/books/plugin-model/`](history/books/plugin-model/) | The design book of the plugin model. `design.md` §21 "The plugin model"; `src/node/plugins/README.md`. |
| [`history/books/plugin-primer/`](history/books/plugin-primer/) | A primer written to explain the plugin model proposal. `plugin-authoring.md`; `design.md` §21. |
| [`history/books/store/`](history/books/store/) | The One Store design book and its walkthrough. `design.md` §9-§10; `src/store/README.md`. |
| [`history/books/dependencies/`](history/books/dependencies/) | The dependency model, with the scenarios it was decided from. `design.md` §3, §5-§7, §17; `src/host/README.md`. |
| [`history/books/durable-observers/`](history/books/durable-observers/) | An explainer on Durable's views and who hears their changes. `design.md` §24. |
| [`history/books/flow-control/`](history/books/flow-control/) | The design note and measurements behind flow control per origin. `design.md` §3 "Flow control", §22; `src/link/README.md`. |
| [`history/books/http-workers/`](history/books/http-workers/) | An explainer on HTTP and workers. `design.md` §23; `src/node/http/README.md`, `src/node/workers/README.md`. |
| [`history/books/theming/`](history/books/theming/) | The proposal for shared styles and themes. `design.md` §23; `src/surfaces/README.md`. |
| [`history/books/i18n/`](history/books/i18n/) | The proposal for messages and languages in the app kit. `design.md` §23 "Messages and languages"; `src/surfaces/README.md`. |
