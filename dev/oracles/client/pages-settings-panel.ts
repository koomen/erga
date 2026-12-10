// Helpers for the Document settings oracle (./pages-versions.ts): the panel on a fake page with a fake server, a toy of
// Viewer settings (who may call the Document LLM API), and the histories of Viewer settings and Page details.
// It defines no oracle.

import type { Publishing } from "../../../client/pages/settings-publishing.ts";
import type { Settings } from "../../../client/pages/settings.ts";
import { RECENT, type Version, type Versions } from "../../../client/pages/versions.ts";
import { MODELS, type ModelChoice, PROVIDER_LABEL } from "../../../shared/models.ts";
import { BASE_NOW, type El, el, flush, mountEnv } from "./admin-dom-harness.ts";
import { getSettingsMount, jsonRes, makePub } from "./pages-settings.ts";

export type Answer = { result: unknown } | { error: string; status?: number };
export interface Sent {
  name: string;
  body: Record<string, unknown>;
}
export type Check = (cond: boolean, msg: string) => void;
type Body = Record<string, unknown>;

/** An answer that waits for `release()`. */
export function gate() {
  let release!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  return { wait, release };
}

/** The fake server's document: its versions, its tree, its publishing and its access, as the operations answer them. */
export class FakeDoc {
  canEdit = true;
  /** Edits since the current version: a restore cuts them into a version of their own first. */
  pending = false;
  pub: Publishing | null = makePub({ domain: "erga.example.com" });
  access: unknown = null;
  tree: { entries: { path: string; type: string; head?: Record<string, string> }[]; index?: string; title?: string; owner?: string } = {
    entries: [{ path: "index.html", type: "page", head: { title: "Doc" } }],
    index: "index.html",
    title: "Doc",
  };
  described = new Map<number, string | null>();
  authors = new Map<number, string[]>();
  constructor(public total: number) {}
  version(n: number): Version {
    return {
      id: `v${n}`,
      n,
      at: new Date(BASE_NOW - Math.max(0, 40 - n) * 7 * 60_000).toISOString(),
      authors: this.authors.get(n) ?? ["Ada"],
      description: this.described.has(n) ? this.described.get(n)! : `Change ${n}`,
    };
  }
  versions(body: Body): Versions {
    const before = typeof body.before == "string" ? Number(body.before.slice(1)) : this.total + 1;
    const limit = Math.max(1, Math.min(100, typeof body.limit == "number" ? body.limit : RECENT));
    const versions: Version[] = [];
    for (let n = Math.min(this.total, before - 1); n >= 1 && versions.length < limit; n--) versions.push(this.version(n));
    return { current: this.version(this.total), versions, total: this.total, canEdit: this.canEdit };
  }
  answer(name: string, body: Body): Answer {
    if (name == "versions") return { result: this.versions(body) };
    if (name == "ls") return { result: { ...this.tree, canEdit: this.canEdit, publishing: this.pub, access: this.access } };
    if (name == "restore_version") {
      this.total += this.pending ? 2 : 1;
      this.pending = false;
      this.described.set(this.total, `Restored ${body.version}`);
      return { result: { current: this.version(this.total) } };
    }
    if (name == "publish_document" && this.pub) {
      this.pub = { ...this.pub, state: "published", version: this.total, at: new Date(Date.now()).toISOString(), serving: true };
      return { result: { publishing: this.pub } };
    }
    if (name == "set_head") {
      const { document: _d, path, ...head } = body;
      const page = this.tree.entries.find((e) => e.path == path);
      if (!page) return { error: "No such page.", status: 404 };
      page.head = { ...page.head, ...(head as Record<string, string>) };
      return { result: { head: page.head } };
    }
    return { error: `No operation ${name}.`, status: 404 };
  }
}

let mounts = 0;
export interface Panel {
  env: ReturnType<typeof mountEnv>;
  docId: string;
  inst: Settings;
  pop: El;
  anchor: El;
  /** Every request so far, in order (the document's own id reads "this"). */
  sent: Sent[];
  /** What the host heard of the popover: true for opened, false for closed. */
  toggles: boolean[];
  q(id: string): El;
  /** The versions listed, by number, top to bottom. */
  listed(): number[];
  /** An event of the channel, and the 120 ms the panel gathers a burst for. */
  event(type: string): Promise<void>;
}

