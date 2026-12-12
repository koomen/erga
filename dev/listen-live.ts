// Opt in only. bun dev/listen-live.ts --key-file <path>. A disposable local Erga and headless Chrome.
// Like voice-live, the key goes only into Settings. No tracing, recording or printing the field.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startServer } from "../tests/e2e/helpers/server";

const flag = process.argv.indexOf("--key-file");
if (flag < 0) throw new Error("--key-file <path>");
const key = readFileSync(process.argv[flag + 1]!, "utf8")
  .trim()
  .replace(/^GEMINI_API_KEY=/, "")
  .replace(/^(["'])(.*)\1$/, "$2");
if (Bun.spawnSync(["bun", "client/build.ts"], { stdout: "ignore", stderr: "inherit" }).exitCode) throw new Error("client build failed");
const server = await startServer({ env: { ERGA_AGENT_MODEL: "gemini-flash-lite" } });
const browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
let code = 1;
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(15000);
  const file = join(server.scratch, "index.html");
  writeFileSync(
    file,
    "<!doctype html><html><head><title>Plan</title></head><body><p>When should we launch?</p><p>The project is goood.</p><p>Report</p></body></html>"
  );
  const address = await server.open(file);
  await page.goto(address + "?edit");
  await page.waitForSelector("#agent-listen", { state: "attached" });
  await page.evaluate(() => (location.hash = "#settings"));
  const field = page.getByLabel("Google Gemini API key");
  await field.fill(key);
  await field.press("Enter");
  await page
    .getByText(/Set · ends in/)
    .first()
    .waitFor();
  await page.keyboard.press("Escape");
  if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.click("#agent-fab");
  await page.click("#agent-listen");
  const doc = page.frameLocator("#frame");
  const turns: string[] = [];
  let checks = 0;
  page.on("request", (r) => {
    if (r.method() != "POST") return;
    const path = new URL(r.url()).pathname;
    if (path == "/api/agent") turns.push(r.postDataJSON().text);
    if (path == "/api/agent/listen") checks++;
  });
  const judge = async (keys: () => Promise<void>, expected: string) => {
    const n = checks;
    const result = page.waitForResponse((r) => new URL(r.url()).pathname == "/api/agent/listen");
    await keys();
    if (expected == "more" || n < 4) assert.equal(checks, n, "premature check");
    const start = Date.now();
    const r = await result;
    const body = await r.json();
    const sent = r.request().postDataJSON();
    console.log(
      JSON.stringify({
        kind: sent.kind,
        before: sent.before,
        added: sent.added,
        removed: sent.removed,
        status: r.status(),
        verdict: body.verdict,
        ms: Date.now() - start,
      })
    );
    if (n < 2) assert.equal(sent.before.trim(), "When should we launch?");
    assert.equal(body.verdict, expected);
    await page.locator("#agent-listen:not([data-checking])").waitFor();
  };
  const place = async (n: number) => {
    await doc.locator("p[data-erga-text]").nth(n).click();
    await page.keyboard.press("End");
  };
  await place(0);
  await page.keyboard.press("Enter");
  await judge(() => page.keyboard.type("Friday, after the"), "more");
  assert.equal(turns.length, 0);
  await judge(() => page.keyboard.type(" review."), "done");
  await page.locator(".msg-user").first().waitFor();
  await page.locator(".msg-assistant").first().waitFor();
  assert.deepEqual(turns, ["Friday, after the review."]);
  await place(2);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await judge(async () => {
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.type("o");
  }, "ignore");
  await place(3);
  await judge(() => page.keyboard.type(" of the meeting. The team had lunch at noon."), "ignore");
  assert.equal(turns.length, 1);
  await page.screenshot({ path: join(process.env.TMPDIR || "/tmp", "listen-on.png") });
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("ControlOrMeta+Alt+m");
  const box = page.locator("erga-comment-box textarea");
  await box.fill("Can you summarize this paragraph for me?");
  await judge(() => box.press("Enter"), "done");
  await page.locator(".msg-user").nth(1).waitFor();
  await box.fill("Please make it shorter.");
  await judge(() => box.press("Enter"), "done");
  await page.locator(".msg-user").nth(2).waitFor();
  await box.fill("@agent Tell me what changed.");
  await box.press("Enter");
  await page.locator(".msg-user").nth(3).waitFor();
  assert.equal(checks, 6);
  await page.click("#agent-listen");
  await box.fill("@agent What does this mean?");
  await box.press("Enter");
  await page.locator(".msg-user").nth(4).waitFor();
  assert.equal(checks, 6);
  assert.equal(turns.length, 3);
  const posted = await page.locator(".msg-user").allTextContents();
  assert.equal(posted.length, 5);
  assert.equal(posted.filter((text) => text.includes("@agent Tell me what changed.")).length, 1);
  assert.equal(posted.filter((text) => text.includes("@agent What does this mean?")).length, 1);
  console.log("PASS: one answer, no prose or typo, one comment and one reply, one tag each with Listen on and off");
  code = 0;
} catch (e) {
  console.error(
    String(e)
      .replaceAll(key, "[redacted]")
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
      .slice(0, 450)
  );
} finally {
  await browser.close();
  server.stop();
  server.dispose();
}
process.exit(code);
