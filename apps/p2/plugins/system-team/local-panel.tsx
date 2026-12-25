import { useMessages, useObject, useReadable } from "@p2/app/v1/web";
import { CapabilityLookup } from "./contract.ts";
import { controls } from "./control-messages.ts";
import type { LocalView } from "./local-contract.ts";
import { labels } from "./messages.ts";

export function LocalNotice() {
	const lookup = useObject(CapabilityLookup, {}, { variant: "owner" });
	const gate = useReadable(lookup?.local);
	const { t } = useMessages(labels);
	if (!gate || gate.mode === "off" || (gate.web && gate.mode === "local")) return null;
	const reasons = {
		"local-trust-required": "trust",
		"local-trust-lost": "trust",
		"local-owner-unavailable": "ownerChannel",
		"local-plugins-unverified": "extensions",
		"local-network-unverified": "network",
		"local-terminal-unverified": "terminal",
		"local-workspace-uncovered": "workspace",
	} as const;
	const reason = Object.entries(reasons).find(([key]) => key === gate.reason)?.[1] ?? "boundary";
	return (
		<p data-testid="local-gate">
			{gate.mode === "observe" ? (
				`${t("readOnly")} ${t(reason)}`
			) : (
				<>
					{gate.mode === "suspended" && t("pausedDispatch")} {!gate.web && t("cliOnly")}
				</>
			)}
		</p>
	);
}

export function Budget({ budget, preview }: { budget: NonNullable<LocalView["budget"]>; preview?: () => void }) {
	const { t } = useMessages(controls);
	return (
		<div data-testid="system-budget">
			<p>
				{t("calls")} ≤ {budget.calls} · {budget.tokens.toLocaleString()} tokens · ≈ ${budget.usd} ·{" "}
				{budget.timeoutMs / 1000} {t("budgetTime")}
			</p>
			<small>{t("budgetScope")}</small>
			{!preview && budget.destinations.map((destination) => <small key={destination}>{destination}</small>)}
			{preview && (
				<div className="system-row">
					<button type="button" data-testid="system-start" onClick={preview}>
						{t("budgetPreview")}
					</button>
				</div>
			)}
		</div>
	);
}