/**
 * Mounts the settings panel for a new document on a fake page. `server` answers each operation; `before` prepares the
 * page (its <head>, the gear) before the panel mounts. The caller ends with `panel.env.restore()`.
 */
export async function mountPanel(
  server: (name: string, body: Body) => Answer | Promise<Answer>,
  before?: (env: ReturnType<typeof mountEnv>, anchor: El) => void
): Promise<Panel> {
  // (A new id each time: client/common/tools.ts's lsAtMount shares one `ls` between mounts of the same document.)
  const docId = `settings-${++mounts}`;
  const sent: Sent[] = [];
  const env = mountEnv({
    fetch: async (url, init) => {
      const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
      const body = JSON.parse(String(init?.body ?? "{}")) as Body;
      sent.push({ name, body: { ...body, document: body.document == docId ? "this" : body.document } });
      const a = await server(name, body);
      return "error" in a ? jsonRes({ ok: false, error: a.error }, a.status ?? 400) : jsonRes({ ok: true, result: a.result });
    },
  });
  try {
    const anchor = env.doc.createElement("button");
    anchor.id = "btn-settings";
    env.body.append(anchor);
    before?.(env, anchor);
    const toggles: boolean[] = [];
    const mount = await getSettingsMount();
    // (The person is ada: a document whose tree names her its owner is hers.)
    const inst = mount({
      docId,
      me: () => "ada",
      query: "",
      anchor: anchor as unknown as HTMLElement,
      onToggle: (open) => toggles.push(open),
    });
    const pop = env.doc.getElementById("doc-settings")!;
    await flush();
    const q = (id: string) => pop.querySelector(`#${id}`)!;
    return {
      env,
      docId,
      inst,
      pop,
      anchor,
      sent,
      toggles,
      q,
      listed: () =>
        q("ds-list")
          .querySelectorAll("li[data-n]")
          .map((li) => Number(li.dataset.n)),
      event: async (type) => {
        inst.event(type);
        await env.clock.advance(150);
      },
    };
  } catch (e) {
    env.restore();
    throw e;
  }
}

// ------------------------------------------------------------ Viewer settings: the toy and its history

/** The Document LLM API of one document, as the server keeps it. */
interface Api {
  enabled: boolean;
  on: boolean;
  model: string;
  models: string[];
  who: "signed_in" | "all";
  guests: boolean;
}
interface World {
  api: Api;
  /** Whether the person may edit the document: ls answers its access to no one else. */
  canEdit: boolean;
  /** The server refuses the next change. */
  refuse: boolean;
}
const POOL: ModelChoice[] = ["haiku", "sonnet", "gpt-6-luna", "gemini-4-argon"];
const REFUSAL = "This server doesn't allow that now.";

const startWorld = (seed: number): World => ({
  api: { enabled: true, on: seed % 2 == 1, model: POOL[seed % POOL.length]!, models: [...POOL], who: "signed_in", guests: seed % 3 == 0 },
  canEdit: true,
  refuse: false,
});
/** Why it doesn't work now, in the server's words (its cases: server/operations/documents.ts, viewersOf). */
const noteOf = (a: Api): string | null =>
  !a.enabled
    ? "The admin turned the Document LLM API off."
    : !a.on
      ? null
      : !a.models.includes(a.model)
        ? `${a.model} is off on this server.`
        : a.who == "all" && !a.guests
          ? "Viewers who aren't signed in sign in first."
          : null;
const accessOf = (w: World) => {
  const note = noteOf(w.api);
  return w.canEdit ? { editorsShare: true, llmApi: { ...w.api, models: [...w.api.models], ...(note ? { note } : {}) } } : null;
};
/** What the admin or the owner does elsewhere (steps 4 to 7). */
function elsewhere(w: World, step: number): void {
  const a = w.api;
  if (step == 4) a.enabled = !a.enabled;
  else if (step == 5) a.guests = !a.guests;
  else if (step == 6) a.models = a.models.includes(a.model) ? a.models.filter((m) => m != a.model) : [...POOL];
  else if (step == 7) w.canEdit = !w.canEdit;
}
/** share_document's options, applied. */
function applyShare(a: Api, args: Body): void {
  if (typeof args.llm_api == "boolean") a.on = args.llm_api;
  if (typeof args.llm_api_model == "string") a.model = args.llm_api_model;
  const who = args.llm_api_who;
  if (who === "signed_in" || who === "all") a.who = who;
}

