# Durable docs

`packages/durable` is the durable agent harness. This directory holds the normative specification, one active design
draft, and the design record of what was built.

## Current references

| File | What it is | For |
| --- | --- | --- |
| [spec.md](spec.md) | The normative specification: contracts, semantics, persistence | anyone changing Durable |

[suspendable/](suspendable/) is the suspendable-work design: [spec.md](suspendable/spec.md) records the owner's
decisions and [book.md](suspendable/book.md) is the explainer, rendered as `suspendable/index.html`. It is a draft —
nothing in it is built — and where it disagrees with the spec, [spec.md](spec.md) wins until it lands.

## Historical records

| File | What it records | Superseded by / note |
| --- | --- | --- |
| [history/group-commit.md](history/group-commit.md) | The group-commit design (implemented in 1.5.0) | Current rules: [spec.md](spec.md) §4, §10.1 |
