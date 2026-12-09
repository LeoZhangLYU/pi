// Browser: the Tasks panel counts the work given out though the registry keeps only the newest ended delegations.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Browser, browserTests } from "./browser.ts";
import { type Fixture, startFixture } from "./helpers.ts";

describe("the team tasks panel in the browser", { skip: !browserTests }, () => {
	let fixture: Fixture;
	let browser: Browser;

	before(async () => {
		fixture = await startFixture({ web: true });
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
	});
	after(async () => {
		await browser?.close().catch(() => {});
		await fixture?.close();
	});

	it("lists the kept rows and says how many tasks were given out", async () => {
		await browser.open(`http://127.0.0.1:${fixture.server.port}`);
		await browser.wait("document.querySelector('.app')");
		await browser.loadFixture("team-tasks.ts");
		await browser.wait("document.querySelectorAll('[data-testid=team-work]').length===3");
		assert.equal(
			await browser.evaluate("document.querySelector('[data-testid=team-tasks-truncated]')?.textContent"),
			"Showing the latest 3 of 144",
		);
	});
});
