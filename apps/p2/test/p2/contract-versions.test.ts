// Pages and plugins built before a deploy keep working: the providers of `Sessions`, `SessionTree` and `Catalog`
// still bind the versions released before `/tree` and its branch labels, through their `accepts`, and map the current
// state and results back. The old contracts below are copied verbatim from the releases that bundled them
// (`Sessions` v3 and `Catalog` v2 from 0a730c8a7, `Sessions` v4, `Catalog` v3 and `SessionTree` v1 from e88525506,
// `Sessions` v5 from 9ff0ebfd0, `Envs` v1 from 2a32a605a and v2 from d07548004; `SessionStatus` v1 and `Subagents` v2
// as released before the cost display was removed and the team came), so their fingerprints are the ones old bundles
// send. `SessionMetrics` is gone (the viewer count): nothing serves it, so there is no old version to bind.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { arr, bool, int, nul, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import {
	BACKGROUND_CONTEXT,
	DirectoryListingSchema,
	evolve,
	LocationSchema,
	literal,
	local,
	ModelRefSchema,
	method,
	param,
	propertiesOf,
	record,
	remote,
	serverHost,
	sessionHost,
	ThinkingLevelSchema,
} from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { PeerConversation } from "../../plugins/conversations/contract.ts";
import { Envs, EnvTestSchema, SandboxStatusSchema } from "../../plugins/envs/contract.ts";
import { SandboxMountSchema, SshEnvConfigSchema } from "../../plugins/envs/schema.ts";
import { CustomProviders } from "../../plugins/models/contract.ts";
import { CreateSchema, MAX_TITLE, type Session, Sessions } from "../../plugins/sessions/contract.ts";
import { SessionStatus } from "../../plugins/status/contract.ts";
import { Subagents } from "../../plugins/subagents/contract.ts";
import { SessionTree } from "../../plugins/tree/contract.ts";
import type { Host } from "../../src/runtime/chord.ts";
import { bound, boundIn, type Fixture, hire, holdIn, poll, startFixture, until } from "./helpers.ts";

const Id = obj({ id: str() });
const Title = str({ minLength: 1, maxLength: MAX_TITLE });

/** 0a730c8a7's `SessionSchema`. */
const SessionSchemaV3 = obj({
	id: str(),
	env: opt(union([str(), nul()])),
	cwd: str(),
	title: str(),
	createdAt: num(),
	updatedAt: num(),
	archivedAt: union([num(), nul()]),
	pinned: bool(),
	model: ModelRefSchema,
	thinkingLevel: str(),
});

/** e88525506's `BranchSchema` and `SessionSchema`. */
const BranchSchemaV4 = obj({ conversation: int({ minimum: 1 }), label: str() });
const SessionSchemaV4 = obj({
	id: str(),
	env: opt(union([str(), nul()])),
	cwd: str(),
	title: str(),
	createdAt: num(),
	updatedAt: num(),
	archivedAt: union([num(), nul()]),
	pinned: bool(),
	model: ModelRefSchema,
	thinkingLevel: str(),
	main: int({ minimum: 1 }),
	branches: arr(BranchSchemaV4),
});

/** `Sessions` as 0a730c8a7 declared it. */
const SessionsV3 = remote("p2.sessions", {
	version: 3,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { sessions: arr(SessionSchemaV3), defaultCwd: str(), defaultEnv: union([str(), nul()]) },
			methods: {
				create: method(CreateSchema, SessionSchemaV3),
				relocate: method(obj({ id: str(), cwd: str({ minLength: 1 }), env: union([str(), nul()]) })),
				rename: method(obj({ id: str(), title: Title })),
				pin: method(obj({ id: str(), pinned: bool() })),
				archive: method(Id),
				restore: method(Id),
				clone: method(Id, SessionSchemaV3),
				fork: method(
					obj({ id: str(), conversation: int({ minimum: 1 }), before: int({ minimum: 1 }) }),
					SessionSchemaV3,
				),
			},
		},
		guest: { state: { sessions: arr(SessionSchemaV3) } },
		worker: {
			state: { session: union([SessionSchemaV3, nul()]) },
			methods: {
				renameSelf: method(obj({ title: Title }), obj({ previous: str() })),
				configureSelf: method(obj({ model: opt(ModelRefSchema), thinkingLevel: opt(ThinkingLevelSchema) })),
			},
		},
	},
});

