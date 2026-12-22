import {
	BACKGROUND_CONTEXT,
	contribute,
	defineFacet,
	defineMessages,
	liveIn,
	PluginCatalog,
	type PluginReport,
	Translations,
	withCancel,
} from "@p2/app/v1";
import {
	closeLayers,
	openLayer,
	PluginSlots,
	Sheet,
	Slots,
	useMessages,
	useNavigation,
	useObject,
	useSheet,
} from "@p2/app/v1/web";
import { useEffect, useState } from "react";
import "./style.css";

const labels = defineMessages("p2.plugins", {
	en: {
		title: "Plugins",
		external: "External plugins",
		builtins: "Built-in plugins",
		empty: "No external plugins installed. Install reviewed packages on the server with the plugins CLI.",
		notice: "Native plugins have full host access. Changes apply after a server restart. Finish active tasks first.",
		enable: "Enable",
		disable: "Disable",
		current: "This startup",
		next: "Next startup",
		off: "Disabled",
		failed: "Load failed",
		error: "Could not read or save the selection. Refresh and try again.",
		refresh: "Refresh",
		loading: "Loading…",
	},
	"zh-CN": {
		title: "插件管理",
		external: "外部插件",
		builtins: "内置插件",
		empty: "尚未安装外部插件。请在服务器上用插件命令行安装已审核的插件。",
		notice: "原生插件拥有宿主权限。更改在服务重启后生效，请先等当前任务结束。",
		enable: "启用",
		disable: "禁用",
		current: "本次启动",
		next: "下次启动",
		off: "已禁用",
		failed: "加载失败",
		error: "读取或保存失败，请刷新后重试。",
		refresh: "刷新",
		loading: "加载中…",
	},
});
const name = "plugin-manager";
export default defineFacet((host) => {
	contribute(host, "p2.web-plugin-manager", (self) => {
		self.contribute(Translations, [...labels.translations]);
		self.contribute(Slots, { "settings:plugin-manager": Button, "owner-pages:plugin-manager": Page });
	});
});
function Button() {
	const { t } = useMessages(labels);
	return (
		<button
			type="button"
			className="foot-button"
			data-testid="plugins-open"
			onClick={() => openLayer({ kind: "sheet", name })}
		>
			{t("title")}
		</button>
	);
}
function Page() {
	const [refresh, setRefresh] = useState(0);
	return useSheet(name) ? <Manager key={refresh} refresh={() => setRefresh((n) => n + 1)} /> : null;
}
function Manager({ refresh }: { refresh: () => void }) {
	const { t } = useMessages(labels);
	const nav = useNavigation();
	const catalog = liveIn(useObject(PluginCatalog, {}), "owner");
	const [report, setReport] = useState<PluginReport>();
	const [error, setError] = useState(false);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		if (!catalog) return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		setBusy(true);
		setError(false);
		void catalog
			.list(context)
			.then(
				(value) => {
					if (!context.abortSignal?.aborted) setReport(value);
				},
				() => {
					if (!context.abortSignal?.aborted) setError(true);
				},
			)
			.finally(() => {
				if (!context.abortSignal?.aborted) setBusy(false);
			});
		return () => cancel();
	}, [catalog]);
	async function select(plugin: string, version: string, enabled: boolean) {
		if (!catalog || !report || busy) return;
		setBusy(true);
		try {
			setReport(
				await catalog.select({ name: plugin, version, enabled, revision: report.revision }, BACKGROUND_CONTEXT),
			);
		} catch {
			setError(true);
		} finally {
			setBusy(false);
		}
	}
	return (
		<Sheet
			title={t("title")}
			testId="plugins-panel"
			className="plugin-manager"
			onClose={closeLayers}
			onBack={() => nav.close((route) => ({ ...route, layers: route.layers.slice(0, -1) }))}
		>
			<div className="plugin-list">
				<button type="button" className="foot-button" disabled={busy || !catalog} onClick={refresh}>
					{t("refresh")}
				</button>
				{error && <p role="alert">{t("error")}</p>}
				<PluginSlots prefix="plugin-management" />
				<h3>{t("external")}</h3>
				{!report && !error && <p>{t("loading")}</p>}
				{report && (
					<>
						<p>{t(report.plugins.length ? "notice" : "empty")}</p>
						{report.plugins.map((row) => (
							<section key={row.name} data-plugin={row.name}>
								<strong>{row.label}</strong> <small>{row.name}</small>
								<p>
									{t("current")} · {row.failed ? t("failed") : (row.loaded ?? t("off"))}
								</p>
								{row.versions.length === 0 ? (
									<p>
										{t("next")} · {t("off")}
									</p>
								) : (
									<div className="plugin-controls">
										<label>
											{t("next")}{" "}
											<select
												disabled={!catalog || busy || error}
												value={row.selected}
												onChange={(e) => void select(row.name, e.target.value, row.enabled)}
											>
												{row.versions.map((v) => (
													<option key={v} value={v}>
														{v}
													</option>
												))}
											</select>
										</label>
										{!row.enabled && <span>{t("off")}</span>}
										<button
											type="button"
											data-action={row.enabled ? "disable" : "enable"}
											disabled={!catalog || busy || error}
											onClick={() => void select(row.name, row.selected, !row.enabled)}
										>
											{t(row.enabled ? "disable" : "enable")}
										</button>
									</div>
								)}
							</section>
						))}
						<details>
							<summary>
								{t("builtins")} ({report.builtins.length})
							</summary>
							{report.builtins.map((id) => (
								<p key={id}>{id}</p>
							))}
						</details>
					</>
				)}
			</div>
		</Sheet>
	);
}
