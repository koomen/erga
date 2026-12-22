// Document settings' two parts about who may do what (client/pages/settings.ts mounts it), for anyone who may edit the
// document (ls answers its access to no one else):
//   - Sharing: whether its editors may share it with others (editors_share). The owner's switch: for anyone else it is
//     off, and a line says so. The Share card has it too (client/common/share-list.ts).
//   - Viewer settings, under Advanced: the Document LLM API: whether its script may call a model as its viewer, which,
//     and for whom: signed-in viewers or all of them (llm_api, llm_api_model, llm_api_who: window.ergaLLM). It holds in
//     the viewer and on the published site. Where the server's admin rules something out (the API, the chosen model,
//     viewers who aren't signed in), a line says so.

import type { ToolArgs, ToolResult } from "../../contracts/tools/index";
import { isModelChoice, MODELS, PROVIDER_LABEL } from "../../shared/models";
import { runTool } from "../common/tools";

/** ls's access, as far as these need it. */
type Access = NonNullable<ToolResult<"ls">["access"]>;

export const ACCESS_CSS = `/* Sharing: under the owner's switch, for anyone else, whose it is. */
.ds .ds-owner-note { margin: -4px 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
/* Viewer settings: the Document LLM API, for anyone who may edit it. */
.ds-llm-note { margin: 0 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
.ds-llm-note:empty { display: none; }
.ds-llm-opts { display: flex; flex-wrap: wrap; gap: 8px; margin: -2px 0 0 23px; }
.ds-llm-model { min-width: 150px; height: 28px; padding: 0 26px 0 9px; border: 1px solid var(--rule); border-radius: 7px; color: var(--fg); font: 12.5px var(--font-text); cursor: pointer;
  appearance: none; -webkit-appearance: none; background: var(--bg) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23a1a1a9' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m7 10 5 5 5-5'/%3E%3C/svg%3E") no-repeat right 7px center / 13px; }
.ds-llm-model:hover:not(:disabled) { border-color: color-mix(in srgb, var(--chrome) 55%, var(--rule)); }
.ds-llm-model:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
.ds-llm-model:disabled { opacity: 0.55; cursor: default; }
.ds-llm-model[hidden] { display: none; }
`;

export const SHARING_HTML = `    <section class="ds-sharing" id="ds-sharing" hidden aria-labelledby="ds-sharing-title">
      <h3 id="ds-sharing-title">Sharing</h3>
      <div class="ds-checks">
        <label class="ds-check"><input type="checkbox" id="ds-editors-share">Editors can share this document with others</label>
        <p class="ds-owner-note" id="ds-editors-note" hidden>Only the owner can change this.</p>
      </div>
      <p class="ds-error" id="ds-sharing-error" role="alert"></p>
    </section>
`;

export const VIEWERS_HTML = `        <div class="ds-adv-part ds-agent" id="ds-agent" hidden aria-labelledby="ds-agent-title">
      <h3 id="ds-agent-title">Viewer settings</h3>
      <div class="ds-checks">
        <label class="ds-check" id="ds-llm" data-tip="The document's script can ask this model for each viewer (window.ergaLLM). The server pays, with an hourly limit."><input type="checkbox" id="ds-llm-on">Viewers have access to the Document LLM API</label>
        <div class="ds-llm-opts">
          <select class="ds-llm-model" id="ds-llm-who" aria-label="Who may use it" hidden><option value="signed_in">Signed-in viewers</option><option value="all">All viewers</option></select>
          <select class="ds-llm-model" id="ds-llm-model" aria-label="The model"></select>
        </div>
        <p class="ds-llm-note" id="ds-llm-note" role="status"></p>
      </div>
      <p class="ds-error" id="ds-agent-error" role="alert"></p>
        </div>
`;