/** `Sessions` as e88525506 declared it. */
const SessionsV4 = remote("p2.sessions", {
	version: 4,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { sessions: arr(SessionSchemaV4), defaultCwd: str(), defaultEnv: union([str(), nul()]) },
			methods: {
				create: method(CreateSchema, SessionSchemaV4),
				relocate: method(obj({ id: str(), cwd: str({ minLength: 1 }), env: union([str(), nul()]) })),
				rename: method(obj({ id: str(), title: Title })),
				pin: method(obj({ id: str(), pinned: bool() })),
				archive: method(Id),
				restore: method(Id),
				clone: method(Id, SessionSchemaV4),
				fork: method(
					obj({ id: str(), conversation: int({ minimum: 1 }), before: int({ minimum: 1 }) }),
					SessionSchemaV4,
				),
			},
		},
		guest: { state: { sessions: arr(SessionSchemaV4) } },
		worker: {
			state: { session: union([SessionSchemaV4, nul()]) },
			methods: {
				renameSelf: method(obj({ title: Title }), obj({ previous: str() })),
				configureSelf: method(obj({ model: opt(ModelRefSchema), thinkingLevel: opt(ThinkingLevelSchema) })),
				treeSelf: method(obj({ main: int({ minimum: 1 }), branches: arr(BranchSchemaV4) })),
			},
		},
	},
});

/** 9ff0ebfd0's `BranchSchema` and `SessionSchema`: a branch label may be null. */
const BranchSchemaV5 = obj({ conversation: int({ minimum: 1 }), label: union([str(), nul()]) });
const SessionSchemaV5 = obj({ ...propertiesOf(SessionSchemaV4), branches: arr(BranchSchemaV5) });

/** `Sessions` as 9ff0ebfd0 declared it (before client-chosen IDs and lifecycle operations). */
const SessionsV5 = remote("p2.sessions", {
	version: 5,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { sessions: arr(SessionSchemaV5), defaultCwd: str(), defaultEnv: union([str(), nul()]) },
			methods: {
				create: method(CreateSchema, SessionSchemaV5),
				relocate: method(obj({ id: str(), cwd: str({ minLength: 1 }), env: union([str(), nul()]) })),
				rename: method(obj({ id: str(), title: Title })),
				pin: method(obj({ id: str(), pinned: bool() })),
				archive: method(Id),
				restore: method(Id),
				clone: method(Id, SessionSchemaV5),
				fork: method(
					obj({ id: str(), conversation: int({ minimum: 1 }), before: int({ minimum: 1 }) }),
					SessionSchemaV5,
				),
			},
		},
		guest: { state: { sessions: arr(SessionSchemaV5) } },
		worker: {
			state: { session: union([SessionSchemaV5, nul()]) },
			methods: {
				renameSelf: method(obj({ title: Title }), obj({ previous: str() })),
				configureSelf: method(obj({ model: opt(ModelRefSchema), thinkingLevel: opt(ThinkingLevelSchema) })),
				treeSelf: method(obj({ main: int({ minimum: 1 }), branches: arr(BranchSchemaV5) })),
			},
		},
	},
});

