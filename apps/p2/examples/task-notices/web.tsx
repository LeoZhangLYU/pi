import { BACKGROUND_CONTEXT, contribute, defineFacet, defineMessages, liveIn, Translations } from "@p2/app/v1";
import {
	closeLayers,
	openLayer,
	Sheet,
	Slots,
	setMultiSidebarOpen,
	useMessages,
	useNavigation,
	useObject,
	useReadable,
	useRoute,
	useSheet,
} from "@p2/app/v1/web";
import { useState } from "react";
import { type Inbox, Notices } from "./contract.ts";
import "./style.css";

const name = "task-notices";
const labels = defineMessages(name, {
	en: {
		title: "Task notices",
		all: "All",
		failed: "Failed",
		done: "Completed",
		stopped: "Stopped",
		off: "Off",
		failures: "Failures only",
		unread: "Unread",
		ack: "Mark all read",
		missing: "Events outside the replay window",
		empty: "No task notices yet.",
		mode: "New notices for this session",
		error: "Could not save. Check the current setting and try again.",
		loading: "Loading…",
		nosession: "Open a session to see notices.",
		limit: "Latest 100 notices",
	},
	"zh-CN": {
		title: "任务通知",
		all: "全部",
		failed: "失败",
		done: "已完成",
		stopped: "已停止",
		off: "关闭",
		failures: "仅失败",
		unread: "未读",
		ack: "全部标为已读",
		missing: "超出回放范围的事件数",
		empty: "暂无任务通知。",
		mode: "本会话的新通知",
		error: "保存失败，请核对当前设置后重试。",
		loading: "加载中…",
		nosession: "请先打开一个会话。",
		limit: "最近 100 条通知",
	},
});
export default defineFacet((host) => {
	contribute(host, "task-notices.web", (self) => {
		self.contribute(Translations, [...labels.translations]);
		self.contribute(Slots, {
			"team-actions:task-notices": TeamButton,
			"settings:task-notices": SettingsButton,
			"owner-pages:task-notices": Page,
		});
	});
});
function unread(box: Inbox) {
	return box.items.filter((item) => item.seq > box.read).length;
}
function TeamButton() {
	return <Button source="team" />;
}
function SettingsButton() {
	return <Button source="settings" />;
}
function Button({ source }: { source: "team" | "settings" }) {
	const { session } = useRoute();
	const { t } = useMessages(labels);
	const box = useReadable(liveIn(useObject(Notices, session ? { session } : undefined), "owner")?.inbox);
	if (!session) return null;
	const count = box ? unread(box) : 0;
	return (
		<button
			type="button"
			className="foot-button"
			data-testid={`${source}-notices`}
			onClick={() => {
				if (source === "team" && !window.matchMedia("(min-width: 1280px)").matches)
					setMultiSidebarOpen("team", false);
				openLayer({ kind: "sheet", name });
			}}
		>
			{t("title")}
			{count > 0 ? ` (${count})` : null}
		</button>
	);
}
function Page() {
	const { session } = useRoute();
	return useSheet(name) ? <Panel key={session} session={session} /> : null;
}
function Panel({ session }: { session?: string }) {
	const { t } = useMessages(labels);
	const nav = useNavigation();
	const route = useRoute();
	const ref = liveIn(useObject(Notices, session ? { session } : undefined), "owner");
	const box = useReadable(ref?.inbox);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState(false);
	async function save(mode?: Inbox["mode"]) {
		if (!ref || !box || saving) return;
		setSaving(true);
		setError(false);
		try {
			if (mode) await ref.configure({ mode, revision: box.revision }, BACKGROUND_CONTEXT);
			else await ref.ack({ through: box.through }, BACKGROUND_CONTEXT);
		} catch {
			setError(true);
		} finally {
			setSaving(false);
		}
	}
	return (
		<Sheet
			title={t("title")}
			testId="notices"
			onClose={closeLayers}
			onBack={
				route.layers.length > 1 ? () => nav.close((r) => ({ ...r, layers: r.layers.slice(0, -1) })) : undefined
			}
		>
			<div className="task-notices">
				{!box ? (
					<p>{t(session ? "loading" : "nosession")}</p>
				) : (
					<>
						<small>{t("mode")}</small>
						<div className="notice-options">
							{(["all", "failed", "off"] as const).map((mode) => (
								<button
									type="button"
									data-mode={mode}
									aria-pressed={mode === box.mode}
									disabled={saving}
									key={mode}
									onClick={() => void save(mode)}
								>
									{t(mode === "failed" ? "failures" : mode)}
								</button>
							))}
						</div>
						{error && <p role="alert">{t("error")}</p>}
						{box.missed > 0 && (
							<p>
								{t("missing")} · {box.missed}
							</p>
						)}
						<div className="notice-options">
							<strong>
								{t("unread")} · {unread(box)}
							</strong>
							<button
								type="button"
								data-testid="notices-ack"
								disabled={saving || !unread(box)}
								onClick={() => void save()}
							>
								{t("ack")}
							</button>
						</div>
						{box.items.length === 0 ? <p className="empty-note">{t("empty")}</p> : <small>{t("limit")}</small>}
						{box.items.toReversed().map((item) => (
							<article key={item.seq}>
								<span>
									#{item.id} · {item.member}
								</span>
								<strong>{t(item.status)}</strong>
								<small>{new Date(item.at).toLocaleString()}</small>
								{item.seq > box.read && <small>{t("unread")}</small>}
							</article>
						))}
					</>
				)}
			</div>
		</Sheet>
	);
}
