// New's dialog on Documents (server/pages/templates.ts, newDocDialog): New opens it over the page. The built-in
// templates are in it from the server. The templates that are documents (list_documents with templates) are asked for
// as the page loads (so most first opens have them already) and again on each open: the server's standard ones come
// after the built-in ones, each with whose it is; the person's own come under a line, and with none there is no line. Until the first answer, the place of the person's own holds a row of tiles that shimmer, and the dialog hangs
// from its top (client/inline/documents.css): an answer moves only its bottom edge. Escape or a click outside closes
// it; the arrow keys move in it.

import { asUser, runTool, WHOLE_LIST } from "../common/tools";
import { templateLine } from "../../shared/templates";

export default function newDoc(): void {
  const dialog = document.querySelector<HTMLDialogElement>("#erga-new-dialog");
  if (!dialog) return;
  const standard = dialog.querySelector<HTMLElement>(".erga-new-grid")!,
    own = dialog.querySelector<HTMLElement>(".erga-new-own")!,
    grid = own.querySelector<HTMLElement>(".erga-new-grid")!,
    error = own.querySelector<HTMLElement>(".hint")!;
  const me = dialog.dataset.me!;
  const el = (tag: string, text: string) => Object.assign(document.createElement(tag), { textContent: text });
  /** Two tiles the size of a template's, which shimmer: one row (one tile on a phone). */
  const waiting = () => {
    own.hidden = false;
    own.setAttribute("aria-busy", "true");
    grid.replaceChildren(
      ...[0, 1].map(() => {
        const tile = document.createElement("div");
        tile.className = "erga-new-ghost";
        tile.setAttribute("aria-hidden", "true");
        tile.append(el("b", " "), el("span", " "));
        return tile;
      })
    );
  };
  let asked = 0,
    shown = 0;
  /** The templates that are documents, as they are now: the standard ones, and the person's own. An answer shows
   * unless a later ask's answer showed first (a slow server): an earlier one never clears its error or its list. */
  async function load() {
    const ask = ++asked;
    const answer = await runTool("list_documents", { templates: true, ...WHOLE_LIST }).catch((e: Error) => e);
    if (ask < shown) return;
    shown = ask;
    const failed = answer instanceof Error;
    // (The built-in ones are in the dialog already, as links of their own.)
    const docs = failed ? [] : answer.documents.filter((d) => !d.builtIn);
    const link = (d: (typeof docs)[number], line: string) => {
      const a = Object.assign(document.createElement("a"), { href: asUser(`/new?from=${encodeURIComponent(d.id)}`) });
      a.dataset.from = d.id;
      a.append(el("b", d.title), ...(line ? [el("span", line)] : []));
      return a;
    };
    for (const a of standard.querySelectorAll("a[data-from]")) a.remove();
    standard.append(...docs.filter((d) => d.standard).map((d) => link(d, templateLine(d.description, d.owner ?? "", me))));
    const mine = docs.filter((d) => !d.standard);
    grid.replaceChildren(...mine.map((d) => link(d, d.description ?? "")));
    own.removeAttribute("aria-busy");
    error.textContent = failed ? `Couldn't read your templates: ${answer.message}` : "";
    own.hidden = !failed && !mine.length;
  }
  waiting();
  void load();
  document.addEventListener("click", (e) => {
    const t = e.target as Element;
    if (!t.closest?.(".erga-new-btn")) return;
    e.preventDefault();
    void load();
    dialog.showModal();
  });
  // A click on the dialog itself is one outside its card: on the backdrop.
  dialog.addEventListener("click", (e) => {
    if (e.target == dialog) dialog.close();
  });
  dialog.addEventListener("keydown", (e) => {
    const all = [...dialog.querySelectorAll("a")].filter((a) => a.getClientRects().length),
      at = all.indexOf(document.activeElement as HTMLAnchorElement);
    // How many are in a row: two, or one on a phone.
    const row = all.filter((a) => a.getBoundingClientRect().top == all[0].getBoundingClientRect().top).length;
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: row, ArrowUp: -row }[e.key];
    if (step == null || at < 0) return;
    e.preventDefault();
    all[at + step]?.focus();
  });
}
