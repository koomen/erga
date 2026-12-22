// The live check "attach-self" (checks.ts): a real Claude Code session, in a real terminal, attaches itself to a
// document's agent pane with this checkout's bridge, as ada; ada talks to it from the pane, and Detaches.
// One line per step: PASS, FAIL, or one SKIP line on a machine with no hc or no claude.
//
// The terminal is the check's own: it starts it with hc (herdr-core), types into it and reads its screen. The bridge
// asks no terminal app anything: Claude Code gets the pane's messages with a background `erga-bridge wait`, which the
// connect command tells it to run.
//
// It costs one haiku session per run. What it makes it removes at its end, also after a failure: the terminal, the
// bridge's token (ada's approval of its OAuth sign-in, in the headless browser: the rule-1 exception of AGENTS.md,
// a test person on a test instance, revoked in the same run), its daemon, the document, the temporary folders, and the
// session's transcripts in ~/.claude/projects. The bridge runs with an ERGA_HOME of its own: Pete's ~/.erga is never
// touched.
//
// Trap: what this process types with `hc send` must carry no hc identity (HC_TERMINAL_ID and the rest), or hc tags it
// `<hc from=...>`, and the pane shows the tag in the turn it mirrors. And the terminal must not inherit this
// process's Claude Code variables (CLAUDE_CODE_SESSION_ID...), or the bridge attaches the wrong session.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { ROOT, scratchRoot } from "../root.ts";
import { type Ok, secondsSince, timed } from "./session.ts";

export interface AttachRun {
  origin: string;
  /** ada's signed-in page. */
  page: Page;
  /** A new document of ada's: its address (a path) and id. */
  newDoc: () => Promise<{ address: string; id: string }>;
  /** A tool of the instance, as ada runs it from her page. */
  tool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
  /** One line of the report. */
  line: (step: string, r: Ok) => void;
  /** The ids of the tokens the run made and has not revoked yet. */
  tokens: string[];
  /** Called once Step 3 (OAuth minting / skip) finishes, so `grant-cap` can safely overlap Steps 4–6. */
  onOAuthDone?: () => void;
  /** Called once Step 6 (Detach) finishes, before Step 7 teardown, so `service-agent` can overlap teardown. */
  onDetached?: () => void;
}

export interface AttachWarmup {
  /** Resolves once Steps 1–2 finish (terminal started and Turn 1 idle, or failed/skipped). */
  ready: Promise<void>;
  /** Runs Steps 3–6 on the pre-warmed terminal, emits Steps 1–7 in order, and tears down. */
  finish(r: AttachRun): Promise<void>;
  /** Tears down the pre-warmed terminal and temp folders if `finish()` was never called. */
  cancel(): Promise<void>;
}

const WORDS = ["kiwi", "otter", "maple", "comet", "pebble", "walnut"];
const word = () => `${WORDS[Math.floor(Math.random() * WORDS.length)]}${Math.random().toString(36).slice(2, 6)}`;

/** This process's environment, for hc: no hc identity (no `<hc from>` tag), and no Claude Code session of its own. */
const plainEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(HC_TERMINAL_ID|HC_SCOPE|OSC7577_TOKEN|CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_.*)$/.test(k))
  );

/** Non-blocking subprocess helper so hc/bridge polling never stalls concurrent Playwright browser work. */
async function runAsync(cmd: string[], env: Record<string, string | undefined>): Promise<{ ok: boolean; out: string; err: string }> {
  const p = Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code == 0, out: out.trim(), err: err.trim() };
}

const hc = (...args: string[]) => runAsync(["hc", ...args], plainEnv());
const hcJson = async <T>(...args: string[]): Promise<T | null> => {
  const [cmd, ...rest] = args;
  const r = await hc(cmd, "--json", ...rest);
  try {
    return r.ok ? (JSON.parse(r.out) as T) : null;
  } catch {
    return null;
  }
};
type HcTerminal = {
  address: string;
  state?: string;
  exit_code?: number | null;
  turn?: number;
  status?: { state?: string } | null;
};

