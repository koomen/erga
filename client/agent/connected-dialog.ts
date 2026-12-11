// Connected agents: a dialog on every page of someone signed in (the agent's bundle loads it when it's first asked for,
// client/agent/panel-parts.ts). The account menu's Connected agents opens it, and so does any link to "#agents".
// It lists the person's own agents (GET /api/agent/connected: their agent object holds only theirs): each one's name,
// the machine it connected from, when it connected (or, dropped, when it was last seen), and the documents it is on, as
// links that go there. Disconnect asks first, in its row; then POST /api/agent/disconnect cuts it: its bridge ends the
// session and forgets it, and the server refuses it when it comes back by itself (agents/person/bridge.ts, dismiss).
// It stays off every document until the person connects it again from their terminal. The list follows the server's
// pushes while it's open (the panel's "erga:agent-state").

import type { ConnectedAgents } from "../../contracts/http/agent";
import { esc } from "../../shared/html";
import { asUser } from "../common/tools";

type Agent = ConnectedAgents["agents"][number];

let dialog: HTMLDialogElement | null = null;
/** The rows disconnected from here while the dialog is open: they stay, said so, until it closes. */
const gone = new Map<string, Agent>();
/** The row whose Disconnect asks now. */
let asking: string | null = null;
let agents: readonly Agent[] = [];
let loaded = false;

/** Opens the dialog (made the first time), and reads the list. */
export function openConnected(): void {
  dialog ??= make();
  gone.clear();
  asking = null;
  loaded = false;
  render();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector<HTMLElement>(".close")!.focus();
  void load();
}

async function load() {
  const r = await fetch(asUser("/api/agent/connected"), { credentials: "same-origin" }).catch(() => null);
  const body = r?.ok ? ((await r.json().catch(() => null)) as ConnectedAgents | null) : null;
  if (!body) return said("Couldn't read your agents. Try again in a moment.", true);
  agents = body.agents;
  loaded = true;
  said("");
  render();
}

function said(text: string, error = false) {
  const hint = dialog!.querySelector<HTMLElement>(".hint")!;
  hint.textContent = text;
  hint.classList.toggle("error", error);
}

/** "just now", "5 min ago", "3 h ago", else the day. */
export function ago(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function rowHtml(a: Agent): string {
  const off = gone.has(a.choice);
  const when = off ? "Disconnected" : `${a.online ? "Connected" : "Last seen"} ${ago(a.at)}`;
  const meta = [a.machine, when]
    .filter(Boolean)
    .map((t) => esc(t!))
    .join(" · ");
  const docs = a.docs.map((d) =>
    d.href ? `<a href="${esc(d.href)}">${esc(d.title || "Untitled")}</a>` : `<span class="ca-lost">A document you can't open</span>`
  );
  if (a.everyDoc) docs.unshift(`<span>All your documents</span>`);
  const act = off
    ? `<p class="ca-note">It stays off until you connect it again from your terminal.</p>`
    : asking == a.choice
      ? `<p class="ca-note">It stops, and stays off until you connect it again from your terminal.</p>
<div class="ca-acts"><button type="button" class="pill cancel">Cancel</button><button type="button" class="pill sure">Disconnect</button></div>`
      : `<div class="ca-acts"><button type="button" class="pill dc" aria-label="${esc(`Disconnect ${a.label}`)}">Disconnect</button></div>`;
  return `<li class="ca-row${a.online && !off ? "" : " dropped"}${off ? " gone" : ""}" data-choice="${esc(a.choice)}">
<div class="ca-top"><span class="ca-dot" aria-hidden="true"></span><b class="ca-name">${esc(a.label)}</b></div>
<p class="ca-meta">${meta}</p>
${docs.length ? `<p class="ca-docs">${docs.join("")}</p>` : ""}
${act}</li>`;
}

function render() {
  const list = dialog!.querySelector<HTMLElement>(".ca-list")!,
    empty = dialog!.querySelector<HTMLElement>(".ca-empty")!;
  const shown = [...agents.filter((a) => !gone.has(a.choice)), ...gone.values()];
  empty.hidden = !loaded || shown.length > 0;
  list.innerHTML = shown.map(rowHtml).join("");
  list.querySelector<HTMLElement>(".sure")?.focus();
}

async function disconnect(choice: string) {
  const a = agents.find((x) => x.choice == choice);
  if (!a) return;
  dialog!.querySelector<HTMLButtonElement>(".sure")!.disabled = true;
  said("Disconnecting…");
  const r = await fetch(asUser("/api/agent/disconnect"), {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: choice }),
  }).catch(() => null);
  asking = null;
  if (!r?.ok) {
    said(`Couldn't disconnect ${a.label}.`, true);
    return load();
  }
  said("");
  gone.set(choice, a);
  render();
  return load();
}

