#!/usr/bin/env bun
// Voice Mode against the real Google Live API, end to end: a local Erga (the tests' built Worker), headless Chromium
// whose microphone plays a WAV of spoken English (macOS `say`), the agent's panel, the voice button. It prints what the
// page's voice socket heard from the server, the box's text and the hint as they change, and the server's `voice:`
// lines, and records a video. It calls Google, so it never runs in the suite.
//
//   bun dev/voice-live.ts --bad-key                   the person's saved Gemini key is a made-up one: the red note and
//                                                     the browser's speech are expected
//   bun dev/voice-live.ts --silent-google             the voice socket opens and nothing answers: at 5 s, the red note
//                                                     and the browser's speech are expected
//   bun dev/voice-live.ts --key-file <path>           the person saves the key in the file on the settings page, as
//                                                     a person does; the spoken words are expected in the box
//     ... --check error | --check late                the turn check answers with an error, or never: the turn is
//                                                     expected to go to the agent at the pause, with no note
//     ... --wav <path>                                the mic plays this file instead (silence, a hum, clicks): for the
//                                                     whole 30 s no activity is expected to open, the box to stay empty
//                                                     and nothing to go to the agent
//
// The key is read from the file and goes only into the page's key field: it is never printed. Every line printed is
// masked too.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startServer } from "../tests/e2e/helpers/server";