/** Viewer settings as a person sees them. Null: the section is not there. */
interface ViewerView {
  on: boolean;
  /** The switch can't be changed. */
  onLocked: boolean;
  model: string;
  /** The model menu: each choice and its name. */
  options: [string, string][];
  /** The providers the menu groups them under. */
  groups: string[];
  /** Who may call it; null while that menu is not shown. */
  who: string | null;
  /** "All viewers" can't be chosen. */
  allLocked: boolean;
  note: string;
}
export interface ViewerRow {
  sent: Sent | null;
  /** While a change is on its way: whether the switch, the model menu and the who menu are locked. */
  busy: boolean[] | null;
  shown: ViewerView | null;
  error: string;
}

/**
 * The toy's rules: the switch can't be turned on where the admin has the API off (it can be turned off); who may call
 * it shows only while it is on; "All viewers" can't be chosen where the server doesn't let viewers who aren't signed
 * in (it stays if it is chosen); a model the server no longer offers stays chosen, first in the menu.
 */
function viewOf(w: World): ViewerView | null {
  if (!w.canEdit) return null;
  const a = w.api;
  const options = a.models.includes(a.model) ? a.models : [a.model, ...a.models];
  return {
    on: a.on,
    onLocked: !a.enabled && !a.on,
    model: a.model,
    options: options.map((m) => [m, MODELS[m as ModelChoice].label]),
    groups: [...new Set(options.map((m) => PROVIDER_LABEL[MODELS[m as ModelChoice].provider]))],
    who: a.on ? a.who : null,
    allLocked: !a.guests && a.who != "all",
    note: noteOf(a) ?? "",
  };
}
/** What a person who sees `v` sends with step 0 (the switch), 1 (the next model) or 2 and 9 (the other "who"), if they can. */
function personChange(step: number, v: ViewerView | null): Body | null {
  if (!v) return null;
  if (step == 0) return v.onLocked ? null : { llm_api: !v.on };
  if (step == 1) {
    const at = v.options.findIndex(([m]) => m == v.model);
    return v.options.length > 1 ? { llm_api_model: v.options[(at + 1) % v.options.length]![0] } : null;
  }
  if (step == 2 || step == 9) {
    if (v.who == null) return null;
    const to = v.who == "all" ? "signed_in" : "all";
    return to == "all" && v.allLocked ? null : { llm_api_who: to };
  }
  return null;
}

/** The toy: what the panel sends and shows after each step. The first row is the panel as it opens. */
export function viewerToy(h: { startTotal: number; steps: readonly number[] }): ViewerRow[] {
  const w = startWorld(h.startTotal);
  let error = "";
  const rows: ViewerRow[] = [{ sent: null, busy: null, shown: viewOf(w), error }];
  for (const step of h.steps) {
    const change = personChange(step, viewOf(w));
    if (change) {
      // Each control sends only its own change; the server's answer, or its refusal, says what holds now.
      error = w.refuse ? `Couldn't change it: ${REFUSAL}` : "";
      if (!w.refuse) applyShare(w.api, change);
      w.refuse = false;
    } else if (step == 3) w.refuse = true;
    else if (step == 8) error = "";
    else elsewhere(w, step);
    rows.push({
      sent: change ? { name: "share_document", body: { document: "this", ...change } } : null,
      busy: change ? [true, true, true] : null,
      shown: viewOf(w),
      error,
    });
  }
  return rows;
}