function make(): HTMLDialogElement {
  document.head.insertAdjacentHTML("beforeend", `<style>${STYLE}</style>`);
  const d = document.createElement("dialog");
  d.id = "erga-agents";
  d.setAttribute("aria-labelledby", "erga-agents-title");
  d.innerHTML = `<header><h2 id="erga-agents-title">Connected agents</h2><button type="button" class="close" aria-label="Close">✕</button></header>
<div class="ca-body"><ul class="ca-list" aria-label="Your connected agents"></ul>
<div class="ca-empty" hidden><p><b>No agents connected</b></p><p class="sub">To connect one, open a document, then the agent panel's menu: Connect your agent…</p></div>
<p class="hint" role="status"></p></div>`;
  document.body.append(d);
  d.querySelector(".close")!.addEventListener("click", () => d.close());
  // A click on the backdrop (the dialog itself, outside its content) closes it.
  d.addEventListener("click", (e) => {
    if (e.target == d) return d.close();
    const t = e.target as Element,
      row = t.closest<HTMLElement>("li.ca-row"),
      choice = row?.dataset.choice;
    // A document's link goes there; the dialog closes behind it (the same page: it only closes).
    if (t.closest(".ca-docs a")) return d.close();
    if (!choice) return;
    if (t.closest(".dc")) asking = choice;
    else if (t.closest(".cancel")) asking = null;
    else if (t.closest(".sure")) return void disconnect(choice);
    else return;
    render();
    if (!asking) d.querySelector<HTMLElement>(`li[data-choice="${CSS.escape(choice)}"] .dc`)?.focus();
  });
  // A bridge that connects or drops while it's open: the list as the server has it now.
  window.addEventListener("erga:agent-state", () => d.open && void load());
  return d;
}

const STYLE = `
#erga-agents { width: min(560px, calc(100vw - 24px)); max-height: calc(100dvh - 48px); padding: 0; border: 1px solid var(--panel-border);
  border-radius: 14px; background: var(--bg); color: var(--fg); box-shadow: var(--shadow); font: 14px/1.45 var(--font-text); }
#erga-agents[open] { display: flex; flex-direction: column; }
#erga-agents [hidden] { display: none !important; }
#erga-agents::backdrop { background: rgba(0, 0, 0, 0.25); }
#erga-agents header { position: static; margin: 0; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px;
  border-bottom: 1px solid var(--rule); }
#erga-agents h2 { margin: 0; font-size: 18px; color: var(--fg-strong); }
#erga-agents .close { border: 0; background: none; color: var(--chrome); font-size: 16px; cursor: pointer; padding: 4px 8px; border-radius: 6px; }
#erga-agents .close:hover { color: var(--chrome-hover); background: var(--code-bg); }
#erga-agents .ca-body { overflow-y: auto; padding: 6px 20px 14px; }
#erga-agents .ca-list { list-style: none; margin: 0; padding: 0; }
#erga-agents .ca-row { display: grid; grid-template-columns: 1fr auto; column-gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--rule); }
#erga-agents .ca-row:last-child { border-bottom: 0; }
#erga-agents .ca-row > :not(.ca-acts) { grid-column: 1; }
#erga-agents .ca-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
#erga-agents .ca-name { color: var(--fg-strong); font-weight: 600; overflow-wrap: anywhere; }
#erga-agents .ca-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #12a594; }
#erga-agents .dropped .ca-dot { background: #d97706; }
#erga-agents .gone .ca-dot { background: var(--chrome); }
#erga-agents .gone :is(.ca-name, .ca-docs) { opacity: 0.6; }
#erga-agents .ca-meta, #erga-agents .ca-note { margin: 2px 0 0 15px; color: var(--soft); font-size: 13px; }
#erga-agents .ca-docs { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 6px 0 0 15px; }
#erga-agents .ca-docs a { color: var(--link); text-decoration: none; overflow-wrap: anywhere; }
#erga-agents .ca-docs a:hover { text-decoration: underline; }
#erga-agents .ca-docs span { color: var(--soft); }
#erga-agents .ca-acts { grid-column: 2; grid-row: 1 / span 3; align-self: center; display: flex; gap: 8px; }
#erga-agents .ca-row:has(.ca-note) .ca-acts { grid-row: 1 / span 4; }
#erga-agents .pill { font: inherit; padding: 5px 14px; border: 1px solid var(--panel-border); border-radius: 999px; background: var(--code-bg);
  color: var(--fg); cursor: pointer; white-space: nowrap; }
#erga-agents .pill:hover { border-color: var(--chrome); }
#erga-agents .pill.sure { color: #fff; background: #d0453a; border-color: #d0453a; }
#erga-agents .pill:disabled { opacity: 0.6; cursor: default; }
#erga-agents .ca-empty { padding: 18px 0 8px; text-align: center; }
#erga-agents .ca-empty p { margin: 0; }
#erga-agents .ca-empty b { color: var(--fg-strong); font-size: 15px; }
#erga-agents .sub { margin-top: 4px; color: var(--soft); }
#erga-agents .hint { margin: 8px 0 0; color: var(--soft); font-size: 13px; }
#erga-agents .hint:empty { display: none; }
#erga-agents .hint.error { color: #c0392b; }
@media (max-width: 520px) {
  #erga-agents .ca-row { grid-template-columns: 1fr; }
  #erga-agents .ca-row .ca-acts, #erga-agents .ca-row:has(.ca-note) .ca-acts { grid-column: 1; grid-row: auto; margin: 10px 0 0 15px; }
}
@media (pointer: coarse) { #erga-agents .pill { padding: 9px 16px; } #erga-agents .ca-docs a { padding: 4px 0; } }
`;
