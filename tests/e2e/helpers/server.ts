// A dev server for the tests (dev/start.ts: the Worker under Vite, as `bun start`
// runs it), on a free port, with its own state, settings (.dev.vars) and Vite
// cache in a scratch folder, and a clean environment. Signed in as
// DEV_LOGIN ("tester") unless a request says otherwise (server/identity/sign-in.ts:
// ?user=, /auth/github?as=). The editor's files are built once, in
// global-setup.ts (ERGA_BUILT).
//
// Stopping kills the whole tree at once (dev/start.ts, Vite, workerd, and anything
// left running under the scratch folder): tests don't
// need the documents flushed to disk on the way out.
//
// Trap: test files share a dev server, so another file's new document reaches an open /documents page as a live row, and
// the rows can change under a test. Read a row's place with `until`, not once.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRealKey } from "../../../dev/agent-key";
import { freePort } from "../../../dev/browser";
import { descendants, killTree } from "../../../dev/workflow/pid";
import { cleanEnv, ROOT } from "./env";

/** Settings the Worker reads from .dev.vars; anything else in `env` goes to the server's environment. */
const DEV_VARS = new Set([
  "DEV_LOGIN",
  "SESSION_SECRET",
  "ANTHROPIC_API_KEY",
  "ERGA_AGENT_MODEL",
  "GITHUB_CLIENT_SECRET",
  "SSO",
  "SSO_CLIENT_SECRET",
]);
/**
 * What a dev server's Worker reads from the server's environment as it starts (cloudflare.config.ts, `local`): each
 * binding, and the variable it comes from. The tests' built Worker (worker-build.ts) reads them from .dev.vars.
 */
const LOCAL: Record<string, string> = {
  GITHUB_CLIENT_ID: "ERGA_GITHUB_CLIENT_ID",
  SERVER_CONFIG: "ERGA_SERVER_CONFIG",
  ...Object.fromEntries(
    [
      "ERGA_WRITE_DELAY_MS",
      "ERGA_RENDER_ALLOW",
      "ERGA_SITE_RECHECK_MS",
      "ERGA_VIEW_TELL_MS",
      "ERGA_PROBLEM_HOLD_MS",
      "ERGA_VERSION_IDLE_MS",
      "ERGA_VERSION_MAX_MS",
      "ERGA_ROOM_IDLE_MS",
      "ERGA_DEPLOY",
      "ERGA_VERSION",
    ].map((k) => [k, k])
  ),
};

/**
 * Each server's lines about the agent panel's requests (worker/agent-trace.ts: each route's answer, and each call to the
 * person's agent object as the Worker and the object see it), by its root: the last 300, each with its time.
 */
const traces = new Map<string, [at: number, what: string][]>();
export const agentTrace = (root: string): readonly [at: number, what: string][] => traces.get(root) ?? [];

export interface ServerOptions {
  /** .dev.vars (DEV_VARS above) and the server's environment (the rest). */
  env?: Record<string, string>;
  /** The server's environment as is, past .dev.vars (an ANTHROPIC_API_KEY of its own, say). */
  processEnv?: Record<string, string>;
  /** Up to how long to wait for it to answer. */
  startMs?: number;
  /** A folder dev/start.ts opens as it starts (as `bun start <folder>` does), at the same address after every restart: `base`. */
  open?: string;
  /** This port, not a free one: for servers that name each other's address as they start (servers.pair). No second try if it's taken. */
  port?: number;
  /** The local state (ERGA_STATE_DIR) of a server stopped before, to start again on: a restart. Its owner disposes of it. */
  state?: string;
  /** A network's delay on the room's sockets, each way, in ms: "120", or a range "60-180" (dev/latency.ts). */
  latency?: string;
  /** It runs on after this process exits (bun run look --keep): its output goes to server.log in the scratch folder, and its owner stops it by its PID. */
  keep?: boolean;
  /** A dev server (`vite dev`), as `bun start` runs it, not the tests' built Worker: for a check of the dev server itself. */
  dev?: boolean;
}

