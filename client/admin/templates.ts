// The Documents page's Standard templates row (/admin/documents, server/admin/documents.ts, templatesRow). Remove
// takes a template off the list; Add template opens the dialog of what is not on it. A built-in template is on or off
// by the setting templates_off (set_setting); a document by template_document's standard. Before a document is added
// the dialog says what that gives everyone, and "Add for everyone" adds it. After a change the page shows again, as
// the server has it; a refusal is said beside the button that was pressed.

import { reload, runTool, say } from "../common/admin-post";

export default function adminTemplates(): void {
  const row = document.querySelector<HTMLElement>("li.templates");
  if (!row) return;
  const off: string[] = JSON.parse(row.dataset.off!);
  const dialog = row.querySelector<HTMLDialogElement>("dialog")!;
  const part = (name: string) => dialog.querySelector<HTMLElement>(`.${name}`)!;
  const add = dialog.querySelector<HTMLButtonElement>("button.primary")!;
  /** The document that "Add for everyone" adds: the one chosen in the dialog. */
  let chosen = "";
  /** The dialog's list of what can be added, or (`title`) the question before that document is added. */
  function shows(title?: string) {
    part("choices").hidden = part("which").hidden = title != null;
    part("ask").hidden = add.hidden = title == null;
    part("ask").textContent = `Everyone on this server will be able to copy “${title}”, now and after later edits.`;
    say(part("hint"), "");
  }
  /** One change, by a press on `button`; then the page again. */
  async function change(button: HTMLButtonElement, name: "set_setting" | "template_document", args: Record<string, unknown>) {
    const hint = (button.closest("dialog") ?? row!).querySelector(".hint")!;
    button.disabled = true;
    try {
      await runTool(name, args);
      await reload();
    } catch (e) {
      button.disabled = false;
      say(hint, `Couldn't change the list: ${(e as Error).message}`, true);
    }
  }
  const builtIn = (button: HTMLButtonElement, id: string, on: boolean) =>
    change(button, "set_setting", { key: "templates_off", value: on ? off.filter((o) => o != id) : [...off, id] });
  row.addEventListener("click", (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>("button");
    if (!button) return;
    const at = button.closest<HTMLElement>("tr") ?? button;
    const { template, doc } = at.dataset;
    if (button.matches(".add")) {
      shows();
      dialog.showModal();
    } else if (button.matches(".cancel")) dialog.close();
    else if (button.matches(".remove"))
      void (template ? builtIn(button, template, false) : change(button, "template_document", { document: doc, standard: false }));
    else if (button == add) void change(add, "template_document", { document: chosen, standard: true });
    else if (template) void builtIn(button, template, true);
    else if (doc) {
      chosen = doc;
      shows(button.querySelector("b")!.textContent!);
    }
  });
}
