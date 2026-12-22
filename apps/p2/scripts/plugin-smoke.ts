import { join } from "node:path";
import { Chat } from "../plugins/chat/contract.ts";
import { Sessions } from "../plugins/sessions/contract.ts";
import { installLocal, selectVersion } from "../src/hosts/external-plugins.ts";
import { holdIn, startFixture, TEST, webBundle } from "../test/p2/helpers.ts";

const source = process.argv[2];
if (!source || !process.send) throw new Error("Use plugins.ts smoke <directory> --trust");
const dataDir = join(process.cwd(), "data");
const { plugins } = await installLocal(dataDir, source);
const name = plugins[0]!.name;
await selectVersion(dataDir, name, { enabled: true });
const fixture = await startFixture({ dataDir, dev: false, web: true, requireExternal: true });
try {
	if (!fixture.server.plugins.includes(name)) throw new Error("Plugin not loaded");
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const { id: session, main } = await sessions.create({ cwd: fixture.workspace, title: "Smoke" }, TEST);
	await holdIn(owner, Chat, { session, conversation: main }, "participant");
	await webBundle(fixture.server.port, { Cookie: fixture.owner.cookie });
} finally {
	await fixture.close();
}
process.send("ready");
