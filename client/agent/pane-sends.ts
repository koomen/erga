// An ordinary pane POST can be refused by sign-in before it reaches Erga. Its text, context, files
// and id stay in the existing send closure. Only a person's click can take it out of "failed".
import type { AgentState, PromptBody } from "../../contracts/http/agent";
import { sameConversation } from "../../contracts/http/agent-log";
import { signInLink } from "../live/sign-in";
import { PANEL_SIGN_OUT } from "../common/agent-panel";
import type { Chat } from "./agent-chat";
import { retryPost } from "./agent-sync";
import { postAnswer } from "./sends";

type Target = NonNullable<PromptBody["retry"]>;
type Phase = "normal" | "signin" | "away" | "checking" | "ready" | "unavailable" | "changed" | "denied" | "out";
type Event = "401" | "leave" | "check" | "verified" | "unavailable" | "denied" | "changed" | "out" | "empty";

export function recoveryStep(at: Phase, event: Event): Phase {
  if (at == "out" || event == "out") return "out";
  if (event == "denied" || event == "changed") return event;
  if (event == "empty") return at == "ready" || at == "signin" ? "normal" : at;
  if (event == "401") return at == "normal" || at == "ready" || at == "signin" ? "signin" : "away";
  if (at == "normal") return at;
  if (event == "leave") return "away";
  if (event == "check") return "checking";
  if (at != "checking") return at;
  return event == "verified" ? "ready" : "unavailable";
}

interface Pane {
  talk: Chat;
  call(path: string, init: RequestInit): Promise<Response>;
  update(a: AgentState): void;
  refresh(): void;
  pause(): void;
  resume(): void;
  forget(): void;
}

const explanation = {
  away: "Sign in with the original account, then return here.",
  checking: "Checking sign-in…",
  denied: "This account cannot access this conversation.",
  unavailable: "Couldn’t check sign-in. Keep this tab open.",
  changed: "The original conversation is unavailable.",
  out: "You are signed out.",
};