/** Polls an async condition at `stepMs` intervals (default 300 ms for hc subprocess polling). */
async function poll<T>(ready: () => T | Promise<T>, ms: number, stepMs = 300): Promise<T | null> {
  for (const end = Date.now() + ms; ; ) {
    const v = await Promise.resolve()
      .then(ready)
      .catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** What the terminal shows: its screen and history. */
const screen = async (t: string) => (await hc("read", t)).out;

/** Whether the session is between turns, `turns` of them done at least. */
const idle = async (t: string, turns: number) => {
  const g = await hcJson<HcTerminal>("get", t);
  return !!g && g.state == "live" && (g.turn ?? 0) >= turns && /^(done|idle)$/.test(g.status?.state ?? "");
};

const title = (n: number, s: string) => `Attach-self ${n}/7: ${s}`;
const errNote = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

/**
 * Starts Steps 1–2 of `attach-self` immediately (temp folder + `hc run` of Claude Code haiku Turn 1), touching no
 * browser or Erga server so it overlaps cleanly with browser checks. Always call either `finish(r)` or `cancel()`.
 */
export function startAttachWarmup(): AttachWarmup {
  const hasHc = !!Bun.which("hc");
  const hasClaude = !!Bun.which("claude");
  if (!hasHc || !hasClaude) {
    return {
      ready: Promise.resolve(),
      async finish(r) {
        r.line(title(1, "a real hc terminal with Claude Code in it"), {
          ok: null,
          note: `no ${hasHc ? "claude" : "hc"} on this machine`,
        });
        r.onOAuthDone?.();
        r.onDetached?.();
      },
      async cancel() {},
    };
  }

  const id = Math.random().toString(36).slice(2, 8);
  const name = `live-attach-${id}`;
  const tmp = `${realpathSync(scratchRoot())}/erga-live-attach-${id}`;
  // The pane's name for the session: its folder and its agent.
  const label = `erga-live-attach-${id} (Claude Code)`;
  const home = `${tmp}-home`;
  const bin = `${tmp}-bin`;
  let terminal = "";
  let cancelled = false;
  let finished = false;
  let step1Res: Ok = { ok: false, note: "not started" };
  let step2Res: Ok | null = null;

  const cleanLocal = async () => {
    const problems: string[] = [];
    const killTerminal = async () => {
      if (!terminal) return;
      await hc("kill", terminal);
      await poll(async () => (await hcJson<HcTerminal>("get", terminal))?.state != "live", 10_000);
      await hc("rm", terminal);
      if (await hcJson<HcTerminal>("get", terminal)) problems.push(`${terminal} is still there`);
    };
    const stopBridge = () => (existsSync(bin) ? runAsync([`${bin}/erga-bridge`, "stop"], plainEnv()) : Promise.resolve());
    await Promise.all([killTerminal(), stopBridge()]);
    // The session's transcripts: Claude Code keeps them under ~/.claude/projects, by the folder's path.
    for (const d of [tmp, home, bin, join(homedir(), ".claude", "projects", tmp.replace(/[^a-zA-Z0-9-]/g, "-"))])
      rmSync(d, { recursive: true, force: true });
    if (existsSync(home)) problems.push(`${home} is still there`);
    return problems;
  };

  const ready = (async () => {
    try {
      for (const d of [tmp, home, bin]) mkdirSync(d, { recursive: true });
      // The run's bridge, with its ERGA_HOME in the command: the session runs it with no variable to set.
      writeFileSync(`${bin}/erga-bridge`, `#!/bin/sh\nERGA_HOME="${home}" exec "${process.execPath}" "${ROOT}/bridge/core/cli.ts" "$@"\n`, {
        mode: 0o755,
      });
      step1Res = { ok: true, note: tmp };
    } catch (e) {
      step1Res = { ok: false, note: errNote(e) };
      return;
    }
    if (cancelled) return;
    const began = Date.now();
    const took = (r: Ok): Ok => ({ ...r, sec: secondsSince(began) });
    try {
      const started = await hcJson<HcTerminal>(
        "run",
        "--bg",
        "--no-parent",
        "--no-notify",
        "--name",
        name,
        "--cwd",
        tmp,
        "claude",
        "--model",
        "claude-haiku-5-5",
        "Reply to each message that starts with [erga-pane] with PONG and the message's word. Run a command only when a message tells you to.",
        // Its own wait for the pane's messages needs no approval; nothing else is allowed. (After the prompt: the
        // option takes every value that follows it.)
        "--allowedTools",
        `Bash(${bin}/erga-bridge wait:*)`
      );
      if (!started?.address) {
        step2Res = took({ ok: false, note: `hc run: ${(await hc("ls")).err || "no terminal"}` });
        return;
      }
      terminal = started.address;
      if (cancelled) return;
      const turned = await poll(() => (cancelled ? true : idle(terminal, 1)), 90_000);
      if (cancelled) return;
      step2Res = took(
        turned
          ? { ok: true, note: `${terminal} (${name})` }
          : { ok: false, note: `its first turn did not end: ${(await screen(terminal)).slice(-300)}` }
      );
    } catch (e) {
      step2Res = took({ ok: false, note: errNote(e) });
    }
  })();

  return {
    ready,
    async cancel() {
      if (finished || cancelled) return;
      cancelled = true;
      await ready.catch(() => {});
      await cleanLocal().catch(() => {});
    },
    async finish(r: AttachRun) {
      finished = true;
      await ready;
      let doc: { address: string; id: string } | null = null;
      let connection = "";
      let detached = false;
      let tokenId: string | null = null;
      const step = async (n: number, what: string, body: () => Promise<Ok>) => {
        const res = await timed(() => body().catch((e): Ok => ({ ok: false, note: errNote(e) })));
        r.line(title(n, what), res);
        return res.ok === true;
      };
      const bridge = (...args: string[]) => runAsync([`${bin}/erga-bridge`, ...args], plainEnv());

      let sent = "";
      // What the connect tells the session to do, with the run's own bridge in it.
      let next = "";
      /** The session's answer to the pane's message `w`, in the pane. */
      const replied = async (w: string): Promise<Ok> => {
        const reply = await r.until(async () => {
          const all = await answers(r.page);
          return all.map((a) => a.match(new RegExp(`PONG\\W+${w}`, "i"))?.[0]).find(Boolean) ?? null;
        }, 90_000);
        return reply
          ? { ok: true, note: `"${reply}"` }
          : {
              ok: false,
              note: `the pane shows ${JSON.stringify(await answers(r.page))}; the terminal: ${(await screen(terminal)).slice(-300)}`,
            };
      };
      const rest: [number, string, () => Promise<Ok>][] = [
        [
          3,
          "the session runs `erga-bridge connect <document>` and attaches itself, as ada",
          async () => {
            doc = await r.newDoc();
            const url = r.origin + doc.address;
            const turns = (await hcJson<HcTerminal>("get", terminal))?.turn ?? 1;
            // The connect, typed in the terminal as Claude Code's shell command; what it prints goes to a file too.
            const connect = async (n: number) => {
              await hc("send", terminal, `! "${bin}/erga-bridge" connect ${url} > "${tmp}/connect-${n}.json" 2>&1`);
              return r.until(() => {
                try {
                  return JSON.parse(readFileSync(`${tmp}/connect-${n}.json`, "utf8")) as Record<string, string>;
                } catch {
                  return null;
                }
              }, 60_000);
            };
            const first = await connect(1);
            const auth = `${home}/state/auth.json`;
            if (first?.needsAuth) {
              // Unified OAuth 2.1 + PKCE loopback: ada approves the bridge's sign-in on /oauth/authorize.
              await r.page.goto(first.verificationUriComplete);
              await r.page.click('button[name="answer"][value="approve"]');
              const signed = await r.until(() => existsSync(auth) && readFileSync(auth, "utf8").includes(r.origin), 30_000);
              const token = signed ? bridgeToken(r.origin, auth) : null;
              tokenId = token && (await whoami(r.origin, token)).id;
              if (tokenId) r.tokens.push(tokenId);
              if (!tokenId) return { ok: false, note: "ada's approval gave the bridge no token" };
            } else if (first?.error && /has no sign-in for apps/.test(first.error)) {
              return { ok: null, note: `external agents are off on ${r.origin}` };
            } else {
              return { ok: false, note: `the first connect said ${JSON.stringify(first)?.slice(0, 200)}` };
            }
            await poll(() => idle(terminal, turns), 60_000);
            const second = await connect(2);
            if (!second?.ok || !second.id)
              return { ok: false, note: `the connect after the approval said ${JSON.stringify(second)?.slice(0, 200)}` };
            connection = second.id;
            if (second.delivery != "waiter" || !second.next?.includes(`erga-bridge wait ${second.id}`))
              return { ok: false, note: `the connect did not say how the session gets messages: ${JSON.stringify(second).slice(0, 300)}` };
            next = second.next.replaceAll("erga-bridge wait", `${bin}/erga-bridge wait`);
            return { ok: true, note: `${second.id}, approved by ada (token ${tokenId})` };
          },
        ],
        [
          4,
          "the session does what the connect told it: `erga-bridge wait`, in the background",
          async () => {
            await poll(() => idle(terminal, 1), 60_000);
            await hc("send", terminal, next);
            // The command itself, among this machine's processes: the session's screen may fold it away.
            const running = () => runAsync(["pgrep", "-f", `cli.ts wait ${connection}`], plainEnv()).then((p) => p.ok);
            const waiting = await poll(running, 90_000);
            return waiting
              ? { ok: true, note: next.slice(0, 80) }
              : { ok: false, note: `the terminal after the instruction: ${(await screen(terminal)).slice(-300)}` };
          },
        ],
        [
          4,
          "ada sends a message from the document's agent pane",
          async () => {
            const page = r.page;
            await page.goto(r.origin + doc!.address);
            const open = await r.until(async () => {
              if (!(await page.evaluate(`document.body.classList.contains("agent-open")`))) await page.click("#agent-fab");
              return (await page.textContent("#agent-model")) == label;
            }, 30_000);
            if (!open)
              return {
                ok: false,
                note: `the pane's agent is "${await page.textContent("#agent-model").catch(() => "")}", not "${label}"`,
              };
            await poll(() => idle(terminal, 1), 60_000);
            const w = word();
            await page.focus("#agent-input");
            await page.keyboard.insertText(w);
            await page.keyboard.press("Enter");
            sent = w;
            return { ok: true, note: `"${w}" to ${label}` };
          },
        ],
        [5, "the session's wait collects it, and its reply shows in the pane", () => replied(sent)],
        [
          5,
          "a second message arrives too: the session ran its wait again",
          async () => {
            await poll(() => idle(terminal, 1), 60_000);
            const w = word();
            await r.page.focus("#agent-input");
            await r.page.keyboard.insertText(w);
            await r.page.keyboard.press("Enter");
            return replied(w);
          },
        ],
        [
          5,
          "a turn typed in the terminal is mirrored into the pane",
          async () => {
            await poll(() => idle(terminal, 1), 60_000);
            const w = word();
            const typed = `Reply with PONG and the word ${w}.`;
            await hc("send", terminal, typed);
            const mirrored = await r.until(async () => {
              const users = await r.page.evaluate(() =>
                [...document.querySelectorAll("#agent-log .msg-user")].map((e) => e.textContent ?? "")
              );
              const reply = (await answers(r.page)).map((a) => a.match(new RegExp(`PONG\\W+${w}`, "i"))?.[0]).find(Boolean);
              return users.some((u) => u.includes(typed)) && reply ? reply : null;
            }, 60_000);
            return mirrored
              ? { ok: true, note: `"${typed}", answered "${mirrored.trim().slice(0, 60)}"` }
              : { ok: false, note: `the pane shows ${JSON.stringify(await answers(r.page))}` };
          },
        ],
        [
          6,
          "Detach from the pane: the bridge lets go, and the terminal stays alive",
          async () => {
            await r.page.click("#agent-model-btn");
            const rows = await r.page.$$eval("#agent-menu .row", (els) =>
              els
                .filter((e) => e.querySelector(".dc"))
                .map((e) => ({ id: (e as HTMLElement).dataset.id ?? "", name: e.querySelector(".name")?.textContent ?? "" }))
            );
            const { mine, others } = menuSessions(rows, connection);
            if (!mine) return { ok: false, note: `ada's menu has no row of ${connection}${others}` };
            const dc = r.page.locator(`#agent-menu .row[data-id="${mine}"] .dc`);
            const said = await dc.getAttribute("aria-label");
            if (said != `Detach ${label}`) return { ok: false, note: `the menu's button says "${said}"${others}` };
            await dc.click();
            const gone = await poll(async () => !(await bridge("status")).out.includes(connection), 15_000);
            if (!gone) return { ok: false, note: `the bridge still has ${connection}${others}` };
            detached = true;
            const g = await hcJson<HcTerminal>("get", terminal);
            return g?.state == "live" && g.exit_code == null
              ? { ok: true, note: `${connection} detached; ${terminal} is live${others}` }
              : { ok: false, note: `the terminal after Detach: ${JSON.stringify(g)}${others}` };
          },
        ],
      ];

      let oauthSignaled = false;
      let detachSignaled = false;
      const signalOAuth = () => {
        if (oauthSignaled) return;
        oauthSignaled = true;
        r.onOAuthDone?.();
      };
      const signalDetached = () => {
        signalOAuth();
        if (detachSignaled) return;
        detachSignaled = true;
        r.onDetached?.();
      };
      try {
        r.line(title(1, "a temporary folder, and an ERGA_HOME of the run's own"), step1Res);
        if (step1Res.ok !== true) {
          r.line(title(2, "Claude Code (haiku) starts in an hc terminal there"), { ok: null, note: "step 1 failed" });
          for (const [m, desc] of rest) r.line(title(m, desc), { ok: null, note: "step 1 failed" });
        } else {
          const res2 = step2Res ?? { ok: false, note: "warmup did not complete" };
          r.line(title(2, "Claude Code (haiku) starts in an hc terminal there"), res2);
          if (res2.ok !== true) {
            for (const [m, desc] of rest) r.line(title(m, desc), { ok: null, note: "step 2 failed" });
          } else {
            for (const [i, [n, what, body]] of rest.entries()) {
              const ok = await step(n, what, body);
              if (n == 3) signalOAuth();
              if (!ok) {
                for (const [m, desc] of rest.slice(i + 1)) r.line(title(m, desc), { ok: null, note: `step ${n} failed` });
                break;
              }
            }
          }
        }
      } finally {
        signalDetached();
        await step(
          7,
          "teardown: the session detached, the terminal killed and removed, the token revoked, the document deleted, the folders removed",
          async () => {
            const problems: string[] = [];
            // A step that failed before Detach leaves the session in ada's menu on every page: the bridge lets it go first.
            if (connection && !detached) {
              const d = await bridge("disconnect", connection);
              if (!d.ok) problems.push(`disconnect ${connection}: ${(d.err || d.out).slice(0, 200)}`);
            }
            const auth = `${home}/state/auth.json`;
            const token = existsSync(auth) ? bridgeToken(r.origin, auth) : null;
            const revokeToken = async () => {
              if (!tokenId) return;
              await r.tool("revoke", { token: tokenId }).catch((e) => problems.push(`revoke ${tokenId}: ${e}`));
              if (token && (await whoami(r.origin, token)).status == 401) {
                const idx = r.tokens.indexOf(tokenId);
                if (idx >= 0) r.tokens.splice(idx, 1);
              } else problems.push(`the token ${tokenId} still works`);
            };
            const deleteDoc = async () => {
              if (doc) await r.tool("delete_document", { document: doc.id }).catch((e) => problems.push(`delete ${doc!.id}: ${e}`));
            };
            const [, , localProblems] = await Promise.all([revokeToken(), deleteDoc(), cleanLocal()]);
            problems.push(...localProblems);
            return problems.length ? { ok: false, note: problems.join("; ") } : { ok: true, note: "" };
          }
        );
      }
    },
  };
}

/** `bun erga live`'s check of a real terminal agent attached to the pane: steps 1 to 7, a line each. */
export async function attachSelf(r: AttachRun): Promise<void> {
  await startAttachWarmup().finish(r);
}

/**
 * The run's own session among the attached sessions in ada's agent menu (rows with a Detach button), by its connection
 * id, and a note on any other: a leftover of an earlier round, or one attached by hand.
 */
export function menuSessions(rows: readonly { id: string; name: string }[], connection: string): { mine: string | null; others: string } {
  const mine = `local:${connection}`;
  const others = rows.filter((r) => r.id != mine);
  return {
    mine: rows.some((r) => r.id == mine) ? mine : null,
    others: others.length
      ? ` (ada's menu also had ${others.length} other attached session${others.length == 1 ? "" : "s"}: ${others.map((o) => o.name || o.id).join(", ")})`
      : "",
  };
}

const answers = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll("#agent-log .msg-assistant")].map((e) => e.textContent ?? ""));

/** The bridge's access token for `origin`, from its auth.json. */
function bridgeToken(origin: string, auth: string): string | null {
  const file = JSON.parse(readFileSync(auth, "utf8")) as {
    tokens: Record<string, { origin: string; accessToken: string }>;
  };
  return Object.values(file.tokens).find((t) => t.origin == origin)?.accessToken ?? null;
}

/** whoami with a bearer token: its status, and the token's id. */
async function whoami(origin: string, token: string): Promise<{ status: number; id: string | null }> {
  const res = await fetch(`${origin}/api/tools/whoami`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const body = (await res.json().catch(() => ({}))) as {
    result?: { token?: { id: string } };
  };
  return { status: res.status, id: body.result?.token?.id ?? null };
}
