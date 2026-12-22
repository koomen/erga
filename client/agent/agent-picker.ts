// The header chooses a recipient. Only its embedded agent opens a second level for a model or saved thread.
import { CLOSED_PICKER, pickerStep, type PickerEvent } from "../common/agent-panel";
import { ATTACHED_AGENT_LABELS } from "../../shared/attribution";
import { esc } from "../../shared/html";

export interface PickerOption {
  id: string;
  label: string;
  group: "local" | "embedded";
  agent?: string;
  key?: "own" | "server";
  attached?: boolean;
  disconnected?: boolean;
}
export interface PickerServiceRun {
  readonly id: string;
  readonly threadRef: string;
  readonly title?: string;
}
export interface PickerServiceView {
  readonly name: string;
  readonly status?: string;
  readonly runs: readonly PickerServiceRun[];
  readonly current: string | null;
}
/** What the menu shows: the options, the one in use (`choice`), and the head's text when no option is in use ("off"). */
export interface PickerView {
  label: string;
  choice: string | null;
  options: readonly PickerOption[];
  service?: PickerServiceView | null;
}
export interface PickerHost {
  /** The head's place for it (#agent-model): its button names the agent in use. */
  slot: HTMLElement;
  /** The panel's card: the menu opens over it. */
  card: HTMLElement;
  /** Whether the agent in use is at work now. */
  working(): boolean;
  pick(option: PickerOption): void;
  disconnect(option: PickerOption): void;
  connect(): void;
  pickRun?(threadRef: string): void;
  newRun?(): void;
}