export interface Server {
  /** http://127.0.0.1:<port> */
  root: string;
  port: number;
  /** The `open` folder's document (no ?edit), else `root`. */
  base: string;
  /** The Worker's local state (ERGA_STATE_DIR): its Durable Objects. */
  state: string;
  /** The scratch folder everything of this server's is in. */
  scratch: string;
  /** What the dev server proves itself to the Worker with (ERGA_LINK_SECRET), for the routes under /__erga/. */
  secret: string;
  /** What it printed lately. */
  output(): string;
  /** Whether its process still runs. */
  alive(): boolean;
  /** Links a file or folder as one of DEV_LOGIN's documents: the document's address (no ?edit). */
  open(path: string): Promise<string>;
  /** Copies tests/e2e/fixtures/<name> into the scratch folder and links it: its folder and address. */
  fixture(name: string): Promise<{ dir: string; address: string }>;
  stop(): void;
  /**
   * Stops it as a restart or a crash would: SIGTERM lets the documents write what's unsaved first (dev/start.ts stops in
   * under 10 s), SIGKILL kills everything at once. The state and the port stay, for start().
   */
  halt(signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
  /** Starts it again after halt(), on the same port, with the same state and settings; `env`: settings that change from now on. */
  start(env?: Record<string, string>): Promise<void>;
  /** Kills it at once (as a deploy cuts a Durable Object off) and starts it again, on the same port and state. */
  restart(): Promise<void>;
  dispose(): void;
  /** Its process's PID. */
  pid(): number | undefined;
}

/**
 * The server's scheduled work, which a deployed Worker's Cron Trigger runs each minute and a test's server never
 * (server/health.ts, tick): the homepage project (/_home), made from templates/landing/, and the homepage. Without it, /
 * is the page in the server's code.
 */
export async function deployHome(server: Pick<Server, "root" | "secret">): Promise<void> {
  const r = await fetch(`${server.root}/__erga/tick?link=${server.secret}`, { method: "POST" });
  if (!r.ok) throw new Error(`POST /__erga/tick: ${r.status}`);
}

/** Servers this worker started and hasn't disposed of: killed when it exits, however it exits. */
const live = new Set<Server>();
process.on("exit", () => {
  for (const s of live) s.dispose();
});

let fixtures = 0;

/**
 * Copies tests/e2e/fixtures/<name> to `dir`. The slides fixture is the slides template with a text of its own: it keeps
 * only its page, and its edits script comes from the template (templates/slides/api.js).
 */
export function copyFixture(name: string, dir: string) {
  cpSync(join(ROOT, "tests/e2e/fixtures", name), dir, { recursive: true });
  if (name == "slides") cpSync(join(ROOT, "templates/slides/api.js"), join(dir, "api.js"));
}

export async function startServer(opts: ServerOptions = {}): Promise<Server> {
  // The run's mark in its name: what a simulated VM starts gets a clean environment, without ERGA_TEST_RUN, but its command
  // line names this folder, so tests/e2e/run.ts's sweep finds it after a worker that was killed.
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), `erga-e2e-${process.env.ERGA_TEST_RUN ? `${process.env.ERGA_TEST_RUN}-` : ""}`));
  const state = opts.state ?? join(scratch, "state"),
    envDir = join(scratch, "env");
  mkdirSync(envDir);
  const vars: Record<string, string> = { DEV_LOGIN: "tester", SESSION_SECRET: crypto.randomUUID(), ...opts.env };
  const plain = Object.fromEntries(Object.entries(opts.env ?? {}).filter(([k]) => !DEV_VARS.has(k)));
  // The tests' built Worker (ERGA_PREVIEW_ROOT, worker-build.ts), unless the server needs what only a dev server
  // reads as it starts: an environment of its own.
  const preview = !!process.env.ERGA_PREVIEW_ROOT && !opts.dev && !opts.processEnv;
  const linkSecret = randomBytes(24).toString("hex");
  /** .dev.vars for a server at `root`: under `vite preview`, with all that the Worker would read from the environment. */
  const writeVars = (root: string) => {
    const all: Record<string, string> = Object.fromEntries(Object.entries(vars).filter(([k, v]) => DEV_VARS.has(k) && v));
    if (preview) {
      const env = cleanEnv(plain);
      for (const [binding, from] of Object.entries(LOCAL)) all[binding] = env[from] ?? "";
      Object.assign(all, {
        ERGA_LINK_SECRET: linkSecret,
        ERGA_DEV_ORIGIN: root,
        ERGA_GITHUB_ORIGIN: plain.ERGA_GITHUB_ORIGIN ?? `${root}/__github`,
        // A members-only server's issuer: the dev server's pretend one (tests/mocks/sso-mock.ts).
        ERGA_SSO_ORIGIN: vars.SSO ? `${root}/__sso` : "",
        // (As dev/agent-key.ts: a placeholder counts as no key.)
        ANTHROPIC_API_KEY: isRealKey(vars.ANTHROPIC_API_KEY) ? vars.ANTHROPIC_API_KEY.trim() : "",
      });
    }
    writeFileSync(
      join(envDir, ".dev.vars"),
      Object.entries(all)
        .map(([k, v]) => `${k}=${v}\n`)
        .join("")
    );
  };
  const env = cleanEnv({
    ERGA_MIRROR_POLL_MS: "150",
    ERGA_MIRROR_DEBOUNCE_MS: "15",
    ...plain,
    ...(opts.latency ? { ERGA_DEV_LATENCY_MS: opts.latency } : {}),
    ...opts.processEnv,
    ...(preview ? { ERGA_PREVIEW_ROOT: process.env.ERGA_PREVIEW_ROOT } : {}),
    ERGA_LINK_SECRET: linkSecret,
    ERGA_STATE_DIR: state,
    ERGA_ENV_DIR: envDir,
    ERGA_VITE_CACHE: join(scratch, "vite"),
    // What the server puts in the temp folder (Miniflare's, for each start of its Worker) goes with its scratch folder.
    TMPDIR: scratch,
    ERGA_INSPECTOR: "0",
    ERGA_BUILT: "1",
  });
  let proc: ChildProcess | null = null;
  let output = "";
  const log = opts.keep ? openSync(join(scratch, "server.log"), "a") : "pipe";
  let port = 0;
  const server: Server = {
    root: "",
    port: 0,
    base: "",
    state,
    scratch,
    secret: linkSecret,
    output: () => (opts.keep ? readFileSync(join(scratch, "server.log"), "utf8").slice(-20_000) : output),
    alive: () => !!proc && proc.exitCode == null && proc.signalCode == null,
    async open(path) {
      const r = await fetch(`${server.root}/__erga/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
        redirect: "manual",
      });
      const at = r.headers.get("location");
      if (r.status != 303 || !at) throw new Error(`opening ${path}: ${r.status} ${await r.text()}`);
      return server.root + at.replace(/[?&]edit$/, "");
    },
    async fixture(name) {
      const dir = join(scratch, "docs", `${name}-${++fixtures}`);
      copyFixture(name, dir);
      return { dir, address: await server.open(dir) };
    },
    stop() {
      const p = proc;
      proc = null;
      if (p?.pid) killTree(p.pid);
    },
    async halt(signal = "SIGTERM") {
      const p = proc;
      if (!p?.pid) return;
      const exited = new Promise<boolean>((r) => {
        if (p.exitCode != null || p.signalCode != null) r(true);
        else p.once("exit", () => r(true));
      });
      const within = (ms: number) => Promise.race([exited, new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
      if (signal == "SIGTERM") {
        proc = null;
        try {
          process.kill(p.pid, "SIGTERM");
        } catch {
          /* gone */
        }
        // Past dev/start.ts's own limit it's stuck: everything goes, as for SIGKILL.
        if (await within(20_000)) {
          // (What it left: not its own pid, which another process may have now.)
          for (const d of descendants(p.pid))
            try {
              process.kill(d, "SIGKILL");
            } catch {}
          return;
        }
        proc = p;
      }
      server.stop();
      await within(10_000);
    },
    async start(more = {}) {
      if (server.alive()) throw new Error(`the dev server at ${server.root} is running`);
      for (const to of [vars, plain, env]) Object.assign(to, more);
      await launch(port, true);
    },
    async restart() {
      server.stop();
      await launch(server.port, true);
    },
    pid: () => proc?.pid,
    dispose() {
      server.stop();
      // For a run that failed: the server's last words, in the folder that ERGA_TEST_LOGS names.
      if (process.env.ERGA_TEST_LOGS && !opts.keep)
        try {
          writeFileSync(join(process.env.ERGA_TEST_LOGS, `server-${process.pid}-${server.port}.log`), output);
        } catch {
          /* no such folder */
        }
      // Anything a test started detached runs from a folder in the scratch one.
      // (The folder is a real path, /private/var/... on a Mac, so that is what its processes' command lines name.)
      spawnSync("pkill", ["-9", "-f", scratch], { timeout: 10_000 });
      live.delete(server);
      rmSync(scratch, { recursive: true, force: true });
    },
  };
  if (!opts.keep) live.add(server);
  /** Starts dev/start.ts on a free port (or on `fixed`) and waits until it answers; `again`: a restart, which waits for its own port. */
  async function launch(fixed?: number, again = false) {
    const until = Date.now() + (opts.startMs ?? 90_000);
    for (let attempt = 0; ; attempt++) {
      // A port that is free now: dev/start.ts refuses a taken one, and we try again.
      const at = fixed ?? (await freePort());
      const root = `http://127.0.0.1:${at}`;
      writeVars(root);
      output = "";
      const p = (proc = spawn("bun", [join(ROOT, "dev/start.ts"), ...(opts.open ? [opts.open] : []), "--port", String(at), "--no-open"], {
        cwd: ROOT,
        env,
        stdio: opts.keep ? ["ignore", log, log] : ["ignore", "pipe", "pipe"],
        detached: true,
      }));
      const trace: [at: number, what: string][] = [];
      traces.set(root, trace);
      const take = () => {
        let partial = "";
        return (c: Buffer) => {
          output = (output + c.toString()).slice(-20_000);
          const lines = (partial + c.toString()).split("\n");
          partial = lines.pop()!.slice(-2000);
          for (const l of lines) {
            const m = /erga-agent (\d+) (.*)/.exec(l);
            if (m) trace.push([Number(m[1]), m[2].slice(0, 200)]);
          }
          trace.splice(0, trace.length - 300);
        };
      };
      p.stdout?.on("data", take());
      p.stderr?.on("data", take());
      if (opts.keep) p.unref();
      let exited: number | null = null,
        up = false;
      p.on("exit", (code, signal) => {
        exited = code ?? 1;
        // Stopped by nobody, once it was up: say why, for the test that finds it gone.
        if (proc == p && up)
          console.error(`the dev server at ${server.root} stopped by itself (${signal ?? `exit ${code}`}):\n${output.slice(-3000)}`);
      });
      // Up once a page that reads the database answers (the server migrates it as it starts), and the folder it opens is open.
      // With SSO the gate lets nobody by but to the health report, which reads the database too.
      while (Date.now() < until && exited == null) {
        const doc = opts.open ? new RegExp(`editing .*: http://localhost:${at}(/[a-z0-9-]+/[a-z0-9-]+)`).exec(output)?.[1] : "";
        const ok =
          doc != null &&
          (await fetch(opts.open ? `${root}${doc}/api/doc` : `${root}${vars.SSO ? "/api/health" : "/documents"}`, {
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
          }).then(
            (r) => r.ok,
            () => false
          ));
        if (ok) {
          up = true;
          port = at;
          Object.assign(server, { root, port, base: root + doc });
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      // Another server took the port between freePort and dev/start.ts ("port n is taken"), or after dev/start.ts looked
      // and before Vite listened ("Port n is already in use": seconds, on a slow machine): once more, on another. (A
      // restart keeps its port: the killed one's socket may linger a moment, so it tries that port again.)
      if (
        exited != null &&
        /port \d+ is (taken|already in use)/i.test(server.output()) &&
        !(fixed && !again) &&
        attempt < (again ? 40 : 3)
      ) {
        if (again) await new Promise((r) => setTimeout(r, 80));
        continue;
      }
      server.dispose();
      throw new Error(`the dev server didn't start (${exited != null ? `exit ${exited}` : "timed out"}):\n${output.slice(-4000)}`);
    }
  }
  await launch(opts.port);
  return server;
}