/** `Catalog` as 0a730c8a7 declared it. */
const CatalogV2 = local("p2.catalog", {
	version: 2,
	params: {},
	members: {
		sessions: arr(SessionSchemaV3),
		get: method(Id, SessionSchemaV3),
		create: method(
			obj({
				id: opt(str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" })),
				env: opt(union([str(), nul()])),
				cwd: str(),
				title: str(),
				titleEdited: opt(bool()),
				model: ModelRefSchema,
				thinkingLevel: ThinkingLevelSchema,
			}),
			SessionSchemaV3,
		),
		activity: method(obj({ id: str(), timestamp: num(), firstUserText: opt(str()) })),
		update: method(
			obj({
				id: str(),
				cwd: opt(str()),
				env: opt(union([str(), nul()])),
				title: opt(str()),
				pinned: opt(bool()),
				archived: opt(bool()),
				model: opt(ModelRefSchema),
				thinkingLevel: opt(ThinkingLevelSchema),
			}),
			SessionSchemaV3,
		),
	},
});

/** `Catalog` as e88525506 declared it. */
const CatalogV3 = local("p2.catalog", {
	version: 3,
	params: {},
	members: {
		sessions: arr(SessionSchemaV4),
		get: method(Id, SessionSchemaV4),
		create: method(
			obj({
				id: opt(str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" })),
				env: opt(union([str(), nul()])),
				cwd: str(),
				title: str(),
				titleEdited: opt(bool()),
				model: ModelRefSchema,
				thinkingLevel: ThinkingLevelSchema,
			}),
			SessionSchemaV4,
		),
		activity: method(obj({ id: str(), timestamp: num(), firstUserText: opt(str()) })),
		update: method(
			obj({
				id: str(),
				cwd: opt(str()),
				env: opt(union([str(), nul()])),
				title: opt(str()),
				pinned: opt(bool()),
				archived: opt(bool()),
				model: opt(ModelRefSchema),
				thinkingLevel: opt(ThinkingLevelSchema),
				main: opt(int({ minimum: 1 })),
				branches: opt(arr(BranchSchemaV4)),
			}),
			SessionSchemaV4,
		),
	},
});

/** `SessionTree` as e88525506 declared it. */
const SessionTreeV1 = remote("p2.tree", {
	version: 1,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		owner: {
			methods: {
				tree: method(
					undefined,
					obj({
						nodes: arr(
							obj({
								entry: int({ minimum: 1 }),
								parent: union([int({ minimum: 1 }), nul()]),
								role: union([literal("user"), literal("assistant")]),
								text: str(),
							}),
						),
						main: int({ minimum: 1 }),
						current: union([int({ minimum: 1 }), nul()]),
					}),
				),
				navigate: method(
					obj({ entry: int({ minimum: 1 }) }),
					obj({ conversation: int({ minimum: 1 }), text: union([str(), nul()]) }),
				),
				select: method(obj({ conversation: int({ minimum: 1 }) })),
			},
		},
	},
});

/** The environment configuration of `Envs` v1 and v2: sandboxes without `diskGb` (the SSH schema is unchanged). */
const EnvConfigSchemaV2 = union([
	SshEnvConfigSchema,
	obj({
		type: literal("gondolin"),
		host: str({ minLength: 1, maxLength: 32 }),
		image: opt(str({ minLength: 1, maxLength: 255 })),
		mounts: opt(arr(SandboxMountSchema, { maxItems: 16 })),
		allowHosts: opt(arr(str({ minLength: 1, maxLength: 255 }), { maxItems: 256 })),
		cpus: opt(int({ minimum: 1, maximum: 64 })),
		memoryMb: opt(int({ minimum: 256, maximum: 262144 })),
	}),
]);

/** 2a32a605a's `Envs` (version 1): rows without `users`, `delete` without `force`. */
const EnvName = obj({ name: str() });
const EnvKey = obj({ publicKey: str(), identityFile: str() });
const EnvSummarySchemaV1 = obj({ name: str(), config: EnvConfigSchemaV2, sessions: num(), test: opt(EnvTestSchema) });
const EnvsV1 = remote("p2.envs", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { envs: arr(EnvSummarySchemaV1), failure: union([str(), nul()]) },
			methods: {
				list: method(undefined, arr(EnvSummarySchemaV1)),
				warm: method(),
				save: method(obj({ name: str(), config: EnvConfigSchemaV2 })),
				delete: method(EnvName),
				test: method(EnvName, EnvTestSchema),
				acceptHostKey: method(obj({ name: str(), lines: arr(str()) })),
				forgetHostKey: method(EnvName),
				generateKey: method(EnvName, EnvKey),
				uploadKey: method(obj({ name: str(), key: str({ maxLength: 16384 }) }), EnvKey),
				publicKey: method(EnvName, union([str(), nul()])),
				listDirectory: method(obj({ env: opt(str()), path: str() }), DirectoryListingSchema),
				sandboxStatus: method(EnvName, SandboxStatusSchema),
				sandboxStart: method(EnvName, SandboxStatusSchema),
				sandboxStop: method(EnvName, SandboxStatusSchema),
			},
		},
	},
});

