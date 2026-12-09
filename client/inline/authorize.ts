// The OAuth approve pages (/oauth/authorize, /oauth/device/done): a countdown state machine that switches
// the approve card in place when the sign-in expires, plus one-click Copy for the retry command or code.

type CountdownState = { at: "waiting"; leftSec: number } | { at: "expired" };
type CountdownEvent = { on: "tick"; now: number; deadline: number };

function step(state: CountdownState, ev: CountdownEvent): { state: CountdownState; expired: boolean } {
  if (state.at == "expired") return { state, expired: false };
  const leftSec = Math.max(0, Math.ceil((ev.deadline - ev.now) / 1000));
  if (leftSec <= 0) return { state: { at: "expired" }, expired: true };
  return { state: { at: "waiting", leftSec }, expired: false };
}

function formatLeft(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function wireCopy(root: ParentNode): void {
  for (const btn of root.querySelectorAll<HTMLButtonElement>("button.copy-cmd")) {
    if (btn.dataset.wired) continue;
    btn.dataset.wired = "1";
    let timer = 0;
    btn.addEventListener("click", () => {
      const cmd = btn.dataset.cmd ?? "";
      if (cmd) void navigator.clipboard?.writeText(cmd).catch(() => {});
      const span = btn.querySelector("span");
      if (span) span.textContent = "Copied";
      else btn.textContent = "Copied";
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!btn.isConnected) return;
        if (span) span.textContent = "Copy";
        else btn.textContent = "Copy";
      }, 1400);
    });
  }
}

export default function authorizePage(opts: { remainingMs?: number | null }): void {
  wireCopy(document);
  if (opts.remainingMs == null) return;
  const leftEl = document.getElementById("handoff-left");
  const cardEl = document.querySelector<HTMLElement>("section.card.approve");
  const tpl = document.getElementById("handoff-expired") as HTMLTemplateElement | null;
  if (!leftEl || !cardEl || !tpl) return;

  const deadline = Date.now() + Math.max(0, opts.remainingMs);
  let state: CountdownState = { at: "waiting", leftSec: Math.max(0, Math.ceil(opts.remainingMs / 1000)) };
  let timer = 0;

  const tick = () => {
    const next = step(state, { on: "tick", now: Date.now(), deadline });
    state = next.state;
    if (state.at == "waiting") {
      leftEl.textContent = formatLeft(state.leftSec);
      leftEl.classList.toggle("low", state.leftSec <= 30);
      return;
    }
    if (next.expired) {
      clearInterval(timer);
      removeEventListener("pageshow", tick);
      document.removeEventListener("visibilitychange", tick);
      const replacement = tpl.content.firstElementChild?.cloneNode(true) as HTMLElement | null;
      if (replacement) {
        cardEl.replaceWith(replacement);
        wireCopy(replacement);
      }
    }
  };

  tick();
  if (state.at == "waiting") {
    timer = window.setInterval(tick, 500);
    addEventListener("pageshow", tick);
    document.addEventListener("visibilitychange", tick);
  }
}
