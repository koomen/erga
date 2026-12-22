// Erga's dialogs: the browser's own modal dialog with a title and a close button. Escape, the close button or a click
// outside it closes it, and the focus goes back where it was. Two kinds:
//
//   pageDialog    on a page of someone signed in, with that page's colours (client/style.css): Settings, Connected
//                 agents, Send feedback, Keyboard shortcuts. A page's details (client/pages/page-head.ts) has its look.
//   shadowDialog  on any page, a published one too, in a shadow root that the page's own style can't reach: Connect an
//                 agent, Sign in.

/** The look that the page's dialogs share, for the one with this id. Its own rules come after these, and win. */
export const dialogCss = (id: string) => `#${id} {
  max-height: calc(100dvh - 48px); padding: 0; border: 1px solid var(--panel-border); border-radius: 14px; overflow: auto;
  background: var(--bg); color: var(--fg); box-shadow: var(--shadow); font: 14px/1.45 var(--font-text);
  &::backdrop { background: rgba(0, 0, 0, 0.25); }
  & [hidden] { display: none !important; }
  & header { position: sticky; top: 0; z-index: 1; margin: 0; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px;
    border-bottom: 1px solid var(--rule); background: var(--bg); }
  & h2 { margin: 0; font-size: 18px; color: var(--fg-strong); }
  & .close { border: 0; background: none; color: var(--chrome); font-size: 16px; cursor: pointer; padding: 4px 8px; border-radius: 6px; }
  & .close:hover { color: var(--chrome-hover); background: var(--code-bg); }
  & .sub { margin: 0 0 10px; color: var(--soft); }
  & .hint { margin: 0; color: var(--soft); font-size: 13px; }
  & .hint.error { color: #c0392b; }
  & .pill { font: inherit; padding: 5px 14px; border: 1px solid var(--panel-border); border-radius: 999px; background: var(--code-bg); color: var(--fg); cursor: pointer; }
  & .pill:hover { border-color: var(--chrome); }
}
`;

/** A dialog in the page, closed: `body` under its title, and `css`, its own rules. */
export function pageDialog(id: string, title: string, body: string, css: string): HTMLDialogElement {
  document.head.insertAdjacentHTML("beforeend", `<style>${dialogCss(id)}${css}</style>`);
  const d = document.createElement("dialog");
  d.id = id;
  d.setAttribute("aria-labelledby", `${id}-title`);
  d.innerHTML = `<header><h2 id="${id}-title">${title}</h2><button type="button" class="close" aria-label="Close">✕</button></header>\n${body}`;
  document.body.append(d);
  closable(d, d.querySelector(".close")!);
  return d;
}

/** The close button closes the dialog, and so does a click on the backdrop (the dialog itself, outside its content). */
export function closable(d: HTMLDialogElement, close: Element): void {
  close.addEventListener("click", () => d.close());
  d.addEventListener("click", (e) => {
    if (e.target == d) d.close();
  });
}

/** Says how something went, in the `.hint` line of `within`. */
export function say(within: Element, text: string, error = false): void {
  const hint = within.querySelector(".hint")!;
  hint.textContent = text;
  hint.classList.toggle("error", error);
}

const CLOSE = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

const SHADOW_CSS = `
dialog { box-sizing: border-box; padding: 0; border: 1px solid var(--ring); border-radius: 12px;
  background: var(--bg); color: var(--fg); box-shadow: 0 18px 50px rgba(0, 0, 0, .18), 0 1px 2px rgba(0, 0, 0, .06);
  font: 400 14px/1.4 "Erga Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
dialog::backdrop { background: rgba(0, 0, 0, .18); }
.body { position: relative; padding: 20px; outline: none; }
h2 { margin: 0; font-size: 15px; font-weight: 600; color: var(--fg-strong); }
.close { position: absolute; top: 12px; right: 12px; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px;
  background: transparent; color: var(--soft); cursor: pointer; }
.close:hover { color: var(--fg-strong); background: color-mix(in srgb, var(--fg-strong) 8%, transparent); }
.close:focus-visible { outline: 2px solid var(--caret); outline-offset: 2px; }
`;

/** A dialog in a shadow root of a new element `tag`, closed. `css` says its colours too: --bg, --fg, --fg-strong, --soft, --ring and --caret. */
export function shadowDialog(tag: string, title: string, body: string, css: string) {
  const host = document.createElement(tag);
  // The page's own style can't hide it.
  host.style.setProperty("display", "contents", "important");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML =
    `<style>${SHADOW_CSS}${css}</style><dialog aria-labelledby="title"><div class="body" tabindex="-1" autofocus>` +
    `<button class="close" type="button" aria-label="Close">${CLOSE}</button><h2 id="title">${title}</h2>${body}</div></dialog>`;
  const dialog = root.querySelector("dialog")!;
  closable(dialog, root.querySelector(".close")!);
  // Its keys are its own: not the page's.
  dialog.addEventListener("keydown", (e) => e.stopPropagation());
  (document.body ?? document.documentElement).append(host);
  return { host, root, dialog };
}