/** d07548004's `Envs` (version 2): rows with `users`, `delete` with `force`, sandboxes without `diskGb`. */
const EnvsV2 = evolve(EnvsV1, (e) =>
	e
		.state(
			"owner",
			"envs",
			arr(
				obj({
					name: str(),
					config: EnvConfigSchemaV2,
					sessions: num(),
					users: opt(arr(obj({ id: str(), title: str(), main: num(), archived: bool() }))),
					test: opt(EnvTestSchema),
				}),
			),
		)
		.result(
			"list",
			arr(
				obj({
					name: str(),
					config: EnvConfigSchemaV2,
					sessions: num(),
					users: opt(arr(obj({ id: str(), title: str(), main: num(), archived: bool() }))),
					test: opt(EnvTestSchema),
				}),
			),
		)
		.args("delete", obj({ name: str(), force: opt(bool()) })),
);

/** `SessionStatus` version 1, as released before the cost display was removed: statuses and reports with `usage`. */
const SessionStatusV1 = remote("p2.session-status", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		reader: {
			state: {
				statuses: record(
					obj({ running: bool(), error: opt(str()), usage: opt(unknown()), tasks: num(), busy: arr(num()) }),
				),
			},
		},
		reporter: { methods: { report: method(obj({ tasks: num(), busy: arr(num()), usage: opt(unknown()) })) } },
	},
});

/** `Subagents` version 2, as released before the team: children without roles. */
const SubagentsV2 = remote("p2.subagents", {
	version: 2,
	params: {},
	hostAddress: serverHost,
	variants: {
		reader: {
			state: {
				children: record(
					arr(
						obj({
							name: str(),
							kind: opt(literal("agent")),
							callId: opt(str()),
							archived: opt(bool()),
							conversationId: num(),
							model: str(),
							thinkingLevel: str(),
							tools: arr(str()),
							location: opt(LocationSchema),
							lastEntryId: num(),
						}),
					),
				),
			},
		},
		reporter: {
			methods: {
				report: method(
					obj({
						children: arr(
							obj({
								name: str(),
								kind: opt(literal("agent")),
								callId: opt(str()),
								archived: opt(bool()),
								conversationId: num(),
								model: str(),
								thinkingLevel: str(),
								tools: arr(str()),
								location: opt(LocationSchema),
								lastEntryId: num(),
							}),
						),
					}),
				),
			},
		},
	},
});

/** `PeerConversation` as before v4: `answer` carries no run failure. */
const PeerAnswerSchemaV3 = obj({
	text: opt(str()),
	busy: bool(),
	truncated: bool(),
	limited: bool(),
	entryId: opt(num()),
});
const PeerConversationV3 = remote("p2.peer-conversation", {
	version: 3,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		broker: {
			methods: {
				send: method(
					obj({
						source: str(),
						title: str(),
						requestId: str(),
						message: str(),
						followUp: opt(bool()),
						origin: opt(literal("owner")),
					}),
					obj({ submissionId: num() }),
				),
				answer: method(obj({ after: opt(num()) }), PeerAnswerSchemaV3),
				stop: method(undefined, obj({ stopped: bool() })),
			},
		},
	},
});

