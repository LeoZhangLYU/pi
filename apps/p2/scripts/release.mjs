// Release p2 to the deployment host. A release is an immutable copy of this repo under
// <root>/releases/<id>; the `current` symlink points at the live one, and systemd runs
// <root>/current/apps/p2 so switching releases never touches a file in place. Each run:
// local check → upload → npm ci → atomic symlink switch → restart → health check, and a release
// that fails its health check switches back to the previous one and restarts it.
//
// Data is untouched: sessions, settings, credentials and the WeChat login live in the data
// directory (~/.pi/p2 by default), never inside a release.
//
// Usage (from the repo or apps/p2), with apps/p2/release.local.env sourced:
//   node scripts/release.mjs [--skip-check] [--allow-dirty]
//   node scripts/release.mjs status
//   node scripts/release.mjs rollback [<release-id>]
//   node scripts/release.mjs logs
//
// Environment: P2_RELEASE_HOST (ssh target) and P2_RELEASE_ROOT (release root on the host) are required;
// P2_RELEASE_KEEP (releases kept) defaults to 5. The host's values live in apps/p2/release.local.env, which git
// ignores: see .pi/skills/p2-release.md.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const appRoot = join(repoRoot, "apps/p2");
const host = process.env.P2_RELEASE_HOST;
const root = process.env.P2_RELEASE_ROOT;
const keep = Number(process.env.P2_RELEASE_KEEP ?? 5);
const service = "p2.service";
const healthUrl = "http://127.0.0.1:8788/owner";
const sshOptions = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const remoteNodePath = "export PATH=$HOME/.local/node/bin:$PATH";

const log = (message) => console.log(`p2 release: ${message}`);

/** Runs one command on the deployment host; a non-zero exit throws with the remote stderr. */
function remote(command) {
	return execFileSync("ssh", [...sshOptions, host, command], { encoding: "utf8" }).trim();
}

/** Runs a command on the deployment host with the service's node on PATH. */
function remoteNode(command) {
	return remote(`${remoteNodePath}; ${command}`);
}

