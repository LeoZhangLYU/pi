// The Weixin bot as the owner and its own server facet see it: the login state a settings page renders, and the three
// actions it takes. The message loop talks to Durable directly; the bot's token never enters this state.

import { num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { local, method, remote, serverHost } from "@p2/app/v1";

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