export function paneSends(o: Pane) {
  const { talk } = o;
  const pane = document.getElementById("agent")!;
  const person = (pane.dataset.person ?? "").toLowerCase();
  const card = pane.querySelector<HTMLElement>(".agent-card")!;
  const cover = document.createElement("div");
  cover.className = "agent-recovery";
  cover.setAttribute("role", "status");
  cover.hidden = true;
  card.append(cover);
  const headers = { "X-Erga-Check": "pane", "X-Erga-Person": person };
  let phase: Phase = "normal";
  let target: Target | undefined;
  let attempt: AbortController | undefined;
  const locked = () => phase != "normal" && phase != "signin" && phase != "ready";
  const signIn = () => Object.assign(signInLink(true), { onclick: () => go("leave") });
  const checkAgain = () =>
    Object.assign(document.createElement("button"), {
      textContent: "Check again",
      type: "button",
      onclick: () => void check(),
    });
  function paint() {
    cover.hidden = !locked();
    card.classList.toggle("agent-locked", !cover.hidden);
    if (phase != "normal" && phase != "signin" && phase != "ready") {
      cover.replaceChildren(explanation[phase]);
      if (phase != "out" && phase != "checking") cover.append(signIn(), checkAgain());
      return;
    }
    for (const { note, retry } of talk.refused()) {
      if (phase == "signin") note.replaceChildren("Not sent. ", signIn(), " · ", checkAgain());
      if (phase == "ready") {
        const again = Object.assign(document.createElement("button"), {
          textContent: "Try again",
          type: "button",
          disabled: talk.log.busy || talk.awaiting(),
          onclick: () => void check(retry),
        });
        note.replaceChildren("Not sent. ", again);
      }
    }
  }
  function go(event: Event) {
    if (phase == "out") return;
    const next = recoveryStep(phase, event);
    if (next != "checking") {
      attempt?.abort();
      attempt = undefined;
    }
    phase = next;
    if (phase == "normal") target = undefined;
    if (phase == "out") {
      talk.clearPending();
      o.forget();
    }
    if (phase != "normal" && phase != "ready") o.pause();
    paint();
  }
  // One uncached read per return or explicit action. A focus and visibility change share it.
  // A stale answer, redirected login page, or server with no account proof cannot expose the rows.
  async function check(retry?: () => void) {
    if (phase == "normal" || phase == "out" || attempt || document.hidden) return;
    if (retry && (phase != "ready" || talk.log.busy || talk.awaiting())) return;
    const ac = (attempt = new AbortController());
    go("check");
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(8000)]);
    const res = await o.call("/api/agent?fresh", { headers, signal, cache: "no-store", redirect: "manual" }).catch(() => null);
    const a: AgentState | null = res?.ok ? await res.json().catch(() => null) : null;
    if (attempt !== ac) return;
    if (res?.status == 401) return go("401");
    if (res?.status == 403 || (a?.person && a.person !== person)) return go("denied");
    if (!a?.enabled || a.person !== person || !a.log || !Array.isArray(a.log.items) || typeof a.log.busy != "boolean")
      return go("unavailable");
    if (!accept(a)) return;
    go("verified");
    o.update(a);
    o.resume();
    if (retry && !talk.log.busy && !talk.awaiting()) retry();
  }
  // A model event or a reconnect can select a different bridge before the user retries.
  // Don't let it replace this conversation and drop the unsent rows.
  function accept(a: Partial<AgentState>): boolean {
    if (phase == "normal") return true;
    if (phase != "checking" && phase != "ready") return false;
    if (!a.enabled || a.disconnected || !target || !sameConversation(target, a.thread, a.choice, a.log ?? talk.log)) {
      go("changed");
      return false;
    }
    return true;
  }
  const returned = () => void check();
  window.addEventListener("focus", returned);
  window.addEventListener("online", returned);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (phase != "normal") go("leave");
    } else returned();
  });
  window.addEventListener("storage", (e) => {
    if (e.key === PANEL_SIGN_OUT && e.newValue) go("out");
  });
  window.addEventListener("beforeunload", (e) => {
    if (talk.unsent()) e.preventDefault();
  });

  function send(body: { text: string; id: string; files: unknown[] }, original: Target, steer: boolean, recover: boolean) {
    const post = () =>
      o.call("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(steer ? { "X-Erga-Person": person } : headers) },
        body: JSON.stringify({ ...body, ...(steer ? { steer: true } : {}), ...(recover ? { retry: original } : {}) }),
        redirect: "manual",
        signal: AbortSignal.timeout(body.files.length ? 60_000 : steer ? 30_000 : 15_000),
      });
    // A new message can wait through a server restart. A steer might reach another turn if
    // replayed, and an explicit retry is one attempt only, even when the answer is lost.
    const result = retryPost(post, steer || recover ? { deadlineMs: 0 } : {});
    return result.then(async (res) => {
      if (phase == "out") return;
      const reply = res instanceof Response && (steer || !res.ok) ? await res.json().catch(() => null) : null;
      if (!steer && res instanceof Response && (res.status == 401 || res.status == 403)) {
        target = original;
        talk.failed(body.id, "", true);
        go(res.status == 401 ? "401" : "denied");
        if (document.hidden) go("leave");
      } else if (recover && (!(res instanceof Response) || (!res.ok && res.status != 409))) {
        talk.unconfirmed(body.id);
      } else {
        const ev = postAnswer(steer, res, reply);
        if (ev?.t == "unconfirmed") talk.unconfirmed(body.id);
        else if (ev?.t == "fail") {
          talk.failed(body.id, ev.reason, recover);
          if (recover) go("changed");
        }
      }
      o.refresh();
    });
  }

  return {
    send,
    accept,
    locked,
    paused: () => phase != "normal" && phase != "ready",
    render() {
      if (phase == "normal") return;
      if (!talk.recovering()) go("empty");
      else paint();
    },
  };
}
