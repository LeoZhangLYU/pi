# Chord docs

Documents for `@earendil-works/chord`; the package starts at [the README](../../README.md). This directory holds the
current references and, kept as history, the specs, proposals and explainers that led to them.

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

| File or directory | What it is | Superseded by |
|-------------------|------------|---------------|
| `slice-*.md` | The slice specs, one page each, written before each build. All built. | `slices.md` for the current state; `design.md` for the rules. |
| [`slice-7b/`](slice-7b/) | Working notes for slice 7b, before its spec. | `slice-7b.md`; `design.md` §21. |
| [`layer-1.md`](layer-1.md), [`layer-2.md`](layer-2.md) | The layer specs of the first bottom-up attempt. L1 is built; L2 was discarded. | `src/contracts/README.md`, `src/data/README.md`; `slices.md` for what replaced L2. |
| [`guide-plugins-hosts/`](guide-plugins-hosts/) | An earlier tutorial for building on Chord v2. | `tutorial/book.md`. |
| [`plugin-model/`](plugin-model/) | The design book of the plugin model. | `design.md` §21 "The plugin model"; `src/node/plugins/README.md`. |
| [`plugin-primer/`](plugin-primer/) | A primer written to explain the plugin model proposal. | `plugin-authoring.md`; `design.md` §21. |
| [`store/`](store/) | The One Store design book and its walkthrough. | `design.md` §9-§10; `src/store/README.md`. |
| [`dependencies/`](dependencies/) | The dependency model, with the scenarios it was decided from. | `design.md` §3, §5-§7, §17; `src/host/README.md`. |
| [`durable-observers/`](durable-observers/) | An explainer on Durable's views and who hears their changes. | `design.md` §24. |
| [`flow-control/`](flow-control/) | The design note and measurements behind flow control per origin. | `design.md` §3 "Flow control", §22; `src/link/README.md`. |
| [`http-workers/`](http-workers/) | An explainer on HTTP and workers. | `design.md` §23; `src/node/http/README.md`, `src/node/workers/README.md`. |
| [`theming/`](theming/) | The proposal for shared styles and themes. | `design.md` §23; `src/surfaces/README.md`. |
| [`i18n/`](i18n/) | The proposal for messages and languages in the app kit. | `design.md` §23 "Messages and languages"; `src/surfaces/README.md`. |