/** `CustomProviders` as a1e's predecessor (version 1) declared it: models with only id and name, no compat. */
const CustomProviderModelV1 = obj({
	id: str({ minLength: 1, maxLength: 300 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
});
const CustomProviderV1 = obj({
	id: str(),
	name: str(),
	baseUrl: str(),
	api: str(),
	models: arr(CustomProviderModelV1),
	storedKey: bool(),
	configuredKey: bool(),
});
const CustomProviderInputV1 = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
	baseUrl: str({ minLength: 1 }),
	api: str({ minLength: 1 }),
	models: arr(CustomProviderModelV1, { minItems: 1, maxItems: 500 }),
});
const CustomProvidersV1 = remote("p2.custom-providers", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { providers: arr(CustomProviderV1) },
			methods: {
				add: method(
					obj({
						provider: CustomProviderInputV1,
						apiKey: opt(str({ minLength: 1, maxLength: 10_000 })),
					}),
				),
				update: method(
					obj({
						provider: CustomProviderInputV1,
						apiKey: opt(str({ minLength: 1, maxLength: 10_000 })),
						clearKey: opt(bool()),
					}),
				),
				remove: method(obj({ id: str({ minLength: 1 }) })),
				discover: method(
					obj({
						baseUrl: str({ minLength: 1 }),
						api: str({ minLength: 1 }),
						apiKey: opt(str({ maxLength: 10_000 })),
					}),
					obj({ models: arr(CustomProviderModelV1) }),
				),
			},
		},
	},
});

