import { method, remote } from "@earendil-works/chord";
import { arr, bool, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { serverHost } from "./chord.ts";

const name = str({ maxLength: 64, pattern: "^[a-z][a-z0-9-]*$" });
const version = str({ maxLength: 64, pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$" });
export const PluginManifest = obj(
	{
		name,
		version,
		p2: obj({ apiVersion: str({ pattern: "^1$" }), displayName: opt(str({ minLength: 1, maxLength: 80 })) }),
	},
	{ open: true },
);
export const PluginIndex = obj({
	revision: str(),
	plugins: arr(
		obj({
			name,
			enabled: bool(),
			selected: version,
			versions: arr(obj({ version, label: str(), digest: str({ pattern: "^[a-f0-9]{64}$" }) }), { minItems: 1 }),
		}),
	),
});
export type PluginIndexData = Static<typeof PluginIndex>;
const report = obj({
	revision: str(),
	builtins: arr(str()),
	plugins: arr(
		obj({
			name,
			label: str(),
			versions: arr(version),
			selected: version,
			enabled: bool(),
			loaded: opt(version),
			failed: bool(),
		}),
	),
});
export type PluginReport = Static<typeof report>;
export const PluginCatalog = remote("p2.plugin-catalog", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			methods: {
				list: method(undefined, report),
				select: method(obj({ revision: str(), name, version, enabled: bool() }), report),
			},
		},
	},
});
