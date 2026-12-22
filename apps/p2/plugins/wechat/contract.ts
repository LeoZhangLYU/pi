// The Weixin bot as the owner and its own server facet see it: the login state a settings page renders, and the three
// actions it takes. The message loop talks to Durable directly; the bot's token never enters this state.

import { arr, bool, int, nul, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import {
	defineRegistry,
	evolve,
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

/**
 * The bot's own conversation, made once and reused: a fixed UUID-shaped ID keeps it the same one across restarts. Its
 * main conversation is the owner's channel: every completed answer there is sent to the owner's WeChat.
 */
export const WECHAT_SESSION_ID = "e7c1a9b2-3d4f-4a5b-8c6d-7e8f9a0b1c2d";

const HealthSchema = obj({
	configured: bool(),
	lastPoll: opt(num()),
	lastInbound: opt(num()),
	lastAccepted: opt(num()),
	pending: opt(int()),
	attempts: opt(int()),
	overdue: opt(int()),
	expired: bool(),
});
export type BotHealth = Static<typeof HealthSchema>;
export const WechatHealth = remote("p2.wechat-health", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: { owner: { methods: { snapshot: method(undefined, HealthSchema) } } },
});

const DeliverySchema = union([
	obj({ status: literal("unknown") }),
	obj({ status: literal("pending"), attempts: int(), nextAt: int() }),
	obj({ status: literal("accepted"), attempts: int(), acceptedAt: int() }),
]);
export type Delivery = Static<typeof DeliverySchema>;

/** 只查询固定微信会话的回答；接口确认不代表设备已读。 */
export const WechatDelivery = remote("p2.wechat-delivery", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: { methods: { lookup: method(obj({ entry: int({ minimum: 1 }) }), DeliverySchema) } },
	},
});

/** Where the login stands; `need-pin` waits for the number Weixin shows on the phone. */
export const WeixinStatusSchema = oneOf(["signed-out", "waiting-scan", "scaned", "need-pin", "connected", "error"]);

/** A binding QR code the settings page shows while it waits for a scan. */
export const QrSchema = obj({ qrcode: str(), image: str() });

/** The signed-in bot: its IDs (never its token). */
export const WeixinAccountSchema = obj({ botId: str(), userId: str() });

/** One snapshot of where the login stands: the settings page renders it, absent fields are unset. */
export const WeixinStateSchema = obj({
	status: WeixinStatusSchema,
	qr: opt(QrSchema),
	account: opt(WeixinAccountSchema),
	error: opt(str()),
	/** When a message last came in, in ms. */
	lastMessageAt: opt(num()),
});
export type WeixinState = Static<typeof WeixinStateSchema>;

/**
 * The bot itself (server, host-internal): its live state, the login actions, and the receive loop that runs for as
 * long as the process does. It is a local object on purpose — an owner object lives only while a browser holds it, and
 * the loop must outlive every page.
 */
export const Weixin = local("p2.weixin", {
	version: 1,
	params: {},
	members: {
		bot: WeixinStateSchema,
		startLogin: method(),
		submitPin: method(obj({ pin: str({ minLength: 1, maxLength: 16 }) })),
		logout: method(),
	},
});

/**
 * The owner's view of the bot: where the login stands and what to scan or type next. `startLogin` mints a binding
 * QR code, `submitPin` answers a `need-pin`, `logout` forgets the saved account.
 */
export const WeixinService = remote("p2.weixin-service", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { bot: WeixinStateSchema },
			methods: {
				startLogin: method(),
				submitPin: method(obj({ pin: str({ minLength: 1, maxLength: 16 }) })),
				logout: method(),
			},
		},
	},
});

/**
 * Server-to-worker ingress, declared here so this plugin never imports another plugin's file (the loader forbids
 * cross-plugin imports): the same `p2.peer-conversation` the conversations plugin serves, with the two methods the
 * bot uses. `send` admits one input to the session's main conversation; `answer` returns its latest completed reply,
 * or the oldest one newer than a given entry id, and the run failure while its newest run failed without an answer.
 */
const PeerFailureSchema = obj({ reason: str(), text: str(), taskId: num() });
const PeerAnswerSchemaV3 = obj({
	text: opt(str()),
	busy: bool(),
	truncated: bool(),
	limited: bool(),
	entryId: opt(num()),
});
const PeerConversationV3 = remote("p2.peer-conversation", {
	/** 2: `stop`. 3: `answer` takes a cursor (`after`) and carries the entry id of the answer it returns. */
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
				/**
				 * The latest completed answer; with `after`, the oldest one newer than that entry id, so a watcher drains
				 * completed answers in order.
				 *
				 * `entryId` is the answer's entry id; with `limited` and no answer, the last entry scanned, so a caller may
				 * advance its cursor past an answerless stretch.
				 */
				answer: method(obj({ after: opt(num()) }), PeerAnswerSchemaV3),
				stop: method(undefined, obj({ stopped: bool() })),
			},
		},
	},
});
/**
 * The conversations plugin's `PeerConversation` v4: `answer` also carries the run failure (`failure`: reason, text,
 * taskId) while the newest run failed without an answer, except for a Stop or a reset.
 */
