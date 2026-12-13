// Document settings, Advanced: "Make this a template" (template_document). The document becomes one of the person's
// own templates, which New's dialog shows them under the standard ones (client/inline/new-doc.ts): it changes nothing
// for anyone else, so everyone with Document settings has the box.

import { runTool } from "../common/tools";

export const TEMPLATE_HTML = `        <div class="ds-adv-part" id="ds-template" aria-labelledby="ds-template-title">
          <h3 id="ds-template-title">Template</h3>
          <div class="ds-checks"><label class="ds-check"><input type="checkbox" id="ds-template-on" disabled>Make this a template</label></div>
          <p class="ds-template-note">It shows when you press New, below the standard templates.</p>
          <p class="ds-error" id="ds-template-error" role="alert"></p>
        </div>
`;

export interface TemplatePart {
  /** Advanced opens: asks whether the document is one of the person's templates. */
  load(): void;
}

export function templatePart(pop: HTMLElement, docId: string): TemplatePart {
  const on = pop.querySelector<HTMLInputElement>("#ds-template-on")!;
  const error = pop.querySelector<HTMLElement>("#ds-template-error")!;
  /** One question or change at a time: the server's answer says what holds now. A refused change leaves the box as it was. */
  async function ask(template?: boolean) {
    on.disabled = true;
    error.textContent = "";
    try {
      on.checked = (
        await runTool("template_document", { document: docId, ...(template == null ? {} : { make_template: template }) })
      ).is_template;
    } catch (e) {
      if (template != null) on.checked = !template;
      error.textContent = `Couldn't ${template == null ? "read" : "change"} it: ${(e as Error).message}`;
    }
    on.disabled = false;
  }
  on.addEventListener("change", () => void ask(on.checked));
  return { load: () => void ask() };
}
