// A real model, a disposable server and one approval. Run only with test credentials, without tracing.
// ERGA_LIVE_AGENT=1 bun run test:e2e tests/e2e/live/admin-live.e2e.ts
// Set ERGA_LIVE_GEMINI_FILE to a test key file for Gemini, otherwise use the live suite's Anthropic key.
import { readFileSync } from "node:fs";
import { expect, test } from "../helpers/fixtures";

const google = process.env.ERGA_LIVE_AGENT == "1" && process.env.ERGA_LIVE_GEMINI_FILE;
const anthropic = process.env.ERGA_LIVE_AGENT_KEY;
const guests = ["ada reed", "Ben Vale", "Cleo Lane", "Dan Day", "Eve Vale", "Dan Day"];
const emails = ["ada", "ben", "cleo", "dan", "eve", "day"].map((name) => name + "@example.com");

test("one request and one approval add all six allowed users", {
  timeout: 150_000,
  skip: google || anthropic ? false : "needs a live agent test key",
}, async ({ tab }) => {
  const { page } = tab;
  const { root } = await tab.own(
    google ? { env: { ERGA_AGENT_MODEL: "gemini-flash-lite" }, dev: true } : { processEnv: { ANTHROPIC_API_KEY: anthropic! } }
  );
  if (google) {
    await page.goto(root + "/documents");
    await page.evaluate(() => (location.hash = "#settings"));
    const field = page.getByLabel("Google Gemini API key");
    const key = readFileSync(google, "utf8")
      .trim()
      .replace(/^GEMINI_API_KEY=/, "")
      .replace(/^(["'])(.*)\1$/, "$2");
    await field.fill(key).catch(() => {
      throw new Error("Could not enter the Gemini test key");
    });
    await field.press("Enter");
    await page
      .getByText(/Set · ends in/)
      .first()
      .waitFor();
    await page.keyboard.press("Escape");
  }
  await page.goto(root + "/admin/access");
  if (await page.locator("#agent-input").isHidden()) await page.click("#agent-fab");
  await page.click("#agent-input");
  await page.keyboard.insertText(
    "add these to the list of allowed users on this server\n" + guests.map((name, i) => name + " <" + emails[i] + ">").join(", ")
  );
  await page.keyboard.press("Enter");
  const ask = page.locator("#agent-log .msg-tool.asking");
  const errors = page.locator("#agent-log .msg-error, #agent-log .msg-tool.error");
  await ask.or(errors).first().waitFor({ timeout: 90_000 });
  expect(await errors.allInnerTexts()).toEqual([]);
  const approval = await ask.innerText();
  for (const email of emails) expect(approval).toContain(email);
  const rows = page.locator('ol.users[data-live-view="people"] > li.waiting');
  expect(await rows.count()).toBe(0);
  await ask.getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(emails.length);
  const listed = await rows.allInnerTexts();
  for (const email of emails) expect(listed.some((row) => row.includes(email))).toBe(true);
  await expect.poll(() => page.locator("#agent-fab.busy, #agent-log .asking").count(), { timeout: 30_000 }).toBe(0);
  expect(await errors.allInnerTexts()).toEqual([]);
});