export const PeerConversation = evolve(PeerConversationV3, (e) =>
	e.result("answer", obj({ ...propertiesOf(PeerAnswerSchemaV3), failure: opt(PeerFailureSchema) })),
);

/**
 * The session catalog (`p2.catalog`, served at version 4), declared here because plugins may not import other
 * plugins' files. The evolve chain must reproduce the sessions plugin's own exactly: a contract whose versions differ
 * never binds, and every hold on this object waits forever. Only the members the bot uses are spelled out.
 */
const SESSION_FIELDS = {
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
};
const BranchV3 = obj({ conversation: int({ minimum: 1 }), label: str() });
const SessionRowV3 = obj({ ...SESSION_FIELDS });
const UPDATE_FIELDS = {
	id: str(),
	cwd: opt(str()),
	env: opt(union([str(), nul()])),
	title: opt(str()),
	pinned: opt(bool()),
	archived: opt(bool()),
	model: opt(ModelRefSchema),
	thinkingLevel: opt(ThinkingLevelSchema),
};
const CatalogV2 = local("p2.catalog", {
	version: 2,
	params: {},
	members: {
		sessions: arr(SessionRowV3),
		get: method(obj({ id: str() }), SessionRowV3),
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
			SessionRowV3,
		),
		activity: method(obj({ id: str(), timestamp: num(), firstUserText: opt(str()) })),
		update: method(obj(UPDATE_FIELDS), SessionRowV3),
	},
});
/** 3: a `/tree` session's `main` and `branches`. */
const SessionRowV4 = obj({
	...SESSION_FIELDS,
	main: int({ minimum: 1 }),
	branches: arr(BranchV3),
});
const CatalogV3 = evolve(CatalogV2, (e) =>
	e
		.state("sessions", arr(SessionRowV4))
		.result("get", SessionRowV4)
		.result("create", SessionRowV4)
		.method(
			"update",
			obj({ ...UPDATE_FIELDS, main: opt(int({ minimum: 1 })), branches: opt(arr(BranchV3)) }),
			SessionRowV4,
		),
);
/** 4: a branch's label may be null (the session title replaces it). */
const BranchV4 = obj({ conversation: int({ minimum: 1 }), label: union([str(), nul()]) });
const SessionRowV5 = obj({
	...SESSION_FIELDS,
	main: int({ minimum: 1 }),
	branches: arr(BranchV4),
});
export const Catalog = evolve(CatalogV3, (e) =>
	e
		.state("sessions", arr(SessionRowV5))
		.result("get", SessionRowV5)
		.result("create", SessionRowV5)
		.method(
			"update",
			obj({ ...UPDATE_FIELDS, main: opt(int({ minimum: 1 })), branches: opt(arr(BranchV4)) }),
			SessionRowV5,
		),
);
/**
 * The server's model resources (`p2.model-resources`, owned by the models plugin): the registry whose live value
 * carries the signed-in models. `Resources` is read structurally, so only the members the bot touches are named.
 */
export type CurateResources = {
	readonly resources: {
		/** The owner's settings (`settings.json`), as the models plugin last read them. */
		readonly settings?: { defaultModel?: { provider: string; modelId: string; thinkingLevel?: string } };
		readonly models: {
			getModels(): readonly PricedCatalogModel[];
			/** A model lookup that throws for an unknown provider: used to notice a session's model is not signed in. */
			getModel?(provider: string, modelId: string): unknown;
			streamSimple(
				model: unknown,
				context: unknown,
				options?: unknown,
			): AsyncIterable<{ type: string; delta?: string }>;
		};
	};
};
export const ModelResources = defineRegistry<CurateResources, CurateResources | undefined>("p2.model-resources", {
	version: 1,
});
/** A model as the catalog lists it: `cost` carries the per-million prices the curator compares. */
export type PricedCatalogModel = {
	provider: string;
	id: string;
	cost?: { input?: number; output?: number };
};

/**
 * The status store (`p2.status-store`, owned by the status plugin): copied verbatim, so both facets bind one object.
 * The bot's answer watch reads whether its session has foreground work — the only time its worker is worth holding:
 * a hold restarts the worker's idle clock, so holding an idle one would keep it from ever stopping.
 */
const StatusSchema = obj({
	running: bool(),
	error: opt(str()),
	tasks: num(),
	busy: arr(num()),
});
export const StatusStore = local("p2.status-store", {
	version: 2,
	params: {},
	members: {
		statuses: record(StatusSchema),
		report: method(obj({ tasks: num(), busy: arr(num()), session: str(), generation: num() })),
	},
});
