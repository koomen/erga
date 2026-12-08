// The live check "attach-self" (checks.ts): a real Claude Code session, in a real hc (herdr-core) terminal, attaches
// itself to a document's agent pane with this checkout's bridge, as ada; ada talks to it from the pane, and Detaches.
// One line per step: PASS, FAIL, or one SKIP line on a machine with no hc or no claude.
//
// It costs one haiku session per run. What it makes it removes at its end, also after a failure: the terminal, the
// bridge's token (ada's approval of its device sign-in, in the headless browser: the rule-1 exception of AGENTS.md,
// a test person on a test instance, revoked in the same run), its daemon, the document, the temporary folders, and the
// session's transcripts in ~/.claude/projects. The bridge runs with an ERGA_HOME of its own: Pete's ~/.erga is never
// touched.
//
// Trap: what this process sends with `hc send` must carry no hc identity (HC_TERMINAL_ID and the rest), or hc tags it
// `<hc from=...>`, the very tag the check says the pane's messages lack. And the terminal must not inherit this
// process's Claude Code variables (CLAUDE_CODE_SESSION_ID...), or the bridge attaches the wrong session.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { ROOT, scratchRoot, sh } from "../root.ts";

type Ok = { ok: boolean | null; note: string };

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
}

const WORDS = ["kiwi", "otter", "maple", "comet", "pebble", "walnut"];
const word = () => `${WORDS[Math.floor(Math.random() * WORDS.length)]}${Math.random().toString(36).slice(2, 6)}`;

/** This process's environment, for hc: no hc identity (no `<hc from>` tag), and no Claude Code session of its own. */
const plainEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(HC_TERMINAL_ID|HC_SCOPE|OSC7577_TOKEN|CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_.*)$/.test(k))
  );
