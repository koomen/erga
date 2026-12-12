// Connect an agent: one dialog, the same from each place that offers it. The quick actions' button opens it (the bars of
// every page: bars.ts; the admin pages: client/admin/admin.ts), and so does the agent's panel, from the last row of
// its menu and from its line when it has no key (client/agent/person-agent.ts asks with the window's event
// CONNECT_AGENT: agent-prompt.ts). Three ways, each a row that opens in place to one prompt to paste into the agent:
// - Use the Erga Bridge: the installer's line and `erga-bridge connect`, for this document. Only this way puts the agent
//   in the panel: the dialog waits for it, and closes when it connects (AGENT_CONNECTED, from the panel).
// - Connect via MCP: the one-line prompt (agent-prompt.ts). The agent's app signs in on Erga, so no token is in it.
// - Connect via token: a prompt with a new token (POST /tokens/new, as Settings makes one: in the answer's header) that
//   lasts as long as the person picks. On a document's page it is for that document only; on another page, for their
//   documents; on the admin pages, admin access. It is made when Copy is pressed, and never shown. Only for someone
//   signed in, on the app's own origin (`tokens`). Settings lists the token, with Revoke.
//
// The dialog is Erga's (client/inline/app.css: dialog), in a shadow root of its own: a published page's style can't
// reach it. Its state is one value (connectStep); the prompts are pure too.

import { AGENT_CONNECTED, agentPrompt, CONNECT_AGENT } from "./agent-prompt";
import { showCopied } from "./copied";

export type Way = "bridge" | "mcp" | "token";
export type Scope = "document" | "documents" | "admin";

/** The dialog: the way that shows its prompt, how long a token lasts, and whether it waits for the bridge's agent. */
export interface ConnectState {
  readonly open: Way | null;
  readonly hours: number;
  readonly waiting: boolean;
}
export type ConnectEvent =
  | { readonly t: "way"; readonly way: Way }
  | { readonly t: "hours"; readonly hours: number }
  | { readonly t: "copied"; readonly way: Way }
  | { readonly t: "closed" };

export const CONNECT_CLOSED: ConnectState = { open: null, hours: 12, waiting: false };

/** One row is open at a time, and a second press closes it. A copy of the bridge's prompt starts the wait for its agent. */
export function connectStep(s: ConnectState, ev: ConnectEvent): ConnectState {
  switch (ev.t) {
    case "way":
      return { ...s, open: s.open == ev.way ? null : ev.way, waiting: false };
    case "hours":
      return { ...s, hours: ev.hours };
    case "copied":
      return { ...s, waiting: ev.way == "bridge" };
    case "closed":
      return { ...CONNECT_CLOSED, hours: s.hours };
  }
}

export const HOURS: readonly (readonly [number, string])[] = [
  [1, "1 hour"],
  [12, "12 hours"],
  [24, "1 day"],
  [168, "7 days"],
];
const lasts = (hours: number) => HOURS.find(([h]) => h == hours)?.[1] ?? `${hours} hours`;

/** A document's own address, of the address of one of its pages: /<owner>/<slug> (or /d/<id>). */
const documentOf = (address: string) => address.split("/").slice(0, 3).join("/");

/** The bridge's prompt: its installer (`installUrl`, or `${origin}/bridge/install.sh`), then the agent connected to the document at `address` (null: to Erga). */
export const bridgePrompt = (origin: string, address: string | null, installUrl?: string) =>
  `Connect to ${address ? "this Erga document" : "Erga"} with the Erga Bridge:\ncurl -fsSL ${installUrl || `${origin}/bridge/install.sh`} | sh\nerga-bridge connect ${
    address ? `${origin}${documentOf(address)}` : `--server ${origin}`
  }`;

/** The prompt that carries `token`: what it is for, the header that sends it, and where the tools are. */
export function tokenPrompt(o: { origin: string; address: string; token: string; scope: Scope; hours: number }): string {
  const what =
    o.scope == "document"
      ? `to work on ${o.origin}${documentOf(o.address)}`
      : o.scope == "admin"
        ? `at ${o.origin}, with my admin access`
        : `to work on my documents at ${o.origin}`;
  return `Use Erga's API ${what}.\nHeader: Authorization: Bearer ${o.token} (valid ${lasts(o.hours)})\nGET ${o.origin}/api/tools lists tools; POST ${o.origin}/api/tools/<name> runs one.`;
}

