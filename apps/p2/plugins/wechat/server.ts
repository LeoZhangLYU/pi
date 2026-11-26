// The Weixin bot's server facet: the QR login state machine, and the stored account it resumes from. The message loop
// itself is task 8; this file only gets the owner signed in.

import { defineFacet, defineTypedState, deriveTyped, forbidden, isOwner } from "@p2/app/v1";
import { Server } from "@p2/app/v1/server";
import { WeixinService, type WeixinState, WeixinStateSchema } from "./contract.ts";
import { fetchQrTicket, parseQrStatus, qrStatusUrl } from "./protocol.ts";
import { type Account, WechatStore } from "./store.ts";

/** QR tickets expire; the backend's own long poll is 35 s. */
const POLL_TIMEOUT_MS = 35_000;
/** How many expired/blocked tickets before the owner is asked to try again later. */
const MAX_TICKET_REFRESH = 3;

/** The bot's live state in memory (never on disk: the token lives in `WechatStore`). */
const State = defineTypedState("p2.wechat-state", {
	schema: WeixinStateSchema,
	version: 1,
	initial: (): WeixinState => ({ status: "signed-out" }),
});

export default defineFacet((host) => {
	host.serve(WeixinService, (_params, principal, self) => {
		if (!isOwner(principal)) throw forbidden("owner only");
		const server = self.get(Server, {});
		const state = self.state(State);

		// The store and the current login attempt live for this facet; a reload starts clean.
		const storeRef = self.open(
			async () => WechatStore.open(server.info.value.dataDir),
			() => {},
		);
		let attempt: AbortController | undefined;
		let pendingPin: string | undefined;

		const set = (patch: Partial<WeixinState>, ctx: Parameters<typeof state.change>[1]) =>
			state.change((draft) => {
				Object.assign(draft, patch);
			}, ctx);

		/** Resumes a stored login: no scan, straight to polling for messages. */
		const resume = async (ctx: Parameters<typeof state.change>[1]) => {
			const account = await storeRef.value.read();
			if (!account) return false;
			await set(
				{ status: "connected", account: { botId: account.botId, userId: account.userId }, qr: undefined },
				ctx,
			);
			return true;
		};

		// A stored account resumes as soon as the object is live: reopening p2 never asks for a scan again.
		self.onLive(async (ctx) => {
			await resume(ctx).catch(() => {});
		});

		const runLogin = async (ctx: Parameters<typeof state.change>[1]): Promise<void> => {
			attempt?.abort();
			const controller = new AbortController();
			attempt = controller;
			await set({ status: "waiting-scan", error: undefined, account: undefined }, ctx);
			let hostBase = "";
			for (let refresh = 0; !controller.signal.aborted; refresh++) {
				const ticket = await fetchQrTicket(fetch);
				if (!ticket.ok) {
					await set({ status: "error", error: ticket.message, qr: undefined }, ctx);
					return;
				}
				await set({ status: "waiting-scan", qr: ticket.value }, ctx);
				pendingPin = undefined;
				// Poll this ticket until it resolves or expires.
				while (!controller.signal.aborted) {
					const url = qrStatusUrl(ticket.value.qrcode, pendingPin);
					const response = await fetch(
						hostBase ? `${hostBase}${new URL(url).pathname + new URL(url).search}` : url,
						{
							headers: { "iLink-App-Id": "bot" },
							signal: AbortSignal.any([controller.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
						},
					).catch(() => undefined);
					if (controller.signal.aborted) return;
					if (!response?.ok) continue;
					const status = parseQrStatus(await response.json().catch(() => undefined));
					switch (status.status) {
						case "need-verify-code":
							await set({ status: "need-pin" }, ctx);
							pendingPin = undefined;
							continue;
						case "scaned":
							await set({ status: "scaned" }, ctx);
							pendingPin = undefined;
							continue;
						case "scaned-redirect":
							if (status.redirectHost) hostBase = `https://${status.redirectHost}`;
							continue;
						case "confirmed": {
							if (!status.credentials) continue;
							const account: Account = { ...status.credentials, savedAt: Date.now() };
							await storeRef.value.save(account);
							await set(
								{
									status: "connected",
									account: { botId: account.botId, userId: account.userId },
									qr: undefined,
									error: undefined,
								},
								ctx,
							);
							return;
						}
						case "expired":
						case "verify-code-blocked":
							// This ticket is dead: mint a new one, up to MAX_TICKET_REFRESH times.
							if (refresh >= MAX_TICKET_REFRESH) {
								await set(
									{ status: "error", error: "The QR code expired too many times.", qr: undefined },
									ctx,
								);
								return;
							}
							refresh = -1; // the outer loop's ++ makes this 0: a new ticket starts a new count
							break;
						default:
							continue;
					}
					break;
				}
			}
		};

		return {
			variant: "owner",
			members: {
				bot: deriveTyped(self, [state], ([value]) => value),
				startLogin: async (ctx) => {
					void runLogin(ctx).catch(() => {});
					return null;
				},
				submitPin: async ({ pin }, ctx) => {
					pendingPin = pin;
					await set({ status: "scaned" }, ctx);
					return null;
				},
				logout: async (ctx) => {
					attempt?.abort();
					attempt = undefined;
					await storeRef.value.clear();
					await set({ status: "signed-out", qr: undefined, account: undefined, error: undefined }, ctx);
					return null;
				},
			},
		};
	});
});
