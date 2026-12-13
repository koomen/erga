// New's dialog on Documents (server/pages/templates.ts, newDocDialog): New opens it over the page. The standard
// templates are in it from the server. The person's own (list_documents with templates) are asked for each time it
// opens, and shown under a line; with none, there is no line. Escape or a click outside closes it; the arrow keys
// move in it.

import { asUser, runTool, WHOLE_LIST } from "../common/tools";

export default function newDoc(): void {
  const dialog = document.querySelector<HTMLDialogElement>("#erga-new-dialog");
  if (!dialog) return;
  const own = dialog.querySelector<HTMLElement>(".erga-new-own")!,
    grid = own.querySelector<HTMLElement>(".erga-new-grid")!,
    error = own.querySelector<HTMLElement>(".hint")!;
  const el = (tag: string, text: string) => Object.assign(document.createElement(tag), { textContent: text });
  /** The person's own templates, as they are now. */
  async function load() {
    const answer = await runTool("list_documents", { templates: true, ...WHOLE_LIST }).catch((e: Error) => e);
    const failed = answer instanceof Error;
    grid.replaceChildren(
      ...(failed ? [] : answer.documents).map((d) => {
        const a = Object.assign(document.createElement("a"), { href: asUser(`/new?from=${encodeURIComponent(d.id)}`) });
        a.dataset.from = d.id;
        a.append(el("b", d.title), ...(d.description ? [el("span", d.description)] : []));
        return a;
      })
    );
    error.textContent = failed ? `Couldn't read your templates: ${answer.message}` : "";
    own.hidden = !failed && !answer.documents.length;
  }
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