const TICK = `<svg class="tick" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>`;
const PLUS = `<svg class="plus" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 2.5v9M2.5 7h9"/></svg>`;
/** A plug pulled out of its socket. */
const UNPLUG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/></svg>`;

/** The button verb for a local agent row: Remove if dropped, Detach if attached to a live terminal, else Disconnect. */
export const disconnectVerb = (o: Pick<PickerOption, "attached" | "disconnected">): "Remove" | "Detach" | "Disconnect" =>
  o.disconnected ? "Remove" : o.attached ? "Detach" : "Disconnect";

/** An option's name as its row has it: a model that the person's own key runs says so. */
const named = (o: PickerOption) => (o.key == "own" ? `${o.label} (your key)` : o.label);

/** A bridge can send a custom session name, a bare agent name or its default "Codex (folder)". */
export function sessionName(o: PickerOption) {
  const key = o.agent === "codex-app-server" ? "codex" : o.agent;
  const agent = key && Object.hasOwn(ATTACHED_AGENT_LABELS, key) ? ATTACHED_AGENT_LABELS[key as keyof typeof ATTACHED_AGENT_LABELS] : key;
  if (!agent || o.label.toLowerCase() === agent.toLowerCase()) return o.label;
  if (o.label.startsWith(agent + " (") && o.label.endsWith(")"))
    return o.label.slice(agent.length + 2, -1).replace(/^"(.*)"$/, "$1") + " (" + agent + ")";
  return o.label.endsWith(" (" + agent + ")") ? o.label : o.label + " (" + agent + ")";
}
export function headHtml(view: PickerView): string {
  const o = view.options.find((o) => o.id === view.choice);
  if (o?.group !== "local")
    return `<b>${esc(view.service?.name || "Erga Agent")}</b>${!o && !view.service && view.label === "off" ? " (off)" : ""}`;
  const label = sessionName(o),
    at = label.lastIndexOf(" (");
  const title = at < 0 ? `<b>${esc(label)}</b>` : `<b>${esc(label.slice(0, at))}</b>${esc(label.slice(at))}`;
  return `<span class="dot"></span>${title}${o.disconnected ? " <i>(disconnected)</i>" : ""}`;
}

export function mountPicker(h: PickerHost) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "model-btn";
  button.id = "agent-model-btn";
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-controls", "agent-menu");
  const menu = document.createElement("div");
  menu.className = "agent-menu";
  menu.id = "agent-menu";
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "The agent this panel uses");
  h.card.append(menu);

  let view: PickerView = { label: "", choice: null, options: [] };
  let state = CLOSED_PICKER;

  function row(o: PickerOption) {
    const on = o.id == view.choice,
      agent = o.group == "local",
      label = agent ? sessionName(o) : named(o),
      sure = state.sure == o.id && !o.attached,
      verb = disconnectVerb(o);
    const act = !agent
      ? ""
      : sure
        ? `<button type="button" class="dc sure" aria-label="${esc(`Stop and disconnect ${label}`)}">${UNPLUG}<span>Stop and disconnect</span></button>`
        : `<button type="button" class="dc" aria-label="${esc(`${verb} ${label}`)}" data-tip="${verb}">${UNPLUG}</button>`;
    return (
      `<div class="row${o.disconnected ? " dropped" : ""}" data-id="${esc(o.id)}"><button type="button" class="pick" role="menuitemradio" aria-checked="${on}">` +
      `${on ? TICK : `<span class="tick"></span>`}${agent ? `<span class="dot"></span>` : ""}<span class="name">${esc(label)}${o.disconnected ? " <i>(disconnected)</i>" : ""}</span></button>${act}</div>`
    );
  }
  function runRow(r: PickerServiceRun, current: string | null) {
    const on = r.threadRef == current;
    return (
      `<div class="row" data-run="${esc(r.threadRef)}"><button type="button" class="pick" role="menuitemradio" aria-checked="${on}">` +
      `${on ? TICK : `<span class="tick"></span>`}<span class="name">${esc(r.title || r.id)}</span></button></div>`
    );
  }
  function draw() {
    button.innerHTML = headHtml(view);
    button.setAttribute("aria-expanded", String(!!state.open));
    button.title = button.textContent || "Choose an agent";
    if (button.parentElement != h.slot) h.slot.replaceChildren(button);
    menu.hidden = !state.open;
    // (Its focus is kept: the menu is drawn again when an agent connects, or when Disconnect asks.)
    const had = menu.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const at = had && {
      id: had.closest<HTMLElement>(".row")?.dataset.id,
      run: had.closest<HTMLElement>(".row")?.dataset.run,
      kind: had.closest(".row")?.classList.item(1),
      dc: had.classList.contains("dc"),
    };
    const agents = view.options.filter((o) => o.group === "local"),
      models = view.options.filter((o) => o.group === "embedded");
    const active = !agents.some((o) => o.id === view.choice);
    const svc = view.service;
    const selected = svc
      ? svc.runs.find((r) => r.threadRef === svc.current)?.title || "New conversation"
      : models.find((o) => o.id === view.choice)?.label;
    const embedded = svc?.name || "Erga Agent";
    const action = (kind: string, name: string, detail = "") =>
      `<div class="row ${kind}"><button type="button" class="pick" role="menuitem"><span class="tick"></span><span class="name">${esc(name)}</span><small>${esc(detail)}</small></button></div>`;
    if (state.open === "options" && active && (svc || models.length)) {
      menu.innerHTML =
        action("back", "‹ Agents") +
        (svc
          ? `<p class="grp">Recent conversations</p>` +
            (svc.runs.length ? svc.runs.map((r) => runRow(r, svc.current)).join("") : `<p class="empty-runs">No recent conversations</p>`) +
            `<div class="row add"><button type="button" class="pick" data-new ${h.card.querySelector("#agent-reset:disabled") ? "disabled" : ""} role="menuitem"><span class="tick"></span>${PLUS}<span class="name">New conversation</span></button></div>`
          : `<p class="grp">Model</p>` + models.map(row).join(""));
    } else {
      menu.innerHTML =
        `<p class="grp">Connected agents</p>${agents.map(row).join("")}` +
        `<div class="row add"><button type="button" class="pick" role="menuitem" aria-haspopup="dialog"><span class="tick"></span>${PLUS}<span class="name">Connect your agent…</span></button></div>` +
        (svc || models.length
          ? `<p class="grp">Embedded agent</p><div class="row embedded"><button type="button" class="pick" role="menuitemradio" aria-checked="${active}">${active ? TICK : '<span class="tick"></span>'}<span class="name">${esc(embedded)}</span><small>${esc(svc?.status || "")}</small></button></div>` +
            (active ? action("more", svc ? "Conversation" : "Model", (selected || "") + "  ›") : "")
          : "");
    }
    if (at) {
      const rows = [...menu.querySelectorAll<HTMLElement>(".row")];
      const again = at.id
        ? rows.find((r) => r.dataset.id == at.id)
        : at.run
          ? rows.find((r) => r.dataset.run == at.run)
          : rows.find((r) => r.classList.contains(at.kind || "add"));
      (again?.querySelector<HTMLElement>(at.dc ? ".dc" : ".pick") ?? menu.querySelector<HTMLElement>(".pick"))?.focus();
    }
  }
  function apply(ev: PickerEvent) {
    const inside = menu.contains(document.activeElement);
    const res = pickerStep(state, ev);
    state = res.state;
    draw();
    // Closed from inside: the focus goes back to its button.
    if (!state.open && inside) button.focus();
    const e = res.effect;
    if (!e) return;
    if (e.t == "connect") return h.connect();
    const option = view.options.find((o) => o.id == e.id);
    if (option) (e.t == "pick" ? h.pick : h.disconnect)(option);
  }
  /** Opens the menu with the focus on the row in use (the first, if none is). */
  function open() {
    if (!state.open) apply({ t: "toggle" });
    else draw();
    (menu.querySelector<HTMLElement>('.pick[aria-checked="true"]') ?? menu.querySelector<HTMLElement>(".pick"))?.focus();
  }

  button.addEventListener("click", () => (state.open ? apply({ t: "close" }) : open()));
  button.addEventListener("keydown", (e) => {
    if (e.key != "ArrowDown" && e.key != "ArrowUp") return;
    e.preventDefault();
    open();
  });
  menu.addEventListener("click", (e) => {
    const on = (sel: string) => (e.target as Element).closest<HTMLElement>(sel);
    if (on(".more,.back")) {
      apply({ t: on(".more") ? "options" : "back" });
      open();
      return;
    }
    if (on(".embedded")) {
      const active = view.options.some((o) => o.id === view.choice && o.group === "local");
      if (active) {
        apply({ t: "close" });
        h.pick({ id: "embedded", group: "embedded", label: view.service?.name || "Erga Agent" });
      } else {
        apply({ t: "options" });
        open();
      }
      return;
    }
    if (state.open === "options" && view.service) {
      const run = on(".row")?.dataset.run;
      if (on(".row.add")) {
        apply({ t: "close" });
        h.newRun?.();
      } else if (on(".pick") && run) {
        apply({ t: "close" });
        if (run != view.service.current) h.pickRun?.(run);
      }
      return;
    }
    const id = on(".row")?.dataset.id;
    if (on(".dc") && id) {
      const opt = view.options.find((o) => o.id == id);
      apply({ t: "disconnect", id, working: !opt?.attached && id == view.choice && h.working() });
    } else if (on(".row.add")) apply({ t: "connect" });
    else if (on(".pick") && id) apply({ t: "pick", id, current: view.choice });
  });
  menu.addEventListener("keydown", (e) => {
    if (state.open === "options" && (e.key == "ArrowLeft" || e.key == "Escape")) {
      e.preventDefault();
      e.stopPropagation();
      apply({ t: "back" });
      open();
      return;
    }
    if (e.key == "Escape") {
      // The menu closes, not the panel.
      e.preventDefault();
      e.stopPropagation();
      return apply({ t: "close" });
    }
    if (e.key == "Tab") return apply({ t: "close" });
    const all = [...menu.querySelectorAll<HTMLElement>("button:enabled")];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key == "ArrowDown"
        ? all[(i + 1) % all.length]
        : e.key == "ArrowUp"
          ? all[(i - 1 + all.length) % all.length]
          : e.key == "Home"
            ? all[0]
            : e.key == "End"
              ? all.at(-1)
              : null;
    if (!next) return;
    e.preventDefault();
    next.focus();
  });
  // A press or focus move anywhere else (including dropping a file, which focuses the composer) closes it.
  for (const type of ["pointerdown", "focusin"] as const)
    document.addEventListener(
      type,
      (e) => {
        const path = e.composedPath();
        if (state.open && !path.includes(menu) && !path.includes(button)) apply({ t: "close" });
      },
      true
    );

  return {
    render(next: PickerView) {
      view = next;
      if (
        state.open === "options" &&
        (next.options.some((o) => o.group === "local" && o.id === next.choice) ||
          (!next.service && !next.options.some((o) => o.group === "embedded")))
      )
        state = pickerStep(state, { t: "back" }).state;
      if (state.sure && !next.options.some((o) => o.id == state.sure)) state = { ...state, sure: null };
      draw();
    },
  };
}
