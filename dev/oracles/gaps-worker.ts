// gaps.ts's workers: a process each that loads the oracle with its faults, and takes the faults to try one by one.
// One that a fault keeps waiting, or that crashes, is killed with every process under it.

import { resolve } from "node:path";
import { killTree } from "../workflow/pid.ts";
import { awakeTimeout } from "./gaps-pause";
import { whyGone } from "./gaps-progress";

export const MARKER = "__ERGA_GAPS_JSON__";

export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        yield buf.slice(0, nl);
        buf = buf.slice(nl + 1);
      }
    }
    buf += dec.decode();
    if (buf.length > 0) yield buf;
  } finally {
    reader.releaseLock();
  }
}

export class PersistentWorker {
  private proc: ReturnType<typeof Bun.spawn>;
  private pending: ((msg: { timedOut: boolean; crashed?: boolean; json?: any }) => void) | null = null;
  private queued: any[] = [];
  private stderrBuf = "";
  private stderrRead: Promise<void>;
  dead = false;
  /** The case the worker runs now, of the request it has, and what the cases before it caught (null: none said). */
  at: { ci: number; killedBy?: string; killers: string[] } | null = null;

  constructor(planPath: string, oraclePath: string, targetFilter: string, envMore: Record<string, string>) {
    const preload = resolve(import.meta.dir, "gaps-preload.ts");
    const self = resolve(import.meta.dir, "gaps.ts");
    this.proc = Bun.spawn(["bun", "--preload", preload, self], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ERGA_GAPS_PLAN: planPath,
        ERGA_GAPS_ORACLE: oraclePath,
        ERGA_GAPS_TARGET: targetFilter,
        ERGA_GAPS_MODE: "worker",
        ...envMore,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.pumpStdout();
    this.stderrRead = this.pumpStderr();
    void this.proc.exited.then(() => {
      this.dead = true;
      const p = this.pending;
      if (p) {
        this.pending = null;
        p({ timedOut: false, crashed: true });
      }
    });
  }

  private async pumpStdout() {
    for await (const line of readLines(this.proc.stdout as ReadableStream<Uint8Array>)) {
      const idx = line.indexOf(MARKER);
      if (idx < 0) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line.slice(idx + MARKER.length));
      } catch {
        continue;
      }
      if (parsed?.op == "at") {
        this.at = parsed;
        continue;
      }
      const p = this.pending;
      if (p) {
        this.pending = null;
        p({ timedOut: false, json: parsed });
      } else {
        this.queued.push(parsed);
      }
    }
  }

  private async pumpStderr() {
    try {
      this.stderrBuf = await new Response(this.proc.stderr as ReadableStream<Uint8Array>).text();
    } catch {}
  }

  /** Why no good answer came (gaps-progress.ts). A worker that has ended has all its stderr read first. */
  async why(timedOut: boolean, timeoutMs: number): Promise<string> {
    const { exitCode, signalCode } = this.proc;
    const ended = exitCode != null || signalCode != null ? { exitCode, signal: signalCode } : null;
    // (Not for ever: a process that the worker started may hold its stderr open.)
    if (timedOut || ended) await Promise.race([this.stderrRead, Bun.sleep(5_000)]);
    return whyGone({ timedOut, timeoutMs, ended, stderr: this.stderrBuf });
  }

  nextMessage(timeoutMs: number): Promise<{ timedOut: boolean; crashed?: boolean; json?: any }> {
    if (this.queued.length > 0) return Promise.resolve({ timedOut: false, json: this.queued.shift() });
    if (this.dead) return Promise.resolve({ timedOut: false, crashed: true });
    return new Promise((done) => {
      const timer = awakeTimeout(timeoutMs, () => {
        if (this.pending) {
          this.pending = null;
          this.kill();
          done({ timedOut: true });
        }
      });
      this.pending = (res) => {
        timer.stop();
        done(res);
      };
    });
  }

  async request(payload: unknown, timeoutMs: number): Promise<{ timedOut: boolean; crashed?: boolean; json?: any }> {
    if (this.dead) return { timedOut: false, crashed: true };
    const sink = this.proc.stdin as { write(s: string): void; flush(): void };
    this.at = null;
    try {
      sink.write(`${JSON.stringify(payload)}\n`);
      sink.flush();
    } catch {
      this.kill();
      return { timedOut: false, crashed: true };
    }
    return this.nextMessage(timeoutMs);
  }

  kill() {
    this.dead = true;
    if (this.proc.exitCode == null && this.proc.signalCode == null) killTree(this.proc.pid);
  }

  close() {
    if (this.dead) return;
    try {
      const sink = this.proc.stdin as { write(s: string): void; flush(): void; end(): void };
      sink.write('{"op":"quit"}\n');
      sink.flush();
      sink.end();
    } catch {
      this.kill();
    }
    setTimeout(() => {
      if (!this.dead) this.kill();
    }, 300).unref?.();
  }
}

export async function spawnWorker(
  planPath: string,
  oraclePath: string,
  targetFilter: string,
  envMore: Record<string, string>,
  timeoutMs: number
): Promise<{ timedOut: boolean; json?: any; raw: string }> {
  const preload = resolve(import.meta.dir, "gaps-preload.ts");
  const self = resolve(import.meta.dir, "gaps.ts");
  const proc = Bun.spawn(["bun", "--preload", preload, self], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ERGA_GAPS_PLAN: planPath,
      ERGA_GAPS_ORACLE: oraclePath,
      ERGA_GAPS_TARGET: targetFilter,
      ...envMore,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const idx = out.lastIndexOf(MARKER);
  if (idx >= 0) {
    const line = out.slice(idx + MARKER.length).split("\n")[0]!;
    return { timedOut, json: JSON.parse(line), raw: out + err };
  }
  return { timedOut, raw: (out + "\n" + err).trim() };
}