export interface ConnectDialogOptions {
  /** The quick actions' button that opens it. */
  button: HTMLElement;
  /** Where the button is: the page, or a published site's shadow root (its host says whether the page is dark). */
  root: Document | ShadowRoot;
  /** The page's address (its path), read at each copy: the editor's frame can show another page. */
  address(): string;
  /** The token's way: someone signed in, on the app's own origin. */
  tokens: boolean;
  /** False behind Cloudflare Access, where pasted Erga tokens are hidden. */
  pastedTokens?: boolean;
  /** Installer URL for erga-bridge (GitHub Releases when set, else `${origin}/bridge/install.sh`). */
  bridgeInstall?: string;
  /** The admin pages: the token is for admin access. */
  admin?: boolean;
}

const CLOSE = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const CHEVRON = `<svg class="chevron" viewBox="0 0 14 14" aria-hidden="true"><path d="M5 3l4 4-4 4"/></svg>`;

const CSS = `
:host { --bg: #fff; --fg: #3a3a40; --fg-strong: #1c1c1f; --soft: #6b6b73; --ring: #e6e6ea; --rule: #e6e6ea; --chrome: #a1a1a9; --caret: #3b7cf0; }
:host(.dark) { --bg: #1f1f23; --fg: #c9c9d1; --fg-strong: #ececf1; --soft: #8f8f99; --ring: #2f2f35; --rule: #34343b; --caret: #6aa1ff; }
* { box-sizing: border-box; }
dialog { width: min(420px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto; padding: 0; border: 1px solid var(--ring); border-radius: 12px;
  background: var(--bg); color: var(--fg); box-shadow: 0 18px 50px rgba(0, 0, 0, .18), 0 1px 2px rgba(0, 0, 0, .06); text-align: left;
  font: 400 14px/1.4 "Erga Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
dialog::backdrop { background: rgba(0, 0, 0, .18); }
:host(.dark) dialog::backdrop { background: rgba(0, 0, 0, .4); }
.body { position: relative; padding: 20px; outline: none; }
h2 { margin: 0 0 2px; font-size: 15px; font-weight: 600; color: var(--fg-strong); }
p { margin: 0; }
.sub { margin-bottom: 12px; color: var(--soft); font-size: 12.5px; }
button, select { font: inherit; margin: 0; }
.close { position: absolute; top: 12px; right: 12px; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px;
  background: transparent; color: var(--soft); cursor: pointer; }
.close:hover { color: var(--fg-strong); background: color-mix(in srgb, var(--fg-strong) 8%, transparent); }
:is(.close, .head, .copy, select):focus-visible { outline: 2px solid var(--caret); outline-offset: 2px; }
.ways { display: grid; gap: 8px; }
.way { border: 1px solid var(--rule); border-radius: 10px; transition: border-color 150ms ease; }
.way.open { border-color: color-mix(in srgb, var(--fg) 36%, transparent); }
.head { display: grid; grid-template-columns: 1fr auto; align-items: center; column-gap: 10px; width: 100%; padding: 10px 10px 10px 12px; border: 0; border-radius: 9px;
  background: none; color: inherit; text-align: left; cursor: pointer; }
.head:hover { background: color-mix(in srgb, var(--chrome) 12%, transparent); }
.head[aria-disabled="true"] { cursor: default; }
.head[aria-disabled="true"]:hover { background: none; }
.head[aria-disabled="true"] b { color: var(--soft); }
.head b { display: block; font-weight: 600; color: var(--fg-strong); }
.head b i { font-style: normal; font-weight: 400; color: var(--soft); }
.head span span { display: block; margin-top: 2px; color: var(--soft); font-size: 12.5px; }
.chevron { width: 14px; height: 14px; fill: none; stroke: var(--chrome); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; transition: transform 150ms ease; }
.way.open .chevron { transform: rotate(90deg); }
.head[aria-disabled="true"] .chevron { visibility: hidden; }
.detail { display: grid; gap: 8px; padding: 2px 12px 12px; }
.detail[hidden] { display: none; }
/* The prompt's box: what it is for at its upper left, the prompt, and Copy at its lower right. */
.prompt { display: grid; gap: 6px; padding: 9px 10px 10px 12px; border: 1px solid var(--rule); border-radius: 10px; background: color-mix(in srgb, var(--chrome) 9%, transparent); }
.label { color: var(--soft); font-size: 11.5px; line-height: 1.3; letter-spacing: .01em; }
pre { margin: 0; color: var(--fg-strong); font: 12px/1.5 ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.foot { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; min-height: 28px; margin-top: 2px; }
.copy { margin-left: auto; height: 28px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--fg-strong); background: var(--fg-strong); color: var(--bg); font-weight: 550; font-size: 12.5px; cursor: pointer; }
.copy[aria-disabled="true"] { opacity: .6; cursor: progress; }
.copy.copied { border-color: #16a34a; background: #16a34a; color: #fff; }
.foot label { display: inline-flex; align-items: center; gap: 6px; color: var(--soft); font-size: 12.5px; }
select { height: 28px; padding: 0 4px; border: 1px solid var(--rule); border-radius: 7px; background: var(--bg); color: var(--fg); font-size: 12.5px; }
.wait { display: inline-flex; align-items: center; gap: 7px; color: var(--soft); font-size: 12.5px; }
.wait[hidden] { display: none; }
.wait i { width: 6px; height: 6px; border-radius: 50%; background: #12a594; animation: wait 1.2s ease-in-out infinite; }
@keyframes wait { 50% { opacity: .3; } }
.status { color: var(--soft); font-size: 12.5px; }
.status:empty { display: none; }
.status.error { color: #d1453b; }
@media (prefers-reduced-motion: reduce) { .wait i { animation: none; } .chevron, .way { transition: none; } }
@media (pointer: coarse) { .head { padding-top: 12px; padding-bottom: 12px; } select { height: 32px; font-size: 16px; } .copy { height: 32px; } }`;

