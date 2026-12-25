import { compile, type Static } from "@earendil-works/pi-schema";
import { contribute, defineFacet, Translations } from "@p2/app/v1";
import {
	closeLayers,
	openLayer,
	Sheet,
	Slots,
	ToolActivities,
	useMessages,
	useNavigation,
	useObject,
	useReadable,
	useRoute,
	useSheet,
} from "@p2/app/v1/web";
import { useState } from "react";
import { TranscriptEntries } from "../chat/contract.ts";
import { draftActivity, draftSheet, RequestDetails, requestActivity, sheetName, useDraft } from "./activity.tsx";
import { CapabilityLookup, RESULT_ENTRY, RequestId, ResultData } from "./contract.ts";
import { controls } from "./control-messages.ts";
import { LocalNotice } from "./local-panel.tsx";
import { Management, useControl } from "./management.tsx";
import { labels } from "./messages.ts";
import "./style.css";

const idCheck = compile(RequestId);
const lookupName = "capability-by-id";
const defaultsName = "system-defaults";

const delivered = compile(ResultData);
function ResultLabel({ phase, count, reason }: Static<typeof ResultData>) {
	const { t } = useMessages(labels);
	const state = useMessages(controls);
	return (
		<span data-testid="capability-delivered">
			{phase === "ready" && count !== undefined ? `${t("resumed")} ${count}` : t(phase)}
			{reason && ` · ${state.t(reason === "scope" ? "scopeDenied" : reason)}`}
		</span>
	);
}

export default defineFacet((host) => {
	contribute(host, "p2.capability-ui", (self) => {
		self.contribute(TranscriptEntries, {
			[RESULT_ENTRY]: (data) =>
				delivered.check(data)
					? { marker: { label: <ResultLabel {...data} />, detail: data.requestId } }
					: undefined,
		});
		self.contribute(Translations, [...labels.translations, ...controls.translations]);
		self.contribute(ToolActivities, { request_capability: requestActivity, suggest_team_change: draftActivity });
		self.contribute(Slots, { "owner-pages:capability-request": Page, "plugin-management:requests": Search });
	});
});

function Search() {
	const { t } = useMessages(labels);
	const lookup = useObject(CapabilityLookup, {}, { variant: "owner" });
	const visible = useReadable(lookup?.visible);
	const [input, setInput] = useState("");
	const [invalid, setInvalid] = useState(false);
	const control = useControl();
	const messages = useMessages(controls);
	if (!visible) return null;
	return (
		<>
			<LocalNotice />
			{control && (
				<button
					type="button"
					className="capability-result"
					data-testid="system-defaults"
					onClick={() => openLayer({ kind: "sheet", name: defaultsName })}
				>
					{messages.t("defaults")}
				</button>
			)}
			<form
				className="capability-search"
				onSubmit={(event) => {
					event.preventDefault();
					const id = input.trim().toLowerCase();
					if (!idCheck.check(id)) {
						setInvalid(true);
						return;
					}
					openLayer({ kind: "sheet", name: lookupName, locator: id });
				}}
			>
				<label>
					{t("id")}
					<input
						value={input}
						data-testid="capability-id"
						maxLength={64}
						autoComplete="off"
						spellCheck={false}
						onChange={(e) => {
							setInput(e.currentTarget.value);
							setInvalid(false);
						}}
					/>
				</label>
				<button type="submit" data-testid="capability-lookup">
					{t("lookup")}
				</button>
				{invalid && <p role="alert">{t("invalid")}</p>}
			</form>
		</>
	);
}

function Page() {
	const { t } = useMessages(labels);
	const messages = useMessages(controls);
	const nav = useNavigation();
	const route = useRoute();
	const chat = useSheet(sheetName);
	const search = useSheet(lookupName);
	const proposal = useSheet(draftSheet);
	const defaults = useSheet(defaultsName);
	const draft = useDraft(proposal?.locator, route.session);
	if (!chat && !search && !proposal && !defaults) return null;
	const id = draft?.target ?? (chat ?? search)?.locator;
	const global = defaults || draft?.target === "defaults";
	return (
		<Sheet
			title={global ? messages.t("defaults") : t("title")}
			onClose={closeLayers}
			onBack={
				route.layers.length > 1 ? () => nav.close((r) => ({ ...r, layers: r.layers.slice(0, -1) })) : undefined
			}
		>
			<div className="capability-sheet">
				{global ? (
					<Management key={`${route.session}:${proposal?.locator}`} target="defaults" draft={draft} />
				) : idCheck.check(id) && (search || route.session) ? (
					<RequestDetails
						key={`${route.session}:${id}:${proposal?.locator}:${!!chat}`}
						id={id}
						draft={draft}
						session={search ? undefined : route.session}
					/>
				) : (
					<p role="alert">{t("notFound")}</p>
				)}
			</div>
		</Sheet>
	);
}