function git(...args) {
	return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function timestamp() {
	return new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
}

function releases() {
	const listing = remote(`ls -1dt ${root}/releases/*/ 2>/dev/null || true`);
	return listing === ""
		? []
		: listing
				.split("\n")
				.map((line) => line.replace(/\/$/, "").split("/").pop())
				.filter(Boolean);
}

function currentRelease() {
	return remote(`readlink -f ${root}/current || true`);
}

/** Points `current` at a release with a rename, so a reader never sees a missing link. */
function switchTo(id) {
	remote(`cd ${root} && ln -sfn releases/${id} .current-next && mv -T .current-next current`);
}

function restart() {
	remote(`sudo systemctl restart ${service}`);
}

/** Waits until the sign-in page answers 200; throws when it does not within 30 s. */
function waitHealthy() {
	remote(
		`for i in $(seq 1 60); do code=$(curl -s -o /dev/null -w '%{http_code}' ${healthUrl}); [ "$code" = 200 ] && exit 0; sleep 0.5; done; exit 1`,
	);
}

function journalTail(lines = 30) {
	try {
		return remote(`sudo journalctl -u ${service} -n ${lines} --no-pager -o cat`);
	} catch {
		return "(journal unavailable)";
	}
}

/** Switches to `id`, restarts, and health-checks; on failure switches back to `fallback` (when given). */
function activate(id, fallback) {
	switchTo(id);
	restart();
	try {
		waitHealthy();
		log(`release ${id} is live`);
		return true;
	} catch {
		console.error(`p2 release: ${id} failed its health check`);
		console.error(journalTail());
		if (fallback) {
			log(`rolling back to ${fallback}`);
			switchTo(fallback.split("/").pop());
			restart();
			try {
				waitHealthy();
				log(`rolled back to ${fallback}`);
			} catch {
				console.error("p2 release: the fallback release is not healthy either");
				console.error(journalTail());
			}
		}
		return false;
	}
}

function release(flags) {
	const sha = git("rev-parse", "--short=12", "HEAD");
	const dirty = git("status", "--porcelain").length > 0;
	if (dirty && !flags.allowDirty)
		throw new Error(`the working tree is dirty (${sha}); commit first or pass --allow-dirty`);
	if (!flags.skipCheck) {
		log("running the local check (npm run check)");
		execFileSync("npm", ["run", "check"], { cwd: appRoot, stdio: "inherit" });
	}
	const id = `${timestamp()}-${sha}${dirty ? "-dirty" : ""}`;
	log(`cutting release ${id}`);

	remote(`mkdir -p ${root}/releases`);
	execFileSync(
		"rsync",
		[
			"-a",
			"--exclude",
			"node_modules",
			"--exclude",
			".git",
			"--exclude",
			".artifacts",
			"--exclude",
			".claude",
			"--exclude",
			"packages/env/daemon/target",
			"--exclude",
			"release.local.*",
			`${repoRoot}/`,
			`${host}:${root}/releases/${id}/`,
		],
		{ stdio: "inherit" },
	);

	log("installing dependencies on the host (npm ci)");
	remoteNode(`cd ${root}/releases/${id} && npm ci --ignore-scripts --no-audit --no-fund`);

	const manifest = { id, sha, dirty, createdAt: new Date().toISOString(), host, root };
	const staging = mkdtempSync(join(tmpdir(), "p2-release-"));
	try {
		const file = join(staging, "release.json");
		writeFileSync(file, `${JSON.stringify(manifest, null, "\t")}\n`);
		execFileSync("scp", ["-q", ...sshOptions, file, `${host}:${root}/releases/${id}/release.json`]);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}

	const previous = currentRelease();
	if (!activate(id, previous || undefined)) process.exitCode = 1;

	remote(`cd ${root}/releases && ls -1dt */ | tail -n +${keep + 1} | xargs -r rm -rf`);
	log(`kept the newest ${keep} releases`);
}

function status() {
	const current = currentRelease();
	const active = remote(`systemctl is-active ${service} || true`);
	console.log(`current: ${current === "" ? "(none)" : current}`);
	console.log(`service: ${active}`);
	for (const id of releases()) {
		let manifest = "";
		try {
			manifest = remote(`cat ${root}/releases/${id}/release.json 2>/dev/null || true`).replace(/\s+/g, " ");
		} catch {}
		const marker = current.endsWith(`/releases/${id}`) ? "*" : " ";
		console.log(`${marker} ${id}${manifest === "" ? "" : `  ${manifest}`}`);
	}
}

function rollback(args) {
	const current = currentRelease();
	const target = args[0] ?? releases().find((id) => !current.endsWith(`/releases/${id}`));
	if (!target) throw new Error(`no release to roll back to${current === "" ? "" : ` from ${current}`}`);
	if (target === current.split("/").pop()) throw new Error(`${target} is already live`);
	if (!activate(target, current || undefined)) process.exitCode = 1;
}

function logs() {
	execFileSync("ssh", [...sshOptions, host, `sudo journalctl -u ${service} -n 100 --no-pager -o cat`], {
		stdio: "inherit",
	});
}

const argv = process.argv.slice(2);
const command = argv.find((arg) => !arg.startsWith("--")) ?? "release";
const args = argv.filter((arg) => arg !== command);
const flags = {
	skipCheck: args.includes("--skip-check"),
	allowDirty: args.includes("--allow-dirty"),
};
try {
	if (!host || !root)
		throw new Error(
			"P2_RELEASE_HOST and P2_RELEASE_ROOT must be set; load them first: source apps/p2/release.local.env",
		);
	switch (command) {
		case "release":
			release(flags);
			break;
		case "status":
			status();
			break;
		case "rollback":
			rollback(args.filter((arg) => !arg.startsWith("--")));
			break;
		case "logs":
			logs();
			break;
		default:
			throw new Error(`unknown command "${command}" (release, status, rollback, logs)`);
	}
} catch (error) {
	console.error(`p2 release: ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
}
