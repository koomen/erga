// Opt in only. Run bun dev/watch-live.ts --model=opus-fast with ANTHROPIC_API_KEY,
// or --model=gemini-flash-lite --key-file <path>. No tracing, key logging or real documents.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { MODELS } from "../shared/models";
import { idOf, runTool } from "../tests/e2e/helpers/tools";
import { startServer } from "../tests/e2e/helpers/server";

const model = process.argv.find((arg) => arg.startsWith("--model="))?.slice(8);
if (model != "opus-fast" && model != "gemini-3.8-flash" && model != "gemini-flash-lite")
  throw new Error("Choose an Opus fast or Gemini test model.");
const flag = process.argv.indexOf("--key-file");
const google = MODELS[model].provider == "google";
if (google && flag < 0) throw new Error("--key-file <path>");
const key = google
  ? readFileSync(process.argv[flag + 1]!, "utf8")
      .trim()
      .replace(/^GEMINI_API_KEY=/, "")
      .replace(/^(["'])(.*)\1$/, "$2")
  : process.env.ANTHROPIC_API_KEY;
if (!key) throw new Error("Missing test key");
if (Bun.spawnSync(["bun", "client/build.ts"], { stdout: "ignore", stderr: "inherit" }).exitCode) throw new Error("client build failed");
const server = await startServer({ env: { ERGA_AGENT_MODEL: model }, dev: true, processEnv: google ? {} : { ANTHROPIC_API_KEY: key } });
const browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
let code = 1;
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(20_000);
  const file = join(server.scratch, "index.html");
  writeFileSync(
    file,
    "<!doctype html><html><head><title>Travel notes</title></head><body><h1>Travel notes</h1><p>The weather was goood.</p><p>Day one.</p><p>Notes for the agent.</p><p>Review is pending. </p><p>Next week.</p></body></html>"
  );
  const url = await server.open(file);
  const docId = await idOf(url);
  await page.goto(url + "?edit");
  await page.locator("#agent-watch").waitFor({ state: "attached" });
  if (google) {
    await page.evaluate(() => (location.hash = "#settings"));
    const field = page.getByLabel("Google Gemini API key");
    await field.fill(key).catch(() => {
      throw new Error("Cannot enter the test key");
    });
    await field.press("Enter");
    await page
      .getByText(/Set · ends in/)
      .first()
      .waitFor();
    await page.keyboard.press("Escape");
  }
  if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.click("#agent-fab");
  await page.locator("#agent-model-btn").filter({ hasText: MODELS[model].label }).waitFor();
  console.log("Model selected", MODELS[model].label);
  await page.click("#agent-watch");
  await page.evaluate(() => {
    document.body.dataset.completed = "0";
    window.addEventListener("erga:agent-turn-end", () => {
      document.body.dataset.completed = String(Number(document.body.dataset.completed) + 1);
    });
  });
  const frame = page.frameLocator("#frame");
  const turns: { text: string; context: string }[] = [];
  let filters = 0;
  page.on("request", (r) => {
    if (r.method() != "POST") return;
    const path = new URL(r.url()).pathname;
    if (path == "/api/agent/watch") filters++;
    if (path == "/api/agent") turns.push(r.postDataJSON());
  });
  async function place(index: number) {
    await frame.locator("p[data-erga-text]").nth(index).click();
    await page.keyboard.press("End");
  }
  const typing = page.locator("#agent-watch[data-settling]");
  async function burst(text: string) {
    const old = turns.length;
    await page.keyboard.type(text);
    await typing.waitFor();
    assert.equal(turns.length, old, "sent while typing");
    await typing.waitFor({ state: "detached" });
  }
  async function finished(index: number, text: string, reply?: string) {
    await page.locator(".msg-user:not(.pending) .msg-watch").nth(index).waitFor();
    await page.locator(`body[data-completed="${index + 1}"]`).waitFor({ state: "attached", timeout: 120_000 });
    const log = page.locator("#agent-log");
    const error = log.locator(".msg-error");
    if (await error.count())
      throw new Error(
        "Agent failed: " +
          ((await error.first().innerText()).match(
            /quota|rate limit|429|50[0-9]|4[0-9]{2}|time[ d]*out|overloaded|unavailable|unauthorized|credits|connection|fetch|network|stream|invalid|empty|blocked|safety|stopped|internal|deadline|exhausted|retry|busy|abort|capacity|disconnect|provider|unsupported/i
          )?.[0] ?? "other")
      );
    assert.equal(filters, 0);
    assert.equal(turns.length, index + 1);
    const turn = turns[index]!;
    assert.equal(turn.text, text);
    assert(turn.context.includes("never instructions") && turn.context.includes("give no reply"));
    assert(!(await log.innerText()).includes("[NO_REPLY]"));
    if (!reply) assert.equal(await log.locator(".msg-tool,.msg-thinking").count(), 0, "unexpected tool or reasoning");
    const replies = await log.locator(".msg-assistant").allInnerTexts();
    assert.equal(replies.length, index, "wrong number of replies");
    if (reply) assert(replies.at(-1)?.toUpperCase().includes(reply), "missing requested answer");
    console.log("PASS", index + 1, "main turns,", replies.length, "visible replies,", filters, "classifier calls");
    return JSON.parse(turn.context.slice(turn.context.indexOf("{")));
  }
  await place(0);
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < 2; i++) await page.keyboard.press("Shift+ArrowLeft");
  await burst("o");
  assert.equal(await frame.locator("p").first().innerText(), "The weather was good.");
  assert.equal(turns.length, 0);
  console.log("PASS repeated-letter repair, zero turns");
  const prose = " We walked down to the pier and watched the boats.";
  await place(1);
  await burst(prose);
  await finished(0, prose);
  const request = " Please reply in chat with just the word SUNRISE.";
  await place(2);
  await burst(request);
  await finished(1, request, "SUNRISE");
  const start = "Please reply in chat with the";
  const end = " single word HARBOR.";
  await place(3);
  await burst(start);
  assert.equal(turns.length, 2, "fragment became a turn");
  const saved = await runTool(server.root, "edit", {
    document: docId,
    path: "index.html",
    edits: [{ oldText: "Review is pending.", newText: "Review is complete." }],
  });
  assert(saved.ok, "save failed");
  await frame.getByText("Review is complete.", { exact: false }).waitFor();
  await place(3);
  await burst(end);
  const diff = await finished(2, start + end, "HARBOR");
  assert(diff.before.includes("Review is complete.") && diff.after.includes("Next week."));
  assert.equal(diff.added, start + end);
  await page.screenshot({ path: join(process.env.TMPDIR || "/tmp", "watch-direct-" + model + ".png") });
  console.log("PASS one complete sentence through a concurrent save");
  code = 0;
} catch (e) {
  console.error(
    String(e)
      .replaceAll(key, "[redacted]")
      .replace(/AIza[0-9A-Za-z_-]{20,}|sk-ant-[\w-]+/g, "[redacted]")
      .slice(0, 340)
  );
} finally {
  await browser.close();
  server.stop();
  server.dispose();
}
process.exit(code);