/** The same history on the real panel: the same steps, each change answered only after the panel was read. */
export async function viewerScene(h: { startTotal: number; steps: readonly number[] }, check: Check): Promise<ViewerRow[]> {
  const w = startWorld(h.startTotal);
  const doc = new FakeDoc(h.startTotal);
  doc.access = accessOf(w);
  let held: ReturnType<typeof gate> | null = null;
  const p = await mountPanel(async (name, body) => {
    if (name != "share_document") return doc.answer(name, body);
    held = gate();
    await held.wait;
    const refused = w.refuse;
    w.refuse = false;
    if (!refused) applyShare(w.api, body);
    doc.access = accessOf(w);
    return refused ? { error: REFUSAL, status: 403 } : { result: doc.access };
  });
  try {
    const on = p.q("ds-llm-on"),
      model = p.q("ds-llm-model"),
      who = p.q("ds-llm-who");
    const shown = (): ViewerView | null =>
      p.q("ds-agent").hidden
        ? null
        : {
            on: on.checked,
            onLocked: on.disabled,
            model: model.value,
            options: model.options.map((o) => [o.value, o.textContent]),
            groups: model.querySelectorAll("optgroup").map((g) => g.getAttribute("label") ?? ""),
            who: who.hidden ? null : who.value,
            allLocked: who.querySelector('option[value="all"]')!.disabled,
            note: p.q("ds-llm-note").textContent,
          };
    const error = () => p.q("ds-agent-error").textContent;
    p.inst.toggle(true);
    const rows: ViewerRow[] = [{ sent: null, busy: null, shown: shown(), error: error() }];
    for (const step of h.steps) {
      const from = p.sent.length;
      const menu = model.options.map((o) => o.value).join();
      const firstChoice = model.options[0];
      const change = personChange(step, shown());
      let busy: boolean[] | null = null;
      if (change) {
        if ("llm_api" in change) {
          on.checked = !on.checked;
          on.dispatch("change");
        } else if ("llm_api_model" in change) {
          model.value = String(change.llm_api_model);
          model.dispatch("change");
        } else {
          who.value = String(change.llm_api_who);
          who.dispatch("change");
        }
        await flush();
        busy = [on.disabled, model.disabled, who.disabled];
        (held as ReturnType<typeof gate> | null)?.release();
        held = null;
        await flush();
      } else if (step == 3) w.refuse = true;
      else if (step == 8) {
        p.inst.toggle(false);
        p.inst.toggle(true);
      } else {
        elsewhere(w, step);
        doc.canEdit = w.canEdit;
        doc.access = accessOf(w);
        await p.event(step % 2 ? "publishing" : "tree");
      }
      const asked = p.sent.slice(from).filter((s) => s.name == "share_document");
      check(asked.length <= 1, `step ${step}: ${asked.length} changes sent for one`);
      // (An open menu is not built again under the person when its choices are the same.)
      if (menu == model.options.map((o) => o.value).join())
        check(model.options[0] === firstChoice, `step ${step}: the model menu was built again with the same choices`);
      rows.push({ sent: asked[0] ?? null, busy, shown: shown(), error: error() });
    }
    return rows;
  } finally {
    p.env.restore();
  }
}

// ------------------------------------------------------------ Page details

/**
 * Page details: the page shown now (the one <meta name="erga-page"> names, else the document's own), with its icon,
 * its title (the document's when it has none of its own) and its description; and Edit, which closes the panel and
 * opens that page's details, whose Save shows in the panel at once and reads the document again.
 * `which`: 1 the document's own page, 2 another page that has no details yet, 3 a page that is not in the tree.
 */
