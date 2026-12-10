# Chord docs — history

Everything here is the record of how the rules were decided: mostly written before the build, some reconstructed from
it shortly after. None of it is a current reference: `../design.md` states the current rules, `../slices.md` the build
plan, and `../../src/*/README.md` the per-layer implementation facts. The parent [README](../README.md) says what each
entry is.

The record is grouped by kind:

- `slices/`: the slice specs (`slice-*.md`), written one per build; all were built. `slice-7b/` is the design brief
  written before the slice 7b spec, not a slice spec itself.
- `books/`: the design books, explainers and proposals (`guide-plugins-hosts/`, `plugin-model/`, `plugin-primer/`,
  `store/`, `dependencies/`, `durable-observers/`, `flow-control/`, `http-workers/`, `theming/`, `i18n/`), each
  rendered to an `index.html` beside its `book.md`.
- `layers/`: `layer-1.md` and `layer-2.md`, the specs of the first bottom-up attempt, which was deleted in favour of
  slices.
