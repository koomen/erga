// Document settings, Advanced: "Make this a template" (template_document). The document becomes one of the person's
// own templates, which New's dialog shows them under the standard ones (client/inline/new-doc.ts): it changes nothing
// for anyone else, so everyone with Document settings has the box. Under it, for who may change the server's standard
// templates (an admin who may share the document adds it; an admin or its owner takes it off: the server's answer says,
// may_standard): "Add it to the standard templates". A tick there asks first, since everyone on the server gets to copy
// the document; "Add for everyone" adds it.

import { runTool } from "../common/tools";

export const TEMPLATE_HTML = `        <div class="ds-adv-part" id="ds-template" aria-labelledby="ds-template-title">
          <h3 id="ds-template-title">Template</h3>
          <div class="ds-checks"><label class="ds-check"><input type="checkbox" id="ds-template-on" disabled>Make this a template</label></div>
          <p class="ds-template-note">It shows when you press New, below the standard templates.</p>
          <div id="ds-standard" hidden>
            <div class="ds-checks"><label class="ds-check"><input type="checkbox" id="ds-standard-on" disabled>Add it to the standard templates<span class="ds-tag" id="ds-standard-tag">Admins</span></label></div>
            <p class="ds-template-note">Everyone sees it when they press New.</p>
            <div class="ds-standard-ask" id="ds-standard-ask" hidden><p>Everyone on this server will be able to copy this document, now and after later edits.</p><button type="button" class="ds-btn newer" id="ds-standard-add">Add for everyone</button><button type="button" class="ds-btn" id="ds-standard-cancel">Cancel</button></div>
          </div>
          <p class="ds-error" id="ds-template-error" role="alert"></p>
        </div>
`;

export interface TemplatePart {
  /** Advanced opens: asks whether the document is one of the person's templates, and a standard one. */
  load(): void;
}

export function templatePart(pop: HTMLElement, docId: string): TemplatePart {
  const q = <T extends HTMLElement = HTMLElement>(id: string) => pop.querySelector<T>(`#${id}`)!;
  const on = q<HTMLInputElement>("ds-template-on"),
    standard = q<HTMLInputElement>("ds-standard-on");
  const error = q("ds-template-error"),
    question = q("ds-standard-ask");
  /** One question or change at a time: the server's answer says what holds now. A refused change leaves the boxes as they were. */
  async function ask(change: { make_template?: boolean; standard?: boolean } = {}) {
    on.disabled = standard.disabled = true;
    question.hidden = true;
    error.textContent = "";
    try {
      const now = await runTool("template_document", { document: docId, ...change });
      on.checked = now.is_template;
      standard.checked = now.standard;
      q("ds-standard").hidden = !now.may_standard;
      // (Only an admin adds one. Its owner may take it off too: then the box is no admin's alone.)
      q("ds-standard-tag").hidden = now.standard;
    } catch (e) {
      if (change.make_template != null) on.checked = !change.make_template;
      if (change.standard != null) standard.checked = !change.standard;
      error.textContent = `Couldn't ${Object.keys(change).length ? "change" : "read"} it: ${(e as Error).message}`;
    }
    on.disabled = standard.disabled = false;
  }
  on.addEventListener("change", () => void ask({ make_template: on.checked }));
  // A tick asks first, and changes nothing yet; the tick taken back closes the question. Taking a standard one off asks nothing.
  standard.addEventListener("change", () => {
    if (standard.checked) question.hidden = false;
    else if (question.hidden) void ask({ standard: false });
    else question.hidden = true;
  });
  q("ds-standard-add").addEventListener("click", () => void ask({ standard: true }));
  q("ds-standard-cancel").addEventListener("click", () => {
    standard.checked = false;
    question.hidden = true;
  });
  return { load: () => void ask() };
}
