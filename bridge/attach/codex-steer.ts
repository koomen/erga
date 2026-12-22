// A second client of the attached Codex's local app server. Never starts a server, loads a thread or starts a turn.
import { lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { BRIDGE_VERSION } from "../core/updater.ts";
import { codexInput, steeredTurn, turnSteer } from "../drivers/codex-app.ts";
import type { Outcome } from "../drivers/stdio.ts";
import { type AttachTarget, defaultCodexHome } from "./detect.ts";

const unavailable = "the local Codex app server is unavailable. Try again when the turn ends";
const changed = "this Codex turn is no longer active. Check the terminal and try again";

// `codex app-server --listen unix://` (also the default for `app-server proxy`). Only the owner's private socket.
function controlSocket(home = defaultCodexHome()): string | null {
  if (!isAbsolute(home)) return null;
  try {
    // Codex uses a symlink to a shorter private socket for long home paths on macOS.
    const dir = join(home, "app-server-control");
    const path = join(dir, "app-server-control.sock");
    if (/[:%?#\\\s]/.test(path)) return null;
    const uid = process.getuid?.();
    const parent = lstatSync(dir);
    if (parent.uid != uid || !parent.isDirectory() || parent.mode & 0o077) return null;
    const sock = statSync(path);
    return sock.uid == uid && sock.isSocket() && !(sock.mode & 0o077) ? path : null;
  } catch {
    return null;
  }
}

// A shared Codex daemon can inherit a terminal and PID from a different Herdr session.
export async function codexStillOpen(target: AttachTarget): Promise<boolean> {
  return target.delivery == "codex" && (await codexControl(target, { op: "check" })).ok;
}

type Action =
  | { op: "check" }
  | { op: "inspect"; active: (id: string | undefined) => void }
  | { op: "steer"; turn: string; id: string; text: string; beforeSend: () => boolean };

/** Inspect on attach only. Never discover a new target for a correction already in flight. */
export async function codexControl(target: AttachTarget, action: Action): Promise<Outcome> {
  const path = controlSocket(target.codexHome);
  if (!path) return { ok: false, reason: unavailable };
  let ws: WebSocket;
  try {
    ws = new WebSocket(`ws+unix://${path}`);
  } catch {
    return { ok: false, reason: unavailable };
  }
  const threadId = target.sessionId;
  return new Promise((resolve) => {
    type Request = "initialize" | "thread/read" | "thread/turns/list" | "turn/steer";
    let waiting: Request | null = "initialize";
    const finish = (result: Outcome) => {
      if (!waiting) return;
      waiting = null;
      clearTimeout(timer);
      resolve(result);
      ws.close();
    };
    const fail = (reason: string) => {
      // We know it's busy, even if listing the turn failed. Don't queue an idle prompt.
      if (waiting == "thread/turns/list" && action.op == "inspect") action.active(undefined);
      finish({ ok: false, reason });
    };
    const lost = () =>
      waiting == "turn/steer" ? finish({ ok: false, unconfirmed: true, reason: "Codex did not confirm receipt" }) : fail(unavailable);
    const timer = setTimeout(lost, action.op == "steer" ? 10_000 : 2_000);
    ws.onclose = ws.onerror = lost;
    const send = (method: Request, params: object) => {
      if (!waiting) return;
      waiting = method;
      try {
        ws.send(JSON.stringify({ id: method, method, params }));
      } catch {
        lost();
      }
    };
    ws.onopen = () => send("initialize", { clientInfo: { name: "erga-bridge", version: BRIDGE_VERSION } });
    ws.onmessage = (event) => {
      try {
        const { id, method, result, error } = JSON.parse(event.data);
        if (method || id !== waiting || !waiting) return;
        if (error) return fail(waiting == "initialize" ? unavailable : changed);
        if (!result) return lost();
        if (waiting == "initialize") {
          ws.send(JSON.stringify({ method: "initialized" }));
          send("thread/read", { threadId, includeTurns: false });
        } else if (waiting == "thread/read") {
          if (result.thread?.id !== threadId) return fail(changed);
          const status = result.thread.status?.type;
          if (action.op == "check") return status == "active" || status == "idle" ? finish({ ok: true }) : fail(changed);
          if (status !== "active") return fail(changed);
          if (action.op == "inspect") return send("thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" });
          if (!action.beforeSend()) return fail(changed);
          send("turn/steer", turnSteer(threadId, action.turn, action.id, codexInput(action.text)));
        } else if (waiting == "thread/turns/list" && action.op == "inspect") {
          const turn = result.data?.[0];
          if (turn?.status == "completed" || turn?.status == "interrupted" || turn?.status == "failed") return finish({ ok: true });
          if (turn?.status !== "inProgress" || typeof turn.id != "string" || !turn.id) return fail(changed);
          action.active(turn.id);
          finish({ ok: true });
        } else if (action.op == "steer" && steeredTurn(result) === action.turn) finish({ ok: true });
        else lost();
      } catch {
        lost();
      }
    };
  });
}
