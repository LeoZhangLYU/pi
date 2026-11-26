// The Weixin bot's web facet: its settings row (connecting, scanning, the PIN, signing out) and its one line in the
// team sidebar — a channel member, so the row shows a name and nothing else.

import { BACKGROUND_CONTEXT, contribute, defineFacet, Translations } from "@p2/app/v1";
import { Slots, useMessages, useObject, useOwner, useReadable } from "@p2/app/v1/web";
import { useState } from "react";
import { WeixinService } from "./contract.ts";
import { wechatMessages } from "./messages.ts";

/** The settings row: what the login needs next, and the one action it takes. */
function WechatSetting() {
	const { t } = useMessages(wechatMessages);
	const owner = useOwner();
	const service = useObject(WeixinService, owner ? {} : undefined);
	const bot = useReadable(service?.bot);
	const [pin, setPin] = useState("");
	const [busy, setBusy] = useState(false);
	if (!owner) return null;
	const run = (action: Promise<unknown>) => {
		setBusy(true);
		void action.catch(() => {}).finally(() => setBusy(false));
	};
	return (
		<>
			{bot?.status === "connected" ? (
				<>
					<button
						type="button"
						className="foot-button"
						onClick={() => run(service?.logout(BACKGROUND_CONTEXT) ?? Promise.resolve())}
						disabled={busy}
					>
						<span>{t("logout")}</span>
						<span className="spacer" />
						<small className="row-value">{bot.account?.botId ?? t("connected")}</small>
					</button>
					{bot.lastMessageAt !== undefined && (
						<small className="row-note">
							{t("lastMessage")}: {new Date(bot.lastMessageAt).toLocaleString()}
						</small>
					)}
				</>
			) : bot?.status === "error" ? (
				<button
					type="button"
					className="foot-button"
					onClick={() => run(service?.startLogin(BACKGROUND_CONTEXT) ?? Promise.resolve())}
					disabled={busy}
				>
					<span>{t("reconnect")}</span>
					<span className="spacer" />
					<small className="row-value">
						{bot.error === "token-expired" ? t("tokenExpired") : t("loginFailed")}
					</small>
				</button>
			) : (
				<button
					type="button"
					className="foot-button"
					onClick={() => run(service?.startLogin(BACKGROUND_CONTEXT) ?? Promise.resolve())}
					disabled={busy}
				>
					<span>{t("connect")}</span>
					<span className="spacer" />
					<small className="row-value">
						{bot?.status === "scaned" ? t("scaned") : bot?.status === "waiting-scan" ? t("scanHint") : ""}
					</small>
				</button>
			)}
			{bot?.qr && (
				<div className="wechat-qr">
					{/* `qrcode_img_content` is Weixin's own scan page, not an image: open it and scan there. */}
					<a className="button primary" href={bot.qr.image} target="_blank" rel="noreferrer">
						{t("openScanPage")}
					</a>
					<small>{t("scanHint")}</small>
					<small className="wechat-qr-link">{bot.qr.image}</small>
				</div>
			)}
			{bot?.status === "need-pin" && (
				<form
					className="wechat-pin"
					onSubmit={(event) => {
						event.preventDefault();
						if (!pin.trim()) return;
						run(service?.submitPin({ pin: pin.trim() }, BACKGROUND_CONTEXT) ?? Promise.resolve());
						setPin("");
					}}
				>
					<label>
						{t("enterPin")}
						<input
							inputMode="numeric"
							value={pin}
							onChange={(event) => setPin(event.target.value)}
							aria-label={t("pinHint")}
						/>
					</label>
					<button type="submit" className="button primary" disabled={busy}>
						{t("submitPin")}
					</button>
				</form>
			)}
		</>
	);
}

/** The team sidebar's line: the bot is a channel, not a member who works, so it shows only its name. */
function WechatBotRow() {
	const { t } = useMessages(wechatMessages);
	return (
		<div className="team-row" data-testid="team-member-wechat">
			<span>
				<strong>{t("botName")}</strong>
			</span>
		</div>
	);
}

export default defineFacet((host) => {
	contribute(host, "p2.web-wechat", (self) => {
		self.contribute(Slots, { "sidebar-foot:wechat": WechatSetting, "team-members-extra": WechatBotRow });
		self.contribute(Translations, wechatMessages.translations);
	});
});