/** Copies `text` once it's ready, inside the click that asked (Safari refuses a copy after an await). Whether it worked. */
async function copyLater(text: Promise<string>): Promise<boolean> {
  if (typeof ClipboardItem != "undefined" && navigator.clipboard?.write) {
    const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
    if (
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(
        () => true,
        () => false
      )
    )
      return true;
  }
  const t = await text.catch(() => null);
  return (
    t != null &&
    (await navigator.clipboard.writeText(t).then(
      () => true,
      () => false
    ))
  );
}

export function mountConnectDialog(o: ConnectDialogOptions) {
  const origin = location.origin;
  /** The document the page shows (its id: server/pages/viewer.ts), if any. */
  const doc = () => document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')?.content ?? null;
  const scope = (): Scope => (o.admin ? "admin" : doc() ? "document" : "documents");
  const tokenText = {
    document: "Give your agent a temporary edit token for Erga's API.",
    documents: "Give your agent a temporary token for your documents.",
    admin:
      "With this temporary admin token, your agent can change server settings and user access without asking you to approve each change.",
  };
  const way = (id: Way, title: string, text: string, foot = "") =>
    `<section class="way" data-way="${id}"><button type="button" class="head" aria-expanded="false" aria-controls="way-${id}"><span><b>${title}</b><span>${text}</span></span>${CHEVRON}</button>` +
    `<div class="detail" id="way-${id}" hidden><div class="prompt"><span class="label">Paste this into your agent</span><pre></pre><div class="foot">${foot}<button type="button" class="copy">Copy</button></div></div>` +
    `<p class="status" role="status" aria-live="polite"></p></div></section>`;

  const showTokenWay = o.pastedTokens !== false;
  const ways: readonly Way[] = showTokenWay ? ["bridge", "mcp", "token"] : ["bridge", "mcp"];
  const host = document.createElement("erga-connect");
  // The page's own style can't hide it.
  host.style.setProperty("display", "contents", "important");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML =
    `<style>${CSS}</style><dialog aria-labelledby="title"><div class="body" tabindex="-1" autofocus>` +
    `<button class="close" type="button" aria-label="Close">${CLOSE}</button>` +
    `<h2 id="title">Connect an agent</h2><p class="sub">Copy a prompt and paste it into your agent.</p><div class="ways">` +
    way(
      "bridge",
      "Use the Erga Bridge <i>(Recommended)</i>",
      "Work with your agent directly in Erga's agent pane.",
      `<span class="wait" role="status" hidden><i></i>Waiting for your agent…</span>`
    ) +
    way("mcp", "Connect via MCP", "Add Erga's stateless MCP server to any agent.") +
    (showTokenWay
      ? way(
          "token",
          "Connect via token",
          o.tokens ? tokenText[scope()] : "Sign in to make a token.",
          `<label>Expires <select name="hours" aria-label="How long the token lasts">${HOURS.map(([h, l]) => `<option value="${h}">${l}</option>`).join("")}</select></label>`
        )
      : "") +
    `</div></div></dialog>`;
  const dialog = root.querySelector("dialog")!;
  const part = <T extends HTMLElement = HTMLElement>(id: Way, sel: string) => root.querySelector<T>(`[data-way="${id}"] ${sel}`)!;
  if (showTokenWay && !o.tokens) part("token", ".head").setAttribute("aria-disabled", "true");
  (document.body ?? document.documentElement).append(host);

  let state = CONNECT_CLOSED;
  /** The prompt of `id` as it shows: the token's has the place of its token, which Copy makes. */
  const shown = (id: Way) =>
    id == "bridge"
      ? bridgePrompt(origin, doc() ? o.address() : null, o.bridgeInstall)
      : id == "mcp"
        ? agentPrompt(o.address(), origin)
        : tokenPrompt({ origin, address: o.address(), token: "<a new token>", scope: scope(), hours: state.hours });
  function render() {
    for (const id of ways) {
      const open = state.open == id;
      part(id, ".head").setAttribute("aria-expanded", String(open));
      part(id, ".detail").hidden = !open;
      part(id, ".head").parentElement!.classList.toggle("open", open);
      if (open) part(id, "pre").textContent = shown(id);
    }
    if (showTokenWay) part<HTMLSelectElement>("token", "select").value = String(state.hours);
    // (The panel says when the agent connects: no panel, no wait.)
    part("bridge", ".wait").hidden = !state.waiting || !document.getElementById("agent");
  }
  const apply = (ev: ConnectEvent) => {
    state = connectStep(state, ev);
    render();
  };
  const say = (id: Way, text: string, error = false) => {
    const status = part(id, ".status");
    status.textContent = text;
    status.classList.toggle("error", error);
  };
  /** No clipboard: the prompt is selected, to copy by hand. */
  function byHand(id: Way, prompt: string) {
    const pre = part(id, "pre");
    pre.textContent = prompt;
    getSelection()?.selectAllChildren(pre);
    say(id, "Couldn't reach the clipboard: the prompt is selected, press ⌘C.", true);
  }
  /** A new token of the person's, for what this page's dialog gives, in its prompt. */
  const withToken = (hours: number) =>
    fetch("/tokens/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "Connect an agent",
        scope: scope(),
        ...(scope() == "document" ? { doc: doc() } : {}),
        expires: new Date(Date.now() + hours * 3600_000).toISOString(),
      }),
    })
      .catch(() => null)
      .then(async (r) => {
        const body = (r ? await r.json().catch(() => ({})) : {}) as { ok?: boolean; error?: string };
        const token = r?.headers.get("x-erga-token");
        if (!r?.ok || !body.ok || !token) throw new Error(body.error ?? "Couldn't reach the server: try again.");
        return tokenPrompt({ origin, address: o.address(), token, scope: scope(), hours });
      });
  async function copy(id: Way) {
    const button = part(id, ".copy");
    if (button.getAttribute("aria-disabled") == "true") return;
    say(id, id == "token" ? "Making a token…" : "");
    button.setAttribute("aria-disabled", "true");
    const made = id == "token" ? withToken(state.hours) : Promise.resolve(shown(id));
    const copied = copyLater(made);
    const prompt = await made.catch((e: Error) => e);
    button.removeAttribute("aria-disabled");
    if (prompt instanceof Error) return say(id, `Couldn't make a token: ${prompt.message}`, true);
    if (!(await copied)) return byHand(id, prompt);
    say(id, id == "token" ? "Settings lists the token, with Revoke." : "");
    showCopied(button);
    apply({ t: "copied", way: id });
  }

  function open() {
    if (dialog.open) return;
    host.classList.toggle("dark", (o.root instanceof Document ? document.documentElement : o.root.host).classList.contains("page-dark"));
    render();
    dialog.showModal();
  }
  root.querySelector(".close")!.addEventListener("click", () => dialog.close());
  // A click on the backdrop (the dialog itself, outside its content) closes it.
  dialog.addEventListener("click", (e) => {
    if (e.target == dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    for (const id of ways) say(id, "");
    apply({ t: "closed" });
  });
  // Its keys are its own: not the page's.
  dialog.addEventListener("keydown", (e) => e.stopPropagation());
  for (const id of ways) {
    part(id, ".head").addEventListener("click", () => {
      if (id == "token" && !o.tokens) return;
      apply({ t: "way", way: id });
    });
    part(id, ".copy").addEventListener("click", () => void copy(id));
  }
  if (showTokenWay)
    part<HTMLSelectElement>("token", "select").addEventListener("change", (e) =>
      apply({ t: "hours", hours: Number((e.target as HTMLSelectElement).value) })
    );

  o.button.setAttribute("aria-haspopup", "dialog");
  o.button.addEventListener("click", open);
  // The agent's panel asks for it, and says when a new agent connected: the dialog closes, and the panel shows the agent.
  addEventListener(CONNECT_AGENT, open);
  addEventListener(AGENT_CONNECTED, () => dialog.open && dialog.close());
  return { open, close: () => dialog.close() };
}
