// The Weixin bot as the owner and its own server facet see it: the login state a settings page renders, and the three
// actions it takes. The message loop talks to Durable directly; the bot's token never enters this state.

import { arr, bool, nul, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { defineRegistry, literal, local, method, param, remote, serverHost, sessionHost } from "@p2/app/v1";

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

/** The bot's live state for its server facet: one entry per process, never shown as a credential. */
export const Weixin = local("p2.weixin", { version: 1, params: {}, members: {} });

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
 * bot uses. `send` admits one input to the session's main conversation; `answer` returns its latest completed reply.
 */
export const PeerConversation = remote("p2.peer-conversation", {
	version: 2,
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
				answer: method(undefined, obj({ text: opt(str()), busy: bool(), truncated: bool(), limited: bool() })),
			},
		},
	},
});

/**
 * The session catalog (`p2.catalog`, owned by the sessions plugin), declared here with only what the bot needs:
 * the rows it scans to find its own conversation, and `create` to make it on first use. A `local` contract binds by
 * name, so this is the same object the sessions plugin serves.
 */
export const SessionRow = obj({
	id: str(),
	cwd: str(),
	title: str(),
	archivedAt: union([num(), nul()]),
});
export const Catalog = local("p2.catalog", {
	version: 2,
	params: {},
	members: {
		sessions: arr(SessionRow),
		create: method(
			obj({
				id: str(),
				cwd: str(),
				title: str(),
				model: obj({ provider: str(), modelId: str() }),
				thinkingLevel: str(),
			}),
			SessionRow,
		),
	},
});

/**
 * The server's model resources (`p2.model-resources`, owned by the models plugin): the registry whose live value
 * carries the signed-in models. `Resources` is read structurally, so only the members the bot touches are named.
 */
export type CurateResources = {
	readonly resources: {
		readonly models: {
			getModels(): readonly PricedCatalogModel[];
			getModel(provider: string, modelId: string): unknown;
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
