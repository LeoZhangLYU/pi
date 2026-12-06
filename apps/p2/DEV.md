# p2 development

See [p2 notes](docs/p2-notes.md) for architecture, dev mode and testing, and the [README](README.md) for running,
deployment behind a proxy and sign-in. Production/data directories must not be used for tests. Commit nothing
without approval.

## Server

The server requires Node 22.19+. From the repository root:

```sh
npm install --ignore-scripts
npm run hydrate:model-data
cd apps/p2
```

The server builds the Web UI as one content-named ESM bundle with esbuild (`src/hosts/bundles.ts`) and serves the
page and that bundle from memory to an admitted owner; facets are never imported from the visitor's checkout. A
plugin reload builds the new web bundle before committing the backend and publishes both after the commit; visible
pages poll the manifest every five seconds and reload when its version changes.

## Commands

```sh
npm run dev                  # dev supervisor: plugin changes apply on Reload, runtime changes on Restart
npm start                    # without the dev supervisor
npm run reload [plugins] [--restart]
npm run owner-link [url]     # one-time sign-in link for another device (run on the server's machine)
npm run set-password [user]  # set/change the owner password (P2_PASSWORD or stdin)
npm run check                # Biome + tsc
npm test                     # full suite; browser tests need CHROMIUM_BIN
```

## Dev mode

A watcher only marks plugins dirty; reloads and restarts are explicit (the owner's controls, `npm run reload`, the
`reload_plugins` tool) because it cannot tell when a multi-file edit is finished. Loaded runtime code needs a
restart. The rules, and what a reload keeps, are in [p2 notes](docs/p2-notes.md) **Dev mode**.

## Tests

Tests use fake providers, disposable data and workspace directories and port 0. No production data directory and no
paid provider calls. Browser tests find Chromium through `CHROMIUM_BIN` (or a system Chromium) and are skipped when
there is none. One file, from `apps/p2`:

```sh
node --import ./src/source.ts --test test/p2/<file>.test.ts
```

## Security boundary

The server, its session workers and the plugins' server and worker facets run as the server's OS user with the
process's OS permissions; Chord plugins are server-side code and are not sandboxed. Code mode's model-written scripts
run in a QuickJS sandbox inside the session worker (`CodemodeSandbox`, 256 MiB heap), so only tool calls and script
output reach the model. The data directory, the owner key and tokens, and provider credentials stay private: never
commit or publish them.