/** The Document LLM API's model menu's options, under their providers' names. */
function modelOptions(models: string[]): string {
  const known = models.filter(isModelChoice);
  return [...new Set(known.map((m) => MODELS[m].provider))]
    .map(
      (p) =>
        `<optgroup label="${PROVIDER_LABEL[p]}">${known
          .filter((m) => MODELS[m].provider == p)
          .map((m) => `<option value="${m}">${MODELS[m].label}</option>`)
          .join("")}</optgroup>`
    )
    .join("");
}

export interface AccessHost {
  /** The settings popover. */
  pop: HTMLElement;
  docId: string;
  /** Whether who looks at it owns the document. */
  owns(): boolean;
}

export function accessPart(host: AccessHost) {
  const { pop, docId } = host;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => pop.querySelector<T>(`#${id}`)!;
  const viewers = $("ds-agent"),
    viewersError = $("ds-agent-error"),
    llmOn = $<HTMLInputElement>("ds-llm-on"),
    llmModel = $<HTMLSelectElement>("ds-llm-model"),
    llmWho = $<HTMLSelectElement>("ds-llm-who"),
    llmNote = $("ds-llm-note");
  const sharing = $("ds-sharing"),
    sharingError = $("ds-sharing-error"),
    editorsShare = $<HTMLInputElement>("ds-editors-share"),
    editorsNote = $("ds-editors-note");
  let access: Access | null = null;
  let busy = false;

  function render() {
    viewers.hidden = sharing.hidden = !access;
    if (!access) return;
    // Sharing: the owner's switch. Anyone else sees how it is, and that it isn't theirs.
    const owns = host.owns();
    editorsShare.checked = access.editorsShare;
    editorsShare.disabled = busy || !owns;
    editorsNote.hidden = owns;
    const api = access.llmApi;
    llmOn.checked = api.on;
    // The choices, and the model chosen now even when the server no longer offers it.
    const { model, models } = api;
    const shown = models.includes(model) ? [...models] : [model, ...models];
    if ([...llmModel.options].map((o) => o.value).join() != shown.join()) llmModel.innerHTML = modelOptions(shown);
    llmModel.value = model;
    llmWho.value = api.who;
    // Who may call it: only while it's on. All viewers: only where the server lets those who aren't signed in.
    llmWho.hidden = !api.on;
    llmWho.querySelector<HTMLOptionElement>('option[value="all"]')!.disabled = !api.guests && api.who != "all";
    llmModel.disabled = llmWho.disabled = busy;
    // The admin has the API off: nobody turns it on here (a document that has it on may turn it off).
    llmOn.disabled = busy || (!api.enabled && !api.on);
    // Why it doesn't work now, in the server's words: the admin's switch, the chosen model, viewers who aren't signed in.
    llmNote.textContent = api.note ?? "";
  }
  /** One of the switches (share_document's options): the server's answer says what holds now. `error`: where a refusal shows. */
  async function change(
    options: Pick<ToolArgs<"share_document">, "editors_share" | "llm_api" | "llm_api_model" | "llm_api_who">,
    error = viewersError
  ) {
    busy = true;
    viewersError.textContent = sharingError.textContent = "";
    render();
    try {
      access = await runTool("share_document", { document: docId, ...options });
    } catch (e) {
      error.textContent = `Couldn't change it: ${(e as Error).message}`;
    }
    busy = false;
    render();
  }
  // Each sends only its own change: a model the server no longer offers stays chosen (share_document refuses it).
  editorsShare.addEventListener("change", () => change({ editors_share: editorsShare.checked }, sharingError));
  llmOn.addEventListener("change", () => change({ llm_api: llmOn.checked }));
  llmModel.addEventListener("change", () => change({ llm_api_model: llmModel.value as ToolArgs<"share_document">["llm_api_model"] }));
  llmWho.addEventListener("change", () => change({ llm_api_who: llmWho.value as ToolArgs<"share_document">["llm_api_who"] }));

  return {
    /** ls's access, as just read (null: not for this person). */
    set(now: Access | null) {
      access = now;
      render();
    },
    /** The popover opens: no refusal from before. */
    opened() {
      viewersError.textContent = sharingError.textContent = "";
      render();
    },
  };
}