export async function pageScene(h: { startTotal: number; olderPresses: number }, check: Check): Promise<void> {
  const which = h.olderPresses;
  const doc = new FakeDoc(h.startTotal);
  doc.canEdit = h.startTotal % 2 == 0;
  doc.tree = {
    index: "index.html",
    ...(which == 2 ? {} : { title: "Trip plan" }),
    entries: [
      { path: "index.html", type: "page", head: { title: "Untitled", description: "Where we go, day by day.", icon: "logo.png" } },
      { path: "notes/day.html", type: "page" },
      { path: "logo.png", type: "file" },
      { path: "data.csv", type: "file" },
      { path: "pics/Shot.JPG", type: "file" },
      { path: "pics", type: "folder" },
    ],
  };
  const shownPath = which == 1 ? "index.html" : which == 2 ? "notes/day.html" : "later.html";
  let lsHeld: ReturnType<typeof gate> | null = null;
  const p = await mountPanel(
    async (name, body) => {
      if (name == "ls" && lsHeld) await lsHeld.wait;
      return doc.answer(name, body);
    },
    (env) => {
      if (which != 1) env.head.append(el("meta", { name: "erga-page", attrs: { content: shownPath } }));
    }
  );
  try {
    const tab = () => p.q("ds-page-tab");
    const titleShown = () => tab().querySelectorAll("span").at(-1)?.textContent;
    const iconShown = () => tab().querySelector("img")?.getAttribute("src") ?? null;
    if (which == 3) {
      check(p.q("ds-page").hidden === true, "a page that is not in the tree has no Page details");
      // (The rest of the panel still follows the document: the Published mark, after a publish elsewhere.)
      doc.pub = { ...doc.pub!, version: h.startTotal - 1 };
      await p.event("publishing");
      const marked = p.q("ds-list").querySelector(`li[data-n="${h.startTotal - 1}"] .ds-tag.live`);
      check(marked != null, "with no page shown, the Published mark didn't follow a publish");
      doc.tree.entries.push({ path: "later.html", type: "page", head: { title: "Later", description: "Made since." } });
      await p.event("tree");
    }
    check(p.q("ds-page").hidden === false, "Page details are not shown");
    const want =
      which == 1
        ? { title: "Trip plan", desc: "Where we go, day by day.", icon: true }
        : which == 2
          ? { title: "", desc: "", icon: false }
          : { title: "Later", desc: "Made since.", icon: false };
    check(titleShown() == want.title, `title shown: ${titleShown()}`);
    check(p.q("ds-page-desc").textContent == want.desc, `description shown: ${p.q("ds-page-desc").textContent}`);
    const icon = iconShown();
    check(icon == (want.icon ? `/d/${p.docId}/doc/logo.png` : null), `icon shown: ${icon}`);
    check(want.icon || tab().querySelectorAll("span.ds-page-icon").length == 1, "a page with no icon shows the empty one");

    // Edit: the panel closes, and that page's details open with what the tree says.
    p.inst.toggle(true);
    p.q("ds-page-edit").click();
    check(!p.inst.isOpen() && p.toggles.at(-1) === false, "Edit left the panel open");
    const dialog = p.env.doc.getElementById("erga-page-head");
    check(!!dialog && dialog.open, "Edit opened no page details");
    if (!dialog) return;
    const field = (f: string) => dialog.querySelector(`#ph-${f}`)!;
    check(dialog.querySelector(".ph-file")!.textContent == shownPath, `details of ${dialog.querySelector(".ph-file")!.textContent}`);
    check(field("title").value == (which == 3 ? "Later" : ""), `title field: ${field("title").value}`);
    check(field("description").value == want.desc, `description field: ${field("description").value}`);
    check(field("icon").value == (want.icon ? "logo.png" : ""), `icon field: ${field("icon").value}`);
    check(
      dialog.querySelector(".ph-tab-title")!.textContent == want.title,
      `tab preview: ${dialog.querySelector(".ph-tab-title")!.textContent}`
    );
    const preview = dialog.querySelector(".ph-icon img")?.getAttribute("src") ?? null;
    check(want.icon ? preview == icon : preview == null, `icon preview: ${preview}`);
    // The pictures it offers: the document's picture files, and nothing else of the tree.
    const offered = dialog.querySelectorAll("#ph-images option").map((o) => o.value);
    check(offered.join() == "logo.png,pics/Shot.JPG", `pictures offered: ${offered.join()}`);
    check(
      field("title").disabled == !doc.canEdit,
      `someone who ${doc.canEdit ? "may" : "may not"} edit: title field locked=${field("title").disabled}`
    );
    if (!doc.canEdit) return;

    // Save: the panel shows the page's new details before the document is read again, and reads it again.
    const lsBefore = p.sent.filter((s) => s.name == "ls").length;
    lsHeld = gate();
    field("title").value = "Day one";
    field("title").dispatch("input");
    dialog.querySelector("form")!.dispatch("submit");
    await flush();
    const saved = p.sent.find((s) => s.name == "set_head");
    check(
      JSON.stringify(saved?.body) == JSON.stringify({ document: "this", path: shownPath, title: "Day one" }),
      `saved: ${JSON.stringify(saved?.body)}`
    );
    check(titleShown() == "Day one", `title after Save: ${titleShown()}`);
    check(p.sent.filter((s) => s.name == "ls").length == lsBefore + 1, "Save did not read the document again");
    check(p.env.doc.getElementById("erga-page-head") == null, "the page details stayed open after Save");
    lsHeld.release();
    lsHeld = null;
    await flush();
    check(titleShown() == "Day one", `title after the read: ${titleShown()}`);
  } finally {
    p.env.restore();
  }
}