const argv = process.argv.slice(2);
const silent = argv.includes("--silent-google");
const check = argv.includes("--check") ? argv[argv.indexOf("--check") + 1] : null;
if (check && check != "error" && check != "late") throw new Error("--check error or --check late");
const bad = argv.includes("--bad-key") || silent;
const keyFile = argv[argv.indexOf("--key-file") + 1];
if (!bad && !argv.includes("--key-file")) throw new Error("--bad-key or --key-file <path>");
const KEY = bad
  ? `AIzaSyNOTAREALKEY${"0".repeat(18)}`
  : readFileSync(keyFile, "utf8")
      .trim()
      .replace(/^GEMINI_API_KEY=/, "")
      .replace(/^(["'])(.*)\1$/, "$2");
// --say "<words>": other words (say's [[slnc <ms>]] makes a pause inside them).
const SAID = argv.includes("--say") ? argv[argv.indexOf("--say") + 1] : "Add a heading called Groceries to this page.";
const mask = (t: string) => t.replaceAll(KEY, "[the key]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[a key]");
const say = (t: string) => console.log(mask(t));

const out = mkdtempSync(join(tmpdir(), "voice-live-"));
const sound = argv.includes("--wav") ? argv[argv.indexOf("--wav") + 1] : null;
const wav = sound ?? join(out, "speech.wav");
// 16-bit PCM at 48 kHz: the sentence once, then 40 s of silence (Chrome loops the file).
const made = sound ? null : spawnSync("say", ["-o", wav, "--data-format=LEI16@48000", `[[slnc 1500]] ${SAID} [[slnc 40000]]`]);
if (made?.status) throw new Error(`say: ${made.stderr}`);
let opened = 0;

const server = await startServer();
// --chrome: Google Chrome itself (headless, a throwaway profile), whose browser speech can start, as a person's does.
const browser = await chromium.launch({
  ...(argv.includes("--chrome") ? { executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true } : {}),
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`],
});
let code = 1;
try {
  const context = await browser.newContext({
    recordVideo: { dir: out, size: { width: 1100, height: 800 } },
    viewport: { width: 1100, height: 800 },
  });
  await context.grantPermissions(["microphone"]);
  const page = await context.newPage();
  // --silent-google: the page's voice socket opens and nothing ever answers, as on erga.dev at 07:26Z and 07:31Z.
  if (silent) await page.routeWebSocket(/\/api\/agent\/voice/, () => {});
  // --check: the page's check never reaches the server; it gets an error back, or nothing.
  if (check)
    await page.routeWebSocket(/\/api\/agent\/voice/, (ws) => {
      const server = ws.connectToServer();
      const t0 = Date.now();
      say("voice socket opened (its check simulated)");
      ws.onMessage((m) => {
        const asked = typeof m == "string" && m.startsWith('{"check"') ? (JSON.parse(m).check.seq as number) : null;
        if (asked == null) return server.send(m);
        say(
          `  ${Date.now() - t0} ms page → server: ${m.slice(0, 200)} (${check == "error" ? "answered with an error" : "never answered"})`
        );
        if (check == "error")
          ws.send(JSON.stringify({ seq: asked, error: "Simulated: this model is currently experiencing high demand." }));
      });
      server.onMessage((m) => {
        say(`  ${Date.now() - t0} ms server → page: ${String(m).slice(0, 300)}`);
        ws.send(m);
      });
    });
  page.on("pageerror", (e) => say(`page error: ${e.message}`));
  page.on("websocket", (ws) => {
    if (!ws.url().includes("/api/agent/voice")) return;
    const t0 = Date.now();
    say(`voice socket opened`);
    ws.on("framereceived", (f) => say(`  ${Date.now() - t0} ms server → page: ${String(f.payload).slice(0, 300)}`));
    ws.on("framesent", (f) => {
      const p = String(f.payload);
      if (p.includes('"start":true')) opened++;
      if (!p.includes('"audio"')) say(`  ${Date.now() - t0} ms page → server: ${p.slice(0, 200)}`);
    });
    ws.on("close", () => say(`  ${Date.now() - t0} ms voice socket closed`));
  });
  const doc = await server.fixture("empty");
  await page.goto(`${doc.address}?edit`);
  await page.waitForSelector("#agent-fab, #agent-input", { state: "attached", timeout: 20_000 });

  {
    // As a person does: Settings, the Google row, paste, Save. (Locally a stand-in answers the key's check for Google:
    // a made-up key is saved too, and only Google's Live socket refuses it.)
    await page.evaluate(() => (location.hash = "#settings"));
    const field = page.getByLabel("Google Gemini API key");
    await field.waitFor({ timeout: 10_000 });
    await field.fill(KEY);
    await field.press("Enter");
    await page
      .getByText(/Set · ends in/)
      .first()
      .waitFor({ timeout: 15_000 });
    say("the key is saved on the settings page");
    await page.keyboard.press("Escape");
  }

  if (argv.includes("--bundle"))
    say(
      `bundle: ${await page.evaluate(async () => {
        const srcs = [...document.scripts].map((x) => x.src).filter(Boolean);
        const found: string[] = [];
        for (const u of srcs) {
          const t = await (await fetch(u)).text();
          if (t.includes("schedule-start-timeout"))
            found.push(`${u.split("/").pop()} ready-limit:${t.includes("answer in 5 s")} g-answered:${t.includes("g-answered")}`);
        }
        const inline = [...document.scripts].filter((x) => !x.src && x.textContent!.includes("schedule-start-timeout"));
        for (const x of inline) found.push(`inline ready-limit:${x.textContent!.includes("answer in 5 s")}`);
        return found.join("; ") || `none of ${srcs.length} scripts`;
      })}`
    );
  if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.click("#agent-fab");
  await page.waitForSelector("#agent-voice", { state: "visible", timeout: 10_000 });
  await page.click("#agent-voice");
  say("voice turned on");

  const seen = { box: "", hint: "", phase: "" };
  let seenSent = "",
    typed = false;
  const until = Date.now() + 30_000;
  let shot = 0;
  while (Date.now() < until) {
    const now = await page.evaluate(() => {
      const hint = document.getElementById("agent-hint")!;
      return {
        box: (document.getElementById("agent-input") as HTMLTextAreaElement).value,
        hint: hint.hidden ? "" : (hint.textContent ?? ""),
        phase: document.getElementById("agent-voice")!.dataset.voice ?? "",
        sent: [...document.querySelectorAll(".msg-user")].map((m) => m.textContent).join(" | "),
      };
    });
    typed ||= !!now.box;
    for (const k of ["box", "hint", "phase"] as const)
      if (now[k] != seen[k]) {
        seen[k] = now[k];
        say(`${k}: ${JSON.stringify(now[k])}`);
      }
    if (now.sent && now.sent != seenSent) {
      seenSent = now.sent;
      say(`sent to the agent: ${now.sent}`);
      // --listen-on: keep listening after a turn goes (what the next words do).
      if (!argv.includes("--listen-on")) break;
    }
    if (shot++ % 4 == 0) await page.screenshot({ path: join(out, `frame-${String(shot).padStart(3, "0")}.png`) });
    await page.waitForTimeout(500);
  }
  await page.screenshot({ path: join(out, "last.png") });
  const heard = /groceries/i.test(seen.box) || (await page.evaluate(() => /groceries/i.test(document.body.innerText)));
  // --expect "<regex>": the one message that must go to the agent, and nothing else (with --listen-on, the whole 30 s).
  const expected = argv.includes("--expect") ? argv[argv.indexOf("--expect") + 1] : null;
  const sentAll = await page.evaluate(() => [...document.querySelectorAll(".msg-user")].map((m) => (m.textContent ?? "").trim()));
  if (expected != null) say(`sent: ${JSON.stringify(sentAll)}; expected one message matching /^${expected}$/i`);
  const noted = /couldn't tell/.test(seen.hint);
  if (check) say(noted ? "a note about the check showed" : "no note about the check");
  if (sound) say(`activities opened: ${opened}; anything typed: ${typed}; sent: ${JSON.stringify(sentAll)}`);
  code = sound
    ? opened == 0 && !typed && sentAll.length == 0
      ? 0
      : 1
    : expected != null
      ? sentAll.length == 1 && new RegExp(`^${expected}$`, "i").test(sentAll[0])
        ? 0
        : 1
      : check
        ? (await page.evaluate(() => [...document.querySelectorAll(".msg-user")].some((m) => /groceries/i.test(m.textContent ?? "")))) &&
          !noted
          ? 0
          : 1
        : bad
          ? /Voice Mode uses the browser's speech recognition/.test(seen.hint) || /browser/i.test(seen.hint)
            ? 0
            : 1
          : heard
            ? 0
            : 1;
  await context.close();
} finally {
  await browser.close();
  for (const line of server.output().split("\n")) if (line.includes("voice:")) say(`server: ${line}`);
  server.stop();
  server.dispose();
}
mkdirSync(out, { recursive: true });
say(`frames, video and last.png: ${out}`);
say(code ? "FAIL" : "PASS");
process.exit(code);
