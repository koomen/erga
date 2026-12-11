// The Agents and models page's script (/admin/agents, server/admin/agents.ts): whose keys the agents use (the list at
// the top, the agent_keys setting: the providers show only when the server provides keys); for each provider, its key:
// a key that is set shows as its last 4 characters, with Replace, which opens the box to paste another, and Remove; a
// key pasted in the box sets or replaces the key (the answer never holds the key, and the row is drawn again); and its
// models' boxes for the agents (agent_models_off: every model not ticked, on every row; and the models that were off
// and have no box, their provider with no key: they stay off); and the Document LLM API's models' boxes, a list of its
// own in one row, saved the same way (document_llm_models: every model ticked; and the ones that were ticked and have
// no box). A box changed elsewhere (another tab, an agent) shows here as it is made. Each saves
// by itself, with no Save button (client/common/autosave.ts), and the save mark left of the buttons' bar says how far
// it is: refused, the value stays, with the server's reason under it. The daily token limit's row is a setting row:
// settings.ts saves it, and it shows only when the server provides keys.

import type { AgentState } from "../../contracts/http/agent";
import { serviceTestLine } from "../agent/service-connect";
import { createServiceAdapter } from "../agent/service-panel";
import { post, runTool, say } from "../common/admin-post";
import { saveMark } from "../common/admin-save";
import { autosave } from "../common/autosave";
import { changed, liveList, refresh } from "../common/live-rows";
import times from "../inline/times";

