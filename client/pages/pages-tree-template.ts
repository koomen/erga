// A new page's From a template… in a document's pages tree (client/pages/pages-tree.ts): under the name being typed,
// a quiet button that lists the templates of New's dialog that have one page (list_documents with templates), in the
// tree's own menu. One picked, the line says which, with Blank page to go back; the page is then made by new with
// that template (server/operations/editor.ts).

import type { ToolResult } from "../../contracts/tools/index";
import { type ToolRunner, WHOLE_LIST } from "../common/tools";
import { el, type MenuItem } from "./pages-tree-menu";

/** A new page being named: the template it is from, if one was picked; an error to show under it. */
export interface Naming {
  template?: { id: string; name: string };
  error?: string;
}

type Listed = ToolResult<"list_documents">["documents"][number];

export function templatePicker(o: {
  run: ToolRunner;
  openMenu: (anchor: HTMLElement, items: MenuItem[]) => void;
  /** Whether `e` is still the one being named. */
  naming: (e: Naming) => boolean;
  /** Draws the tree again; cancels the naming (Escape). */
  render: () => void;
  cancel: () => void;
  plain: (e: unknown) => string;
}) {
  // The templates of one page, read as the first new page's line shows, so the menu opens at once (a failed read:
  // again, at the next line or press).
  let templates: Promise<Listed[]> | null = null;
  const load = () =>
    (templates ??= o.run("list_documents", { templates: true, ...WHOLE_LIST }).then(
      // (A template whose pages were never counted is offered too: new refuses it if it has more than one.)
      (a) => a.documents.filter((d) => d.pages == null || d.pages == 1),
      (err) => {
        templates = null;
        throw err;
      }
    ));

  async function pick(anchor: HTMLElement, e: Naming) {
    let list: Listed[];
    try {
      list = await load();
    } catch (err) {
      e.error = `Couldn't read the templates: ${o.plain(err)}`;
      o.render();
      return;
    }
    if (!o.naming(e)) return;
    const item = (d: Listed) => ({
      label: d.title,
      run: () => {
        e.template = { id: d.id, name: d.title };
        o.render();
      },
    });
    const mine = list.filter((d) => !d.standard);
    o.openMenu(anchor, [
      { head: "New page from a template" },
      ...list.filter((d) => d.standard).map(item),
      ...(mine.length ? ["-" as const, ...mine.map(item)] : []),
    ]);
  }

  /** The line under a new page's name. */
  return (depth: number, e: Naming): HTMLElement => {
    // (A failed read shows when the button is pressed, which reads again.)
    load().catch(() => {});
    const p = el("p", { className: "et-msg et-from", style: `--depth: ${depth}` });
    const b = el(
      "button",
      { type: "button", className: "et-link", "aria-haspopup": "menu" },
      e.template ? "Blank page" : "From a template…"
    );
    // The name's field keeps the focus (leaving it would make the page). The tree's keys are not for this button.
    b.addEventListener("mousedown", (ev) => ev.preventDefault());
    b.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key == "Escape") o.cancel();
    });
    b.addEventListener("click", () => {
      if (!e.template) return void pick(b, e);
      e.template = undefined;
      o.render();
    });
    if (e.template) p.append(el("span", {}, `From the template ${e.template.name}. `));
    p.append(b);
    return p;
  };
}