describe("older contract versions against the current server (fake provider)", () => {
	let fixture: Fixture;
	let owner: Host;
	let session: Session;
	let branch: number;

	before(async () => {
		fixture = await startFixture();
		owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		session = await sessions.create({ cwd: fixture.workspace, title: "Versions" }, BACKGROUND_CONTEXT);
		const chat = await holdIn(owner, Chat, { session: session.id, conversation: 1 }, "participant");
		await chat.send({ text: "hello", requestId: "hello" }, BACKGROUND_CONTEXT);
		await until(chat.view, (view) => JSON.stringify(view?.entries ?? []).includes("Echo: hello"));
		chat.release();
		const status = await holdIn(owner, SessionStatus, {}, "reader");
		await until(status.statuses, (value) => value?.[session.id]?.tasks === 0);
		status.release();
		// Editing the first message: a new branch labelled "hello"; conversation 1 keeps null (the session title).
		const tree = await holdIn(owner, SessionTree, { session: session.id }, "owner");
		const first = (await tree.tree(BACKGROUND_CONTEXT)).nodes.find((node) => node.role === "user")!;
		branch = (await tree.navigate({ entry: first.entry }, BACKGROUND_CONTEXT)).conversation;
		await until(sessions.sessions, (rows) => rows.some((row) => row.id === session.id && row.branches.length === 2));
		tree.release();
		sessions.release();
	});
	after(async () => {
		await fixture?.close();
	});

	it("binds Sessions v5: rows as they are, create answered with its row", async () => {
		const ref = await boundIn(owner, SessionsV5, {}, "owner");
		const rows = await until(ref.sessions, (list) => list.some((row) => row.id === session.id));
		assert.equal(rows.find((each) => each.id === session.id)?.main, branch);
		const created = await ref.create({ cwd: fixture.workspace, title: "From a v5 tab" }, BACKGROUND_CONTEXT);
		assert.equal(created.title, "From a v5 tab");
		ref.release();
	});

	it("binds Sessions v4: a null branch label reads as the session title", async () => {
		const ref = await boundIn(owner, SessionsV4, {}, "owner");
		const rows = await until(ref.sessions, (list) => list.some((row) => row.id === session.id));
		const row = rows.find((each) => each.id === session.id)!;
		assert.equal(row.main, branch);
		assert.deepEqual(row.branches, [
			{ conversation: branch, label: "hello" },
			{ conversation: 1, label: "Versions" },
		]);
		ref.release();
	});

	it("binds Sessions v3: rows without main and branches, also in method results", async () => {
		const ref = await boundIn(owner, SessionsV3, {}, "owner");
		const rows = await until(ref.sessions, (list) => list.some((row) => row.id === session.id));
		const row = rows.find((each) => each.id === session.id)!;
		assert.equal(row.title, "Versions");
		assert.equal("main" in row || "branches" in row, false);
		const created = await ref.create({ cwd: fixture.workspace, title: "From an old tab" }, BACKGROUND_CONTEXT);
		assert.equal(created.title, "From an old tab");
		assert.equal("main" in created || "branches" in created, false);
		ref.release();
	});

	it("binds SessionTree v1: the tree without labels", async () => {
		const ref = await boundIn(owner, SessionTreeV1, { session: session.id }, "owner");
		const tree = await ref.tree(BACKGROUND_CONTEXT);
		assert.deepEqual(Object.keys(tree).sort(), ["current", "main", "nodes"]);
		assert.equal(tree.main, branch);
		assert.equal(tree.nodes.length, 2, "conversation 1's message and answer");
		for (const node of tree.nodes) assert.deepEqual(Object.keys(node).sort(), ["entry", "parent", "role", "text"]);
		ref.release();
	});

	it("binds Envs v1: rows without users; its delete is never forced", async () => {
		const current = await holdIn(owner, Envs, {}, "owner");
		await current.save({ name: "old-tab", config: { type: "ssh", host: "old.example" } }, BACKGROUND_CONTEXT);
		const ref = await boundIn(owner, EnvsV1, {}, "owner");
		const rows = await until(ref.envs, (list) => list.some((row) => row.name === "old-tab"));
		assert.deepEqual(Object.keys(rows.find((row) => row.name === "old-tab")!).sort(), ["config", "name", "sessions"]);
		await ref.delete({ name: "old-tab" }, BACKGROUND_CONTEXT);
		await until(ref.envs, (list) => !list.some((row) => row.name === "old-tab"));
		ref.release();
		current.release();
	});

	it("binds Envs v2: rows with users, sandboxes without a disk size", async () => {
		const current = await holdIn(owner, Envs, {}, "owner");
		await current.save({ name: "v2-host", config: { type: "ssh", host: "v2.example" } }, BACKGROUND_CONTEXT);
		await current.save(
			{ name: "v2-box", config: { type: "gondolin", host: "v2-host", diskGb: 8 } },
			BACKGROUND_CONTEXT,
		);
		const ref = await boundIn(owner, EnvsV2, {}, "owner");
		const rows = await until(ref.envs, (list) => list.some((row) => row.name === "v2-box"));
		assert.deepEqual(rows.find((row) => row.name === "v2-box")?.config, { type: "gondolin", host: "v2-host" });
		assert(Array.isArray(rows.find((row) => row.name === "v2-box")?.users));
		await current.delete({ name: "v2-box" }, BACKGROUND_CONTEXT).catch(() => {});
		ref.release();
		current.release();
	});

	it("binds Catalog v2 and v3 on the server", async () => {
		const v2 = await bound(fixture.server.host.hold(CatalogV2, {}, BACKGROUND_CONTEXT));
		assert.equal("branches" in (await v2.get({ id: session.id }, BACKGROUND_CONTEXT)), false);
		v2.release();
		const v3 = await bound(fixture.server.host.hold(CatalogV3, {}, BACKGROUND_CONTEXT));
		assert.deepEqual((await v3.get({ id: session.id }, BACKGROUND_CONTEXT)).branches.at(-1), {
			conversation: 1,
			label: "Versions",
		});
		v3.release();
	});

	it("binds SessionStatus v1: statuses as they are, without usage", async () => {
		const ref = await boundIn(owner, SessionStatusV1, {}, "reader");
		const statuses = await until(ref.statuses, (value) => value?.[session.id] !== undefined);
		const status = statuses[session.id]!;
		assert.equal(typeof status.running, "boolean");
		assert.equal("usage" in status, false);
		ref.release();
	});

	it("binds Subagents v2: members listed without their role, manager or duty", async () => {
		// The `/tree` branch made in `before` is the main conversation now: conversation 1 takes no input.
		const chat = await holdIn(owner, Chat, { session: session.id, conversation: branch }, "participant");
		const current = await holdIn(owner, Subagents, {}, "reader");
		await hire(chat, current, session.id, { name: "old-tab-helper" });
		const ref = await boundIn(owner, SubagentsV2, {}, "reader");
		const children = await until(
			ref.children,
			(value) => value?.[session.id]?.some((child) => child.name === "old-tab-helper") === true,
		);
		for (const child of children[session.id] ?? []) {
			assert.equal("role" in child, false, child.name);
			assert.equal("manager" in child || "duty" in child, false, child.name);
		}
		// The HR manager is listed too: an old page shows it as a plain subagent.
		assert.ok(children[session.id]?.some((child) => child.name === "hr"));
		ref.release();
		current.release();
		chat.release();
	});

	it("binds CustomProviders v1: providers without compat or a model's reasoning", async () => {
		const current = await holdIn(owner, CustomProviders, {}, "owner");
		await current.add(
			{
				provider: {
					id: "old-tab-relay",
					baseUrl: "https://relay.example.com/anthropic",
					api: "anthropic-messages",
					compat: { allowEmptySignature: false },
					models: [{ id: "m1", reasoning: true }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await until(current.providers, (rows) => rows.some((row) => row.id === "old-tab-relay"));
		const ref = await boundIn(owner, CustomProvidersV1, {}, "owner");
		const rows = await until(ref.providers, (list) => list.some((row) => row.id === "old-tab-relay"));
		const row = rows.find((entry) => entry.id === "old-tab-relay")!;
		assert.equal("compat" in row, false);
		assert.deepEqual(row.models, [{ id: "m1" }]);
		// A v1 add carries neither compat nor reasoning and still binds.
		await ref.add(
			{
				provider: {
					id: "old-tab-v1-add",
					baseUrl: "https://relay.example.com/anthropic",
					api: "anthropic-messages",
					models: [{ id: "m2" }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await until(ref.providers, (list) => list.some((entry) => entry.id === "old-tab-v1-add"));
		await current.remove({ id: "old-tab-v1-add" }, BACKGROUND_CONTEXT);
		await current.remove({ id: "old-tab-relay" }, BACKGROUND_CONTEXT);
		await until(current.providers, (list) => list.length === 0);
		ref.release();
		current.release();
	});

	it("binds PeerConversation v3: answers as before, without the run failure", async () => {
		const current = () =>
			fixture.server.host.root(
				async (ctx) => (await ctx.get(PeerConversation, { session: session.id })).answer({}, ctx),
				BACKGROUND_CONTEXT,
			);
		const old = () =>
			fixture.server.host.root(
				async (ctx) => (await ctx.get(PeerConversationV3, { session: session.id })).answer({}, ctx),
				BACKGROUND_CONTEXT,
			);
		// A model error on the session's main conversation: the current contract names it, v3 maps it away.
		await fixture.server.host.root(async (ctx) => {
			await (await ctx.get(PeerConversation, { session: session.id })).send(
				{
					source: "versions",
					title: "Versions",
					requestId: "model-error",
					message: "model-error",
				},
				ctx,
			);
		}, BACKGROUND_CONTEXT);
		await poll(
			async () => (await current()).failure !== undefined,
			60_000,
			"the run failure on the main conversation",
		);
		const failure = (await current()).failure!;
		assert.equal(failure.reason, "model_error");
		assert.equal(failure.text, "fixture model error");
		assert.equal(typeof failure.taskId, "number");
		const without = await old();
		assert.equal("failure" in without, false);
	});
});
