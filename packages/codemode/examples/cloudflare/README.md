# pi-codemode on Cloudflare

This example has two Workers:

- **`sandbox/`** deploys `CodemodeSandboxDurableObject` as its own Worker, `pi-codemode-sandbox`.
  Scripts run there, in a separate isolate.
- **`agent/`** has a `Session` Durable Object that owns the tools. It runs scripts through
  `RemoteCodemodeSandbox`, which keeps the tools and results in `Session` while the sandbox Worker
  runs the VM.

The [README of the package](../../README.md#usage-on-cloudflare-workers) explains why the
sandbox must be a separate Worker, and which limits apply.

## Try it locally

Neither directory has its own `package.json`: dependencies resolve from the repository's npm workspace, so
`npm install --ignore-scripts` once at the repository root is enough, and `wrangler` runs through `npx`. Each directory
holds a Worker source and its Wrangler config: `agent/src/index.ts` and `agent/wrangler.jsonc`, `sandbox/src/index.ts`
and `sandbox/wrangler.jsonc`.

Start both Workers in one process:

```sh
npx wrangler dev -c agent/wrangler.jsonc -c sandbox/wrangler.jsonc
curl -X POST http://localhost:8787 --data 'const n = await tools.count({ add: 2 }); text("n=" + n); return n'
```

## Deploy

Deploy the sandbox first, because the agent's binding refers to it by name:

```sh
(cd sandbox && npx wrangler deploy)
(cd agent && npx wrangler deploy)
```