const hc = (...args: string[]) => sh(["hc", ...args], { env: plainEnv() });
const hcJson = <T>(...args: string[]): T | null => {
  const [cmd, ...rest] = args;
  const r = hc(cmd, "--json", ...rest);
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

/** What the terminal shows: its screen and history. */
const screen = (t: string) => hc("read", t).out;

/** Whether the session is between turns, `turns` of them done at least. */
const idle = (t: string, turns: number) => {
  const g = hcJson<HcTerminal>("get", t);
  return !!g && g.state == "live" && (g.turn ?? 0) >= turns && /^(done|idle)$/.test(g.status?.state ?? "");
};

/** `bun erga live`'s check of a real terminal agent attached to the pane: steps 1 to 7, a line each. */
export async function attachSelf(r: AttachRun): Promise<void> {
  const title = (n: number, s: string) => `Attach-self ${n}/7: ${s}`;
  if (!Bun.which("hc") || !Bun.which("claude")) {
    r.line(title(1, "a real hc terminal with Claude Code in it"), {
      ok: null,
      note: `no ${Bun.which("hc") ? "claude" : "hc"} on this machine`,
    });
    return;
  }
  const id = Math.random().toString(36).slice(2, 8);
  const name = `live-attach-${id}`;
  const tmp = realpathSync(scratchRoot()) + `/erga-live-attach-${id}`;
  const home = `${tmp}-home`;
  const bin = `${tmp}-bin`;
  let terminal = "";
  let doc: { address: string; id: string } | null = null;
  let connection = "";
  let tokenId: string | null = null;
  const step = async (n: number, what: string, body: () => Promise<Ok>) => {
    let res: Ok;
    try {
      res = await body();
    } catch (e) {
      res = {
        ok: false,
        note: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300),
      };
    }
    r.line(title(n, what), res);
    return res.ok === true;
  };
  const bridge = (...args: string[]) =>
    sh([`${bin}/erga-bridge`, ...args], {
      env: { ...plainEnv(), ERGA_HOME: home },
    });

  let sent = "";
  const steps: [number, string, () => Promise<Ok>][] = [
    [
      1,
      "a temporary folder, and an ERGA_HOME of the run's own",
      async () => {
        for (const d of [tmp, home, bin]) mkdirSync(d, { recursive: true });
        writeFileSync(`${bin}/erga-bridge`, `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/bridge/core/cli.ts" "$@"\n`, { mode: 0o755 });
        return { ok: true, note: tmp };
      },
    ],
    [
      2,
      "Claude Code (haiku) starts in an hc terminal there",
      async () => {
        const started = hcJson<HcTerminal>(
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
          "Reply to each message that starts with [erga-pane] with PONG and the message's word, and do nothing else."
        );
        if (!started?.address)
          return {
            ok: false,
            note: `hc run: ${hc("ls").err || "no terminal"}`,
          };
        terminal = started.address;
        if (!(await r.until(() => idle(terminal, 1), 90_000)))
          return {
            ok: false,
            note: `its first turn did not end: ${screen(terminal).slice(-300)}`,
          };
        return { ok: true, note: `${terminal} (${name})` };
      },
    ],
    [
      3,
      "the session runs `erga-bridge connect <document>` and attaches itself, as ada",
      async () => {
        doc = await r.newDoc();
        const url = r.origin + doc.address;
        const turns = hcJson<HcTerminal>("get", terminal)?.turn ?? 1;
        // The connect, typed in the terminal as Claude Code's shell command; what it prints goes to a file too.
        const connect = (n: number) => {
          hc("send", terminal, `! PATH="${bin}:$PATH" ERGA_HOME="${home}" erga-bridge connect ${url} > "${tmp}/connect-${n}.json" 2>&1`);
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
          // OAuth / device mode: ada approves the bridge's device sign-in.
          await r.page.goto(first.verificationUriComplete);
          await r.page.click('button[name="answer"][value="approve"]');
          const signed = await r.until(() => existsSync(auth) && readFileSync(auth, "utf8").includes(r.origin), 30_000);
          const token = signed ? bridgeToken(r.origin, auth) : null;
          tokenId = token && (await whoami(r.origin, token)).id;
          if (tokenId) r.tokens.push(tokenId);
          if (!tokenId) return { ok: false, note: "ada's approval gave the bridge no token" };
        } else if (first?.error && /Device authorization failed \((401|404)\)/.test(first.error)) {
          // Bridge mode (zero public device OAuth, e.g. AWS SSO default): ada mints a pasted token via /tokens/new.
          const minted = await r.page.request.post(`${r.origin}/tokens/new`, {
            headers: { Origin: r.origin },
            data: { label: "Erga Bridge (live check)", scope: "documents" },
          });
          if (minted.status() == 403 || minted.status() == 404) return { ok: null, note: `pasted tokens unavailable (${minted.status()})` };
          const token = minted.headers()["x-erga-token"] ?? "";
          const body = (await minted.json().catch(() => ({}))) as { ok?: boolean; info?: { id?: string; expires?: number } };
          if (!minted.ok() || !token || !body.info?.id)
            return { ok: false, note: `POST /tokens/new gave ${minted.status()} without a token` };
          tokenId = body.info.id;
          r.tokens.push(tokenId);
          const logged = bridge("login", r.origin, "--token", token);
          if (!logged.ok) return { ok: false, note: `erga-bridge login --token failed: ${(logged.err || logged.out).slice(0, 200)}` };
        } else {
          return {
            ok: false,
            note: `the first connect said ${JSON.stringify(first)?.slice(0, 200)}`,
          };
        }
        await r.until(() => idle(terminal, turns), 60_000);
        const second = await connect(2);
        if (!second?.ok || !second.id)
          return {
            ok: false,
            note: `the connect after the approval said ${JSON.stringify(second)?.slice(0, 200)}`,
          };
        connection = second.id;
        return {
          ok: true,
          note: `${second.id}, approved by ada (token ${tokenId})`,
        };
      },
    ],
    [
      4,
      "ada sends a message from the document's agent pane",
      async () => {
        const page = r.page;
        await page.goto(r.origin + doc!.address);
        const label = `Claude Code (${name})`;
        const open = await r.until(async () => {
          if (!(await page.evaluate(`document.body.classList.contains("agent-open")`))) await page.click("#agent-fab");
          return (await page.textContent("#agent-model")) == label;
        }, 30_000);
        if (!open)
          return {
            ok: false,
            note: `the pane's agent is "${await page.textContent("#agent-model").catch(() => "")}", not "${label}"`,
          };
        await r.until(() => idle(terminal, 1), 60_000);
        const w = word();
        await page.focus("#agent-input");
        await page.keyboard.insertText(w);
        await page.keyboard.press("Enter");
        sent = w;
        return { ok: true, note: `"${w}" to ${label}` };
      },
    ],
    [
      5,
      "the terminal reads it as [erga-pane] with no <hc from=...> tag",
      async () => {
        const seen = await r.until(() => {
          const s = screen(terminal);
          return s.includes(`[erga-pane] ${sent}`) ? s : null;
        }, 30_000);
        if (!seen)
          return {
            ok: false,
            note: `the terminal shows no "[erga-pane] ${sent}": ${screen(terminal).slice(-300)}`,
          };
        const at = seen.lastIndexOf(`[erga-pane] ${sent}`);
        return /<hc from=/.test(seen.slice(Math.max(0, at - 200), at + 200))
          ? {
              ok: false,
              note: `it came with an <hc from> tag: ${seen.slice(Math.max(0, at - 120), at + 60)}`,
            }
          : { ok: true, note: `"[erga-pane] ${sent}"` };
      },
    ],
    [
      5,
      "the session's reply shows in the pane",
      async () => {
        const reply = await r.until(async () => {
          const all = await answers(r.page);
          return all.map((a) => a.match(new RegExp(`PONG\\W+${sent}`, "i"))?.[0]).find(Boolean) ?? null;
        }, 60_000);
        return reply
          ? { ok: true, note: `"${reply}"` }
          : {
              ok: false,
              note: `the pane shows ${JSON.stringify(await answers(r.page))}`,
            };
      },
    ],
    [
      5,
      "a turn typed in the terminal is mirrored into the pane",
      async () => {
        await r.until(() => idle(terminal, 1), 60_000);
        const w = word();
        const typed = `Reply with PONG and the word ${w}.`;
        hc("send", terminal, typed);
        const mirrored = await r.until(async () => {
          const users = await r.page.evaluate(() => [...document.querySelectorAll("#agent-log .msg-user")].map((e) => e.textContent ?? ""));
          const reply = (await answers(r.page)).map((a) => a.match(new RegExp(`PONG\\W+${w}`, "i"))?.[0]).find(Boolean);
          return users.some((u) => u.includes(typed)) && reply ? reply : null;
        }, 60_000);
        return mirrored
          ? {
              ok: true,
              note: `"${typed}", answered "${mirrored.trim().slice(0, 60)}"`,
            }
          : {
              ok: false,
              note: `the pane shows ${JSON.stringify(await answers(r.page))}`,
            };
      },
    ],
    [
      6,
      "Detach from the pane: the bridge lets go, and the terminal stays alive",
      async () => {
        await r.page.click("#agent-model-btn");
        const dc = r.page.locator("#agent-menu .dc");
        const said = await dc.getAttribute("aria-label");
        if (said != `Detach Claude Code (${name})`) return { ok: false, note: `the menu's button says "${said}"` };
        await dc.click();
        const gone = await r.until(() => !bridge("status").out.includes(connection), 15_000);
        if (!gone) return { ok: false, note: `the bridge still has ${connection}` };
        const g = hcJson<HcTerminal>("get", terminal);
        return g?.state == "live" && g.exit_code == null
          ? { ok: true, note: `${connection} detached; ${terminal} is live` }
          : {
              ok: false,
              note: `the terminal after Detach: ${JSON.stringify(g)}`,
            };
      },
    ],
  ];
  try {
    for (const [i, [n, what, body]] of steps.entries())
      if (!(await step(n, what, body))) {
        for (const [m, rest] of steps.slice(i + 1)) r.line(title(m, rest), { ok: null, note: `step ${n} failed` });
        break;
      }
  } finally {
    await step(7, "teardown: the terminal killed and removed, the token revoked, the document deleted, the folders removed", async () => {
      const problems: string[] = [];
      if (terminal) {
        hc("kill", terminal);
        await r.until(() => hcJson<HcTerminal>("get", terminal)?.state != "live", 10_000);
        hc("rm", terminal);
        if (hcJson<HcTerminal>("get", terminal)) problems.push(`${terminal} is still there`);
      }
      const auth = `${home}/state/auth.json`;
      const token = existsSync(auth) ? bridgeToken(r.origin, auth) : null;
      if (tokenId) {
        await r.tool("revoke", { token: tokenId }).catch((e) => problems.push(`revoke ${tokenId}: ${e}`));
        if (token && (await whoami(r.origin, token)).status == 401) r.tokens.splice(r.tokens.indexOf(tokenId), 1);
        else problems.push(`the token ${tokenId} still works`);
      }
      if (existsSync(bin)) bridge("stop");
      if (doc) {
        await r.tool("delete_document", { document: doc.id }).catch((e) => problems.push(`delete ${doc!.id}: ${e}`));
      }
      // The session's transcripts: Claude Code keeps them under ~/.claude/projects, by the folder's path.
      for (const d of [tmp, home, bin, join(homedir(), ".claude", "projects", tmp.replace(/[^a-zA-Z0-9-]/g, "-"))])
        rmSync(d, { recursive: true, force: true });
      if (existsSync(home)) problems.push(`${home} is still there`);
      return problems.length ? { ok: false, note: problems.join("; ") } : { ok: true, note: "" };
    });
  }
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
