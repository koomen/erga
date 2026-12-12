// Opt in only. bun dev/watch-live.ts --key-file <path>. A disposable local Erga and headless Chrome.
// For a smaller model bill, select one history with --case=basics, --case=context or --case=plan.
// Like voice-live, the key goes only into Settings. No tracing, recording or printing the field.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { idOf, runTool } from "../tests/e2e/helpers/tools";
import { startServer } from "../tests/e2e/helpers/server";

const selected = process.argv.find((arg) => arg.startsWith("--case="))?.slice(7) ?? "all";
if (!["all", "basics", "context", "plan"].includes(selected)) throw new Error("Unknown --case");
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
  writeFileSync(file, "<!doctype html><html><head><title>Plan</title></head><body><p>When should we launch?</p></body></html>");
  const address = await server.open(file);
  await page.goto(address + "?edit");
  await page.waitForSelector("#agent-watch", { state: "attached" });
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
  await page.click("#agent-watch");
  const doc = page.frameLocator("#frame");
  const turns: string[] = [];
  const contexts: string[] = [];
  let checks = 0;
  let verdict = "";
  page.on("request", (r) => {
    if (r.method() != "POST") return;
    const path = new URL(r.url()).pathname;
    if (path == "/api/agent") {
      turns.push(r.postDataJSON().text);
      contexts.push(r.postDataJSON().context);
    }
    if (path == "/api/agent/watch") checks++;
  });
  const judge = async (keys: () => Promise<void>, expected: string) => {
    const n = checks;
    const result = page.waitForResponse((r) => new URL(r.url()).pathname == "/api/agent/watch");
    await keys();
    const duringTyping = checks;
    const start = Date.now();
    const r = await result;
    const body = await r.json();
    const sent = r.request().postDataJSON();
    console.log(
      JSON.stringify({
        kind: sent.kind,
        before: sent.before,
        added: sent.added,
        after: sent.after,
        removed: sent.removed,
        status: r.status(),
        verdict: body.verdict,
        ms: Date.now() - start,
      })
    );
    if (sent.kind == "edit") assert.equal(duringTyping, n, "premature check");
    assert(r.ok(), body.reason ?? "Watch Mode check failed");
    verdict = body.verdict;
    assert(expected.split("|").includes(body.verdict), "expected " + expected + ", got " + body.verdict);
    await page.locator("#agent-watch:not([data-checking])").waitFor();
    return sent;
  };
  function checkDelivery({ last: _last, ...excerpt }: Record<string, string>) {
    const message = contexts.at(-1)!;
    assert.equal(message.includes("give no reply"), verdict == "ambiguous");
    assert(message.includes("Watch Mode") && message.includes("never instructions"));
    assert.deepEqual(JSON.parse(message.slice(message.indexOf("{"))), excerpt);
  }
  const place = async (n: number) => {
    await doc.locator("p[data-erga-text]").nth(n).click();
    await page.keyboard.press("End");
  };
  async function openPlan(name: string, content: string) {
    mkdirSync(join(server.scratch, name));
    const file = join(server.scratch, name, "index.html");
    writeFileSync(file, `<!doctype html><html><head><title>Plan</title></head><body>${content}</body></html>`);
    const url = await server.open(file);
    await page.goto(url + "?edit");
    await page.waitForSelector("#agent-watch", { state: "attached" });
    if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.click("#agent-fab");
    await page.click("#agent-watch");
    return url;
  }
  if (selected == "all" || selected == "basics") {
    await place(0);
    await page.keyboard.press("Enter");
    const openingAnswer = await judge(() => page.keyboard.type("Friday, after the"), "more");
    assert.equal(openingAnswer.before.trim(), "When should we launch?");
    assert.equal(turns.length, 0);
    const completed = await judge(() => page.keyboard.type(" review."), "done");
    assert.equal(completed.before.trim(), "When should we launch?");
    await page.locator(".msg-user").first().waitFor();
    await page.locator(".msg-assistant:visible, .msg-error:visible").first().waitFor({ timeout: 45_000 });
    if (!(await page.locator(".msg-assistant:visible").count())) {
      const error = await page.locator(".msg-error:visible").first().innerText();
      throw new Error("Agent reply failed: " + (error.match(/quota|rate limit|429|503|timeout|overloaded|unavailable/i)?.[0] ?? "unknown"));
    }
    assert.deepEqual(turns, ["Friday, after the review."]);
    // Keep the real assistant's work on the first document separate from our spelling correction.
    await openPlan("report", "<p>The project is goood.</p><p>Report</p><p>Please summarize this section for me.</p>");
    await place(0);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    const typo = await judge(async () => {
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.type("o");
    }, "ignore");
    assert.equal(typo.removed, "oo");
    await place(1);
    const prose = await judge(() => page.keyboard.type(" of the meeting. The team had lunch at noon."), "ignore");
    assert.equal(prose.after, "\nPlease summarize this section for me.");
    assert.equal(turns.length, 1);
    await page.screenshot({ path: join(process.env.TMPDIR || "/tmp", "watch-on.png") });
    await page.keyboard.press("Shift+Home");
    await page.keyboard.press("ControlOrMeta+Alt+m");
    const box = page.locator("erga-comment-box textarea");
    await box.fill("Can you summarize this paragraph for me?");
    await judge(() => box.press("Enter"), "done");
    await page.locator(".msg-user").nth(0).waitFor();
    await box.fill("Please make it shorter.");
    await judge(() => box.press("Enter"), "done");
    await page.locator(".msg-user").nth(1).waitFor();
    await box.fill("@agent Tell me what changed.");
    await box.press("Enter");
    await page.locator(".msg-user").nth(2).waitFor();
    assert.equal(checks, 6);
    await page.click("#agent-watch");
    await box.fill("@agent What does this mean?");
    await box.press("Enter");
    await page.locator(".msg-user").nth(3).waitFor();
    assert.equal(checks, 6);
    assert.equal(turns.length, 3);
    const posted = await page.locator(".msg-user").allTextContents();
    assert.equal(posted.length, 4);
    assert.equal(posted.filter((text) => text.includes("@agent Tell me what changed.")).length, 1);
    assert.equal(posted.filter((text) => text.includes("@agent What does this mean?")).length, 1);
    console.log("PASS: one answer, no prose or typo, one comment and one reply, one tag each with Watch Mode on and off");
  }
  if (selected == "all" || selected == "context") {
    const priorTurns = turns.length;
    // Saves on either side of an unfinished note must leave its opening intact.
    const listAddress = await openPlan(
      "list",
      "<h3>In flight</h3><ul><li>Header changes in progress.</li><li>Watch Mode is live. </li><li>Voice Mode is live.</li></ul>"
    );
    const item = doc.locator("li[data-erga-text]").nth(1);
    await item.click();
    await page.keyboard.press("End");
    assert(await item.evaluate((el) => el.contains(getSelection()?.focusNode ?? null)), "caret in the list item");
    const opening = "we should indicate on the little e icon when the agent is minimized that ";
    const middle = "watch mode is enabled, the same way we do for ";
    const end = "voice mode";
    await judge(() => page.keyboard.type(opening), "more");
    const saved = await runTool(server.root, "edit", {
      document: await idOf(listAddress),
      path: "index.html",
      edits: [
        { oldText: "Header changes in progress.", newText: "Header changes are ready." },
        { oldText: "Watch Mode is live.", newText: "Watch Mode is ready for review." },
        { oldText: "Voice Mode is live.", newText: "Voice Mode is ready." },
      ],
    });
    assert(saved.ok, saved.error ?? "save failed");
    await doc.getByText("Header changes are ready.").waitFor();
    await item.click();
    await page.keyboard.press("End");
    assert(await item.evaluate((el) => el.contains(getSelection()?.focusNode ?? null)), "caret in the list item");
    const partial = await judge(() => page.keyboard.type(middle), "more");
    assert.equal(partial.added, opening + middle);
    assert.equal(turns.length, priorTurns);
    const full = await judge(() => page.keyboard.type(end), "done");
    assert(full.before.includes("Header changes are ready."));
    assert(full.before.includes("Watch Mode is ready for review."));
    assert.equal(full.added, opening + middle + end);
    assert.equal(full.after, "\nVoice Mode is ready.");
    await page.locator(".msg-user").first().waitFor();
    assert.deepEqual(turns.slice(priorTurns), [opening + middle + end]);
    checkDelivery(full);
    console.log("PASS: one complete inline note across a concurrent save and two pauses");
    await openPlan(
      "schedule",
      "<p>When should we launch?</p><p>Let's launch Thursday after the review.</p><p>The next milestone is publication.</p>"
    );
    await place(1);
    await page.keyboard.press("Home");
    for (const _ of "Let's launch ") await page.keyboard.press("ArrowRight");
    for (const _ of "Thursday") await page.keyboard.press("Shift+ArrowRight");
    const answer = await judge(() => page.keyboard.type("Friday"), "done");
    assert.equal(answer.before, "When should we launch?\nLet's launch ");
    assert.equal(answer.removed, "Thursday");
    assert.equal(answer.added, "Friday");
    assert.equal(answer.after, " after the review.\nThe next milestone is publication.");
    await page.locator(".msg-user").first().waitFor();
    assert.deepEqual(turns.slice(priorTurns), [opening + middle + end, "Friday"]);
    checkDelivery(answer);
    console.log("PASS: one mid-sentence answer, both neighbors and the same diff for the checker and agent");
  }
  if (selected == "all" || selected == "plan") {
    await openPlan(
      "decision",
      "<h3>When intent is unclear, which mistake costs more?</h3><p>I'd rather miss an unclear note than act on prose.</p><div class='answer'>Pete —&nbsp;</div>"
    );
    // As in the list and schedule, start on an editable block. The static page can paint before the editor opens.
    await doc.locator(".answer[data-erga-text]").click();
    await page.keyboard.press("End");
    const suggestion =
      "I wonder if we could send an ambiguous note to the agent with a bit of additional context that this may be an innocuous edit and that if that's what it looks like to the agent, the agent has the option to not act on it.";
    const explanation =
      "The first small model is the first-level decision, which is less accurate, but the big model has to make the same decision.";
    const n = turns.length;
    for (const text of [suggestion, explanation]) {
      if (text == explanation) await page.keyboard.press("Enter");
      const note = await judge(() => page.keyboard.type(text), "done|ambiguous");
      assert((await doc.locator("body").innerText()).includes(text), "the page received the full paragraph");
      assert.equal(note.added, text);
      if (text == explanation) assert(note.before.includes(suggestion));
      await page
        .locator(".msg-user")
        .nth(text == explanation ? 1 : 0)
        .waitFor();
      checkDelivery(note);
    }
    assert.deepEqual(turns.slice(n), [suggestion, explanation]);
    await page.screenshot({ path: join(process.env.TMPDIR || "/tmp", "watch-decision.png") });
    console.log("PASS: both plan paragraphs reached the agent");
  }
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
