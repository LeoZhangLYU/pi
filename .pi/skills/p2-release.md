---
name: p2-release
description: "Deploy p2 (apps/p2) to its host: cut an immutable release, switch current, restart, health-check, roll back. Use when deploying, rolling back, or inspecting p2's server releases."
---

# Deploying p2 to its host

Paths are relative to the repo root. The deployment host's address, paths and TLS setup are **not** in this repo:
they live in local files that git ignores.

## Secrets, always first

Before anything else, load the local files:

1. Read `apps/p2/release.local.md`: the host's topology, provisioning and access notes.
2. In every shell that runs the release script:
   ```bash
   source apps/p2/release.local.env
   ```
   It sets `P2_RELEASE_HOST` and `P2_RELEASE_ROOT` (both required, the script has no defaults for them);
   `P2_RELEASE_KEEP` defaults to 5. `P2_DOMAIN` is not read by the script.

If either file is missing, stop and ask the owner for them. Never write the host's address, the domain or the data
directory into a committed file, a commit message or a PR description. The repo is public.

## The release model

The host runs p2 from an immutable release directory, never from a working tree:

```
<root>/
  releases/<timestamp>-<sha>[-dirty]/   one release: the repo at that commit
  current -> releases/<timestamp>-<sha>/   what systemd runs (apps/p2 under it)
```

Data (sessions, settings, model credentials, the WeChat login, scheduled tasks) lives in the host's p2 data directory
(`~/.pi/p2` there) and is never part of a release: a release only changes code, so switching one never touches live
data.

## Running a release

From the repo (also `npm run release` in `apps/p2`; source the env file first):

```bash
node apps/p2/scripts/release.mjs            # cut, activate, verify a release
node apps/p2/scripts/release.mjs status     # what is live, which releases exist
node apps/p2/scripts/release.mjs rollback   # switch to the previous release
node apps/p2/scripts/release.mjs logs       # journal of the p2 service
```

One `release` run does, in order:

1. **Preflight.** Refuses a dirty working tree unless `--allow-dirty` (a release should be a named commit). Runs
   `npm run check` (biome + tsc) so a broken build never leaves the machine.
2. **Cut.** rsyncs the repo (minus `node_modules`, `.git`, build caches and the local `release.local.*` secrets) into
   `releases/<timestamp>-<sha>/` and writes `release.json` (id, sha, dirty, createdAt).
3. **Install.** `npm ci --ignore-scripts` inside the new release.
4. **Switch.** `current` moves to the new release with a rename (`mv -T`), so a reader never sees a missing link; then
   the service restarts.
5. **Verify.** Polls the host's `/owner` endpoint on `127.0.0.1:8788` until it answers 200 (30 s budget).
6. **Roll back on failure.** If the health check fails, the journal tail is printed and `current` switches back to the
   previous release, which is restarted and verified the same way.
7. **Prune.** Keeps the newest `P2_RELEASE_KEEP` (default 5) releases.

Environment: `P2_RELEASE_HOST` (ssh target) and `P2_RELEASE_ROOT` (release root on the host) are **required**;
`P2_RELEASE_KEEP` defaults to 5.

Deploy only commits: after the fixes are committed, run without `--allow-dirty`. `--allow-dirty` exists for smoke
tests of uncommitted work and names the release `<sha>-dirty`.

## After deploying

Check that the server came back with the code you meant to ship: the health endpoint answering 200 only proves it
started. For behaviour changes, verify on the host against the live release (e.g. a small script run with the host's
node that imports the released file), then delete the script. Remember data files are not migrated by a deploy: a
release must read the previous release's data files, which is why file stores accept fields they do not know.

## First-time provisioning

Already done on this host; the details are in `apps/p2/release.local.md`. When setting up a new host, follow that file:
Node, registry, the systemd unit (working directory `<root>/current/apps/p2`, `PORT` and `P2_ALLOWED_HOSTS`), the TLS
reverse proxy, model credentials, and the WeChat account files (only one machine may poll a bot token).