/** The Document LLM API's models: the setting their boxes save. Its row has a line of boxes for each provider with a key. */
const LLM_MODELS = "document_llm_models";
/** A key is longer than this: a shorter text in its box is saved only as the focus leaves it, never in a pause of the typing. */
const KEY_LENGTH = 20;
export default function adminAgents(): void {
  const mark = saveMark();
  /**
   * `li` as the page has it now: a live change can draw a row again while it saves (live-rows.ts keeps its status),
   * and the answer goes to the new one.
   */
  const now = (li: HTMLElement) => list.querySelector<HTMLElement>(`:scope > [data-live="${CSS.escape(li.dataset.live!)}"]`) ?? li;
  const hintOf = (li: HTMLElement) => now(li).querySelector(".hint")!;
  /** A key's row: Replace, its box, which saves a pasted key, and Remove. */
  function wire(li: HTMLElement) {
    const form = li.querySelector("form")!,
      input = form.elements.namedItem("value") as HTMLInputElement,
      clear = li.querySelector(".clear"),
      shown = li.querySelector<HTMLElement>(".secret-now"),
      replace = li.querySelector<HTMLElement>(".replace"),
      live = li.dataset.live!,
      label = li.dataset.label!;
    // (The row as the server has it now: what an older row of this key was saving counts no more.)
    mark.set(live, "saved");
    if (input.disabled) return;
    const arm = () =>
      autosave({
        mark,
        key: live,
        label,
        row: li,
        read: () => input.value.trim(),
        saved: "",
        ready: () => input.value.trim().length >= KEY_LENGTH,
        save: (value) => post(form.action, { name: li.dataset.name!, value }),
        ended(why) {
          say(hintOf(li), why ?? "", !!why);
          input.toggleAttribute("aria-invalid", !!why);
          // (No key in the box: the person took it out again, and nothing was saved.)
          if (why || !input.value.trim()) return;
          // Saved: the page keeps no key. The box is empty again, and the row says which key the server has.
          auto.stop();
          input.value = "";
          input.blur();
          auto = arm();
          void refresh(live, `setting:${LLM_MODELS}`);
        },
      });
    let auto = arm();
    input.addEventListener("input", () => auto.changed(false));
    input.addEventListener("change", () => auto.changed(true));
    // Replace: the box in the place of the key's last characters. Left empty (the focus leaves it, or Escape), they
    // are back.
    const closed = () => {
      if (!shown || input.value.trim()) return;
      input.hidden = true;
      shown.hidden = false;
    };
    replace?.addEventListener("click", () => {
      shown!.hidden = true;
      input.hidden = false;
      input.focus();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key != "Escape" || !shown) return;
      input.value = "";
      auto.changed(true);
      closed();
      replace?.focus();
    });
    input.addEventListener("blur", () => {
      auto.changed(true);
      closed();
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      auto.changed(true);
    });
    const remove = async () => {
      mark.set(live, "saving");
      try {
        await runTool("clear_api_key", { name: li.dataset.name! });
        say(hintOf(li), "");
        mark.set(live, "saved");
        void refresh(live, `setting:${LLM_MODELS}`);
      } catch (err) {
        const why = (err as Error).message;
        say(hintOf(li), why, true);
        mark.set(live, "error", { title: `${label} not removed`, detail: why }, remove);
      }
    };
    clear?.addEventListener("click", () => {
      if (
        confirm(
          "Remove the " +
            label +
            "? " +
            (li.dataset.fallback
              ? "The server goes back to the deploy's " + li.dataset.env + "."
              : "What uses it stops until someone sets a key again.")
        )
      )
        void remove();
    });
  }
  const list = document.querySelector<HTMLElement>("ol[data-live-kind=apikey]")!;
  // Whose keys: saved at once; the providers show only when the server provides them.
  const mode = document.getElementById("agent-keys") as HTMLSelectElement,
    modeHint = document.getElementById("keys-mode-hint")!;
  const keys = autosave({
    mark,
    key: "setting:agent_keys",
    label: "Whose keys the agents use",
    read: () => mode.value,
    saved: mode.value,
    save: (value) => runTool("set_setting", { key: "agent_keys", value }),
    ended(why) {
      say(modeHint, why ?? "", !!why);
      mode.toggleAttribute("aria-invalid", !!why);
      if (why) return;
      for (const el of [list, document.querySelector<HTMLElement>("ol.server-only")!]) el.hidden = mode.value == "own";
      for (const note of document.querySelectorAll<HTMLElement>(".own-note, .llm-own-note")) note.hidden = mode.value != "own";
    },
  });
  mode.addEventListener("change", () => keys.changed(true));
  // The models' boxes of one setting (`key`), in `root`'s rows: the setting lists every model whose box is ticked
  // (`ticked`: the Document LLM API's) or not ticked (the agents'), and the ones listed that have no box (data-listed,
  // on each row: the setting as that row has it). One save at a time, the newest choice last (autosave): of two boxes
  // clicked one right after the other, the server ends with both. Refused, the boxes keep the person's choice.
  //
  // Trap: the save sends the whole list, read from the boxes. So while a choice is not saved the list has data-unsaved
  // and its rows wait (live-rows.ts): a row drawn again then shows the boxes from before the click, and the next click
  // would send those. And each row that comes in starts the save again from what the server has (`fresh`).
  const modelBoxes = (root: HTMLElement, key: string, ticked: boolean) => {
    const read = () =>
      [...root.querySelectorAll<HTMLElement>(":scope > li[data-listed]")]
        .flatMap((li) => {
          const boxes = [...li.querySelectorAll<HTMLInputElement>(".models input[type=checkbox]")];
          return [
            ...li.dataset.listed!.split(" ").filter((m) => m && !boxes.some((b) => b.value == m)),
            ...boxes.filter((b) => b.checked == ticked).map((b) => b.value),
          ];
        })
        .join(" ");
    /** The row of the box changed last: it says why a save was refused. */
    let at = "";
    const arm = () =>
      autosave({
        mark,
        key: `setting:${key}`,
        label: "Models",
        row: root,
        read,
        saved: read(),
        save: (value) => runTool("set_setting", { key, value: value.split(" ").filter(Boolean) }),
        ended(why) {
          const hint = root.querySelector(`:scope > [data-live="${CSS.escape(at)}"] .hint`);
          if (hint) say(hint, why ?? "", !!why);
          // Saved: the rows that waited meanwhile come in.
          if (!why) void changed();
        },
      });
    let auto = arm();
    root.addEventListener("change", (e) => {
      const box = e.target as HTMLInputElement;
      if (!box.matches(".models input[type=checkbox]")) return;
      at = box.closest("li")!.dataset.live!;
      auto.changed(true);
    });
    /** A row came in as the server has it now: its boxes are what the server has. */
    return function fresh() {
      auto.stop();
      auto = arm();
    };
  };
  // The agents' models, on the providers' rows; and the Document LLM API's, in one row.
  const agentsFresh = modelBoxes(list, "agent_models_off", false);
  const llmModels = document.querySelector<HTMLElement>("ol.llm-models-list")!;
  const llmFresh = modelBoxes(llmModels, LLM_MODELS, true);
  for (const li of list.querySelectorAll<HTMLElement>(":scope > li.provider")) wire(li);
  // Changes made elsewhere (another admin, an agent) show here as they're made (client/common/live-rows.ts).
  liveList(list, { wire: (row) => (wire(row), agentsFresh(), times()) }, window.ergaView?.signal);
  // The Document LLM API's models' row too: a key's change changes it, and the setting's own.
  liveList(llmModels, { wire: llmFresh }, window.ergaView?.signal);
  // Sidebar agent mode: show external agent-service rows, and the test of the connection, only when embedded_agent is "service".
  const embeddedSection = document.querySelector<HTMLElement>("section.embedded-agent");
  const test = embeddedSection?.querySelector<HTMLElement>(".service-test");
  const syncServiceRows = () => {
    const sel = embeddedSection?.querySelector<HTMLSelectElement>("#set-embedded_agent");
    const rows = embeddedSection?.querySelector<HTMLElement>("ol.service-only");
    if (sel && rows) rows.hidden = sel.value != "service";
    if (sel && test) test.hidden = sel.value != "service";
  };
  // Test the connection: this browser asks the service who it is, as the sidebar does, with the settings as saved.
  test?.querySelector("button")?.addEventListener("click", async () => {
    const line = test.querySelector(".hint")!;
    line.textContent = "Testing…";
    const state = (await fetch("/api/agent?fresh").then((r) => r.json())) as AgentState;
    const s = state.service;
    line.textContent = s
      ? serviceTestLine(s, await createServiceAdapter(s.kind, s.url, s.name).identify(), {
          site: location.origin,
          connectSet: !!embeddedSection?.querySelector<HTMLInputElement>("#set-agent_service_connect")?.value.trim(),
          trusted: test.dataset.trusted == "1",
        })
      : (state.reason ?? "No agent service is set.");
  });
  embeddedSection?.addEventListener("change", (e) => {
    if ((e.target as Element | null)?.id == "set-embedded_agent") syncServiceRows();
  });
}
