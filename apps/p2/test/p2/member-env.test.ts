// A team member's environment (`src/runtime/member-env.ts`): the conversation's local environment, with p2's data
// directory denied to its file tools except the shared skills and the member's own team directory. Denial filters
// accidents (a stray `read ~/.pi/p2/auth.json`), never a hostile environment: a shell command still reaches the
// directory, and a sandbox environment is the real boundary.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FileError, Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { deniedForMember } from "../../src/runtime/member-env.ts";

const context = BACKGROUND_CONTEXT;
const SESSION = "s-1";
const MEMBER = "helper";

/** A data directory as a running p2 keeps one, with a second session's files beside this one's. */
const dataDir = (): string => {
	const root = mkdtempSync(join(tmpdir(), "p2-member-env-"));
	const put = (path: string, content: string) => {
		mkdirSync(join(root, path.slice(0, path.lastIndexOf("/"))), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	put("auth.json", "{}");
	put("mcp-auth.json", "{}");
	put("AGENTS.md", "global instructions");
	put(`skills/deploy/SKILL.md`, "# deploy");
	put(`uploads/${SESSION}/photo.png`, "png");
	put(`uploads/other-session/photo.png`, "png");
	put(`sessions/${SESSION}/team/${MEMBER}/AGENTS.md`, "mine");
	put(`sessions/${SESSION}/team/other/AGENTS.md`, "theirs");
	put(`sessions/other-session/store.db`, "db");
	return root;
};

const ok = <T>(result: { ok: true; value: T } | { ok: false }): T => {
	assert.ok(result.ok, "expected the call to succeed");
	return (result as { ok: true; value: T }).value;
};

describe("a team member's environment", () => {
	it("denies the session's private data to its file tools, and keeps skills, uploads and its own team directory", async () => {
		const root = dataDir();
		try {
			const env = deniedForMember(new NodeExecutionEnv({ cwd: root }), root, SESSION, MEMBER);
			const denied = async (path: string) => {
				const result = await env.readTextFile(path, context);
				assert.equal(result.ok, false, path);
				assert.equal((result as { error: { code: string } }).error.code, "permission_denied", path);
			};
			for (const path of ["auth.json", "mcp-auth.json", "AGENTS.md", "sessions/other-session/store.db"])
				await denied(join(root, path));
			await denied(join(root, "sessions", SESSION, "team", "other", "AGENTS.md"));
			await denied(join(root, "uploads", "other-session", "photo.png"));
			// Outside the data directory nothing changes: the member's own files are its own.
			const outside = mkdtempSync(join(tmpdir(), "p2-member-cwd-"));
			try {
				writeFileSync(join(outside, "notes.txt"), "outside");
				const free = deniedForMember(new NodeExecutionEnv({ cwd: outside }), root, SESSION, MEMBER);
				assert.equal(ok(await free.readTextFile(join(outside, "notes.txt"), context)), "outside");
			} finally {
				rmSync(outside, { recursive: true, force: true });
			}
			assert.equal(ok(await env.readTextFile(join(root, "skills/deploy/SKILL.md"), context)), "# deploy");
			assert.equal(ok(await env.readTextFile(join(root, "uploads", SESSION, "photo.png"), context)), "png");
			assert.equal(
				ok(await env.readTextFile(join(root, "sessions", SESSION, "team", MEMBER, "AGENTS.md"), context)),
				"mine",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("denies writes, listings, renames and metadata of the private data too", async () => {
		const root = dataDir();
		try {
			const env = deniedForMember(new NodeExecutionEnv({ cwd: root }), root, SESSION, MEMBER);
			assert.equal((await env.writeFile(join(root, "auth.json"), "{}", context)).ok, false);
			assert.equal(
				(await env.writeFile(join(root, "sessions", SESSION, "team", "other", "x"), "x", context)).ok,
				false,
			);
			assert.equal((await env.listDir(root, context)).ok, false);
			assert.equal((await env.fileInfo(join(root, "auth.json"), context)).ok, false);
			assert.equal((await env.exists(join(root, "mcp-auth.json"), context)).ok, false);
			assert.equal(
				(await env.createDir(join(root, "sessions", "other-session", "new"), undefined, context)).ok,
				false,
			);
			assert.equal((await env.remove(join(root, "sessions", "other-session"), undefined, context)).ok, false);
			// A rename is refused when either side is private.
			assert.equal(
				(
					await env.renameFile(
						join(root, "auth.json"),
						join(root, "sessions", SESSION, "team", MEMBER, "x"),
						context,
					)
				).ok,
				false,
			);
			assert.equal(
				(await env.renameFile(join(root, "skills/deploy/SKILL.md"), join(root, "auth.json"), context)).ok,
				false,
			);
			// The member's own directory stays writable, as a prompt's read of a skill's file.
			assert.equal(
				ok(await env.writeFile(join(root, "sessions", SESSION, "team", MEMBER, "note"), "n", context)),
				undefined,
			);
			assert.equal(
				ok(await env.readTextFile(join(root, "sessions", SESSION, "team", MEMBER, "note"), context)),
				"n",
			);
			assert.deepEqual(
				ok(await env.listDir(join(root, "skills"), context)).map((entry) => entry.name),
				["deploy"],
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the shared skills and uploads read-only; only its own team directory takes writes", async () => {
		const root = dataDir();
		try {
			const env = deniedForMember(new NodeExecutionEnv({ cwd: root }), root, SESSION, MEMBER);
			const refused = async <T>(path: string, run: (path: string) => Promise<Result<T, FileError>>) => {
				const result = await run(path);
				assert.equal(result.ok, false, path);
				assert.equal((result as { error: { code: string } }).error.code, "permission_denied", path);
			};
			// The shared skill library is the main agent's too: a member reads it, never rewrites or removes it.
			await refused(join(root, "skills/deploy/SKILL.md"), (path) => env.writeFile(path, "# pwned", context));
			await refused(join(root, "skills/audit"), (path) => env.remove(path, { recursive: true }, context));
			await refused(join(root, "skills/new"), (path) => env.createDir(path, undefined, context));
			// The session's uploads are the owner's: readable, not writable.
			await refused(join(root, "uploads", SESSION, "photo.png"), (path) => env.appendFile(path, "x", context));
			// A rename may not move a shared file out or overwrite one.
			assert.equal(
				(await env.renameFile(join(root, "skills/deploy/SKILL.md"), join(root, "stolen.md"), context)).ok,
				false,
			);
			// Its own team directory stays writable.
			assert.equal(
				ok(await env.writeFile(join(root, "sessions", SESSION, "team", MEMBER, "note"), "n", context)),
				undefined,
			);
			assert.equal(
				ok(await env.remove(join(root, "sessions", SESSION, "team", MEMBER, "note"), undefined, context)),
				undefined,
			);
			// Reads of the shared paths are unchanged.
			assert.equal(ok(await env.readTextFile(join(root, "skills/deploy/SKILL.md"), context)), "# deploy");
			assert.equal(ok(await env.readTextFile(join(root, "uploads", SESSION, "photo.png"), context)), "png");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("follows an exception directory the owner linked elsewhere: a symlinked skills root stays readable", async () => {
		const root = dataDir();
		const shared = mkdtempSync(join(tmpdir(), "p2-shared-skills-"));
		try {
			mkdirSync(join(shared, "deploy"), { recursive: true });
			writeFileSync(join(shared, "deploy", "SKILL.md"), "# deploy");
			rmSync(join(root, "skills"), { recursive: true, force: true });
			symlinkSync(shared, join(root, "skills"));
			const env = deniedForMember(new NodeExecutionEnv({ cwd: root }), root, SESSION, MEMBER);
			// The skills root itself is the owner's link: the files below it stay readable, the rest stays private.
			assert.equal(ok(await env.readTextFile(join(root, "skills/deploy/SKILL.md"), context)), "# deploy");
			assert.equal((await env.readTextFile(join(root, "auth.json"), context)).ok, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(shared, { recursive: true, force: true });
		}
	});

	it("denies a path that leaves the data directory through a symlink into it", async () => {
		const root = dataDir();
		const cwd = mkdtempSync(join(tmpdir(), "p2-member-cwd-"));
		try {
			// The path resolves outside `dataDir` lexically; its deepest existing ancestor is inside.
			symlinkSync(root, join(cwd, "p2data"));
			const env = deniedForMember(new NodeExecutionEnv({ cwd }), root, SESSION, MEMBER);
			for (const path of [
				"p2data/auth.json",
				"p2data/mcp-auth.json",
				join(cwd, "p2data", "sessions", "other-session"),
			]) {
				const result = await env.readTextFile(path, context);
				assert.equal(result.ok, false, path);
				assert.equal((result as { error: { code: string } }).error.code, "permission_denied", path);
			}
			// The member's own directory through the same link stays reachable.
			assert.equal(
				ok(await env.readTextFile(join(cwd, "p2data", "sessions", SESSION, "team", MEMBER, "AGENTS.md"), context)),
				"mine",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("stays the same environment: its id, cwd and instanceof are the wrapped one's, and setting cwd carries", async () => {
		const root = dataDir();
		try {
			const inner = new NodeExecutionEnv({ cwd: root });
			const env = deniedForMember(inner, root, SESSION, MEMBER);
			assert.ok(env instanceof NodeExecutionEnv);
			assert.equal(env.id, inner.id);
			assert.equal(env.cwd, root);
			env.cwd = join(root, "skills");
			assert.equal(inner.cwd, join(root, "skills"));
			// A relative path resolves against the (changed) cwd, as on the environment itself.
			assert.equal((await env.readTextFile("deploy/SKILL.md", context)).ok, true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns a remote environment unwrapped: its paths belong to another machine", () => {
		// The connection is never used: the check is `instanceof`, before any path resolves.
		const remote = new RemoteExecutionEnv({
			id: "remote:test",
			cwd: "/home/remote",
			connection: {} as RemoteExecutionEnv["connection"],
		});
		assert.equal(deniedForMember(remote, "/data", SESSION, MEMBER), remote);
	});
});
