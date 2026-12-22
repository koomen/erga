// Histories of the Document settings panel for its oracle (./pages-versions.ts): Restore and its Undo, what the panel
// says when a read or a change fails, the popover itself (the gear, Escape, a press outside, the channel's events,
// Publish), and Sharing (the owner's switch). Each runs the real panel on a fake page with a fake server (./pages-settings-panel.ts). It defines no oracle.

import { RECENT } from "../../../client/pages/versions.ts";
import { EDITORS_READ_VERSIONS } from "../../../document/model/content.ts";
import { timeAgo } from "../../../shared/time.ts";
import { BASE_NOW, type El, flush } from "./admin-dom-harness.ts";
import { type Answer, type Check, FakeDoc, gate, mountPanel, type Panel } from "./pages-settings-panel.ts";
import { makePub } from "./pages-settings.ts";

type Body = Record<string, unknown>;
type Key = "read" | "versions" | "older" | "around" | "ls" | "restore_version";

/** A fake server that a history can make slow or unwilling: each for the next request of one kind only. */
function script(doc: FakeDoc) {
  const holds = new Map<string, ReturnType<typeof gate>>();
  const answers = new Map<string, Answer>();
  /** A read of the versions: the list ("versions"), the ten before one ("older"), the five around the published one. */
  const keyOf = (name: string, body: Body) =>
    name == "versions" && typeof body.before == "string" ? (body.limit == 5 ? "around" : "older") : name;
  return {
    /** The answer is what the document is when the request arrives; a held one leaves when it is released. */
    server: async (name: string, body: Body): Promise<Answer> => {
      const key = keyOf(name, body);
      const held = holds.get(key);
      holds.delete(key);
      const a = answers.get(key) ?? doc.answer(name, body);
      answers.delete(key);
      if (held) await held.wait;
      return a;
    },
    hold(key: Key) {
      const g = gate();
      holds.set(key, g);
      return g;
    },
    refuse: (key: Key, error: string, status = 400) => void answers.set(key, { error, status }),
    answer: (key: Key, result: unknown) => void answers.set(key, { result }),
  };
}
const count = (p: Panel, key: Key) =>
  p.sent.filter((s) =>
    key == "older"
      ? s.name == "versions" && s.body.before != null && s.body.limit != 5
      : key == "around"
        ? s.name == "versions" && s.body.limit == 5
        : s.name == key && s.body.before == null
  ).length;
const BUSY = "The server is busy.";

/**
 * Restore and Undo. Restore sends that version; while it runs only its row says so and no second one starts; then the
 * new current version heads the list and "Restored vN. Undo" shows for 10 seconds; Undo restores the version from just
 * before, and offers no Undo of its own; a refusal is said under the list, with the version's number.
 */
export async function restoreScene(h: { startTotal: number; olderPresses: number; refreshesBefore: number }, check: Check): Promise<void> {
  const T = h.startTotal;
  const doc = new FakeDoc(T);
  doc.pending = h.refreshesBefore % 2 == 1;
  doc.described.set(T - 1, null);
  doc.authors.set(T - 2, ["Ada", "Bo"]);
  const s = script(doc);
  const p = await mountPanel(s.server);
  try {
    const row = (n: number) => p.q("ds-list").querySelector(`li[data-n="${n}"]`);
    const button = (n: number) => row(n)?.querySelector("[data-restore]") ?? null;
    const note = () => (p.q("ds-restored").hidden ? null : p.q("ds-restored").querySelector("span")!.textContent);
    const error = () => p.q("ds-hist-error").textContent;
    const restores = () => p.sent.filter((x) => x.name == "restore_version").map((x) => x.body.version);
    p.inst.toggle(true);

    // A row: the description (a placeholder until the model wrote one), when and who; Restore on all but the current one.
    check(row(T - 1)?.querySelector(".ds-desc-none")?.textContent == "Describing the changes…", "a version not described yet");
    check(row(T - 2)?.querySelector(".ds-desc")?.textContent == `Change ${T - 2}`, "a version's description");
    const when = timeAgo(Date.parse(doc.version(T - 2).at), p.env.clock.now());
    check(
      row(T - 2)?.querySelector(".ds-meta")?.textContent == `${when} · Ada, Bo`,
      `when and who: ${row(T - 2)?.querySelector(".ds-meta")?.textContent}`
    );
    // The first read comes in last. Never put its words under the second version's label.
    const get = (n: number) => row(n)?.querySelector("[data-passage]");
    check(!get(T), "Get text offered on current version");
    const readFirst = s.hold("read");
    s.answer("read", [{ type: "text", text: "<body><p>First choice</p></body>" }]);
    get(T - 1)!.click();
    s.answer("read", [{ type: "text", text: "<body><p>Second choice</p></body>" }]);
    get(T - 2)!.click();
    await flush();
    const words = () => p.q("ds-words").value;
    const reads = p.sent.filter((r) => r.name === "read").map((r) => r.body);
    check(
      reads.length === 2 && reads.every((r, i) => r.version === "v" + (T - 1 - i) && r.path === "index.html" && r.selector === "body"),
      "read the chosen page and version"
    );
    check(words() === "Second choice", "the newer choice did not load");
    readFirst.release();
    await flush();
    check(words() === "Second choice", "a late answer changed the chosen words");
    p.inst.toggle(false);
    check(p.q("ds-passage").hidden && words() === "", "closing Versions left earlier words on the page");
    p.inst.toggle(true);
    check(button(T) == null && button(T - 1) != null, "Restore is on every version but the current one");
    check(p.q("ds-total").textContent == `${T} in all`, `total: ${p.q("ds-total").textContent}`);
    row(T - 1)!
      .querySelector(".ds-desc")!
      .click();
    check(restores().length == 0 && note() == null, "a click on a row, not on Restore, restored it");

    // Restore, slow: only its row says "Restoring…", and a second Restore waits for the first.
    const target = T - h.olderPresses;
    let answer = s.hold("restore_version");
    button(target)!.click();
    await flush();
    check(button(target)!.textContent == "Restoring…" && button(target)!.classList.contains("busy"), "the row restored doesn't say so");
    check(button(target - 1)!.textContent == "Restore" && !button(target - 1)!.classList.contains("busy"), "another row says Restoring");
    button(target - 1)!.click();
    await flush();
    check(restores().join() == `v${target}`, `sent while one runs: ${restores().join()}`);
    let read = s.hold("versions");
    answer.release();
    await flush();
    const first = doc.total;
    check(p.listed()[0] == first && p.listed().length == RECENT, `after Restore, before the list is read: ${p.listed().join()}`);
    check(note() == `Restored v${target}.`, `note: ${note()}`);
    check(p.q("ds-list").querySelector("li")!.scrolledIntoView > 0, "the new current version is not brought into view");
    check(button(target)?.textContent == "Restore" && error() == "", "the row still says Restoring, or an error shows");
    read.release();
    await flush();
    check(p.listed()[0] == first && p.listed()[1] == first - 1, `after the list is read: ${p.listed().join()}`);

    // The note stays 10 seconds.
    await p.env.clock.advance(9_900);
    check(note() == `Restored v${target}.`, "the note went before 10 seconds");
    await p.env.clock.advance(200);
    check(note() == null, "the note stayed after 10 seconds");

    // Undo: the version from just before the restore (the one it cut, where there were edits), and no Undo of that.
    doc.pending = h.refreshesBefore % 2 == 1;
    button(target)!.click();
    await flush();
    const second = doc.total;
    check(note() == `Restored v${target}.`, `note of the second: ${note()}`);
    p.q("ds-undo").click();
    await flush();
    check(restores().at(-1) == `v${second - 1}`, `Undo restored ${restores().at(-1)}, the restore made v${second}`);
    check(note() == null && p.listed()[0] == doc.total, `after Undo: note ${note()}, list ${p.listed()[0]}`);

    // A restore that made no new version offers no Undo.
    s.answer("restore_version", { current: doc.version(doc.total) });
    button(target)!.click();
    await flush();
    check(note() == null && error() == "", `a restore that made no version: note ${note()}, error ${error()}`);

    // Refused: said under the list with the version's number, the row is as before, and the next Restore runs.
    s.refuse("restore_version", "That version is gone.", 404);
    button(target)!.click();
    await flush();
    check(error() == `Couldn't restore version ${target}: That version is gone.`, `refused: ${error()}`);
    check(note() == null && button(target)?.textContent == "Restore", "a refused Restore left its row busy, or a note");

    // The channel's event can come before the answer: the list has the new version one time, and the total is right.
    answer = s.hold("restore_version");
    button(target)!.click();
    await flush();
    await p.event("versions");
    check(p.listed()[0] == doc.total, `the event's read: ${p.listed()[0]}`);
    read = s.hold("versions");
    answer.release();
    await flush();
    check(error() == "" && p.q("ds-total").textContent == `${doc.total} in all`, `total after both: ${p.q("ds-total").textContent}`);
    check(p.listed()[0] == doc.total && p.listed()[1] == doc.total - 1, `list after both: ${p.listed().slice(0, 3).join()}`);
    read.release();
    await flush();

    // Undo refused before the list is read again (the version it restores is not in the list yet): still said in words.
    doc.pending = true;
    read = s.hold("versions");
    button(target)!.click();
    await flush();
    s.refuse("restore_version", "Not now.");
    p.q("ds-undo").click();
    await flush();
    check(
      error().startsWith("Couldn't restore version") && error().endsWith(": Not now.") && !error().includes("undefined"),
      `Undo refused: ${error()}`
    );
    read.release();
    await flush();
  } finally {
    p.env.restore();
  }
}

/**
 * What the panel says when a read fails, where it failed: the list's first read, a refresh (the list stays, and it
 * says it may be old), Show older versions, the read around a published version, and a read the person may no longer
 * make (the list goes). And a late answer never writes over a newer one.
 */
export async function errorsScene(h: { startTotal: number }, check: Check): Promise<void> {
  const T = h.startTotal;
  const doc = new FakeDoc(T);
  const s = script(doc);
  const first = s.hold("versions");
  const p = await mountPanel(s.server);
  try {
    const error = () => p.q("ds-hist-error").textContent;
    const older = () => p.q("ds-older");
    const top = (n: number) => Array.from({ length: n }, (_, i) => doc.total - i);
    // Opened before the first answer: a placeholder and no error, and it asks again.
    const second = s.hold("versions");
    s.refuse("versions", BUSY, 503);
    p.inst.toggle(true);
    await flush();
    check(
      p.q("ds-list").querySelectorAll("li[aria-hidden] .ds-skel").length > 0 && error() == "",
      "no placeholder before the list is read"
    );
    check(p.q("ds-total").textContent == "" && p.q("ds-foot").hidden, "a total or a footer before the list is read");
    second.release();
    await flush();
    check(error() == `Couldn't load the versions: ${BUSY}`, `first read failed: ${error()}`);
    check(p.q("ds-list").querySelectorAll("li").length == 0 && p.q("ds-foot").hidden, "a failed read leaves rows or a footer");
    first.release();
    await flush();

    // Opening it reads them again when there are none; with them read, it asks nothing and shows no error.
    p.inst.toggle(false);
    p.inst.toggle(true);
    await flush();
    check(p.listed().join() == top(RECENT).join(), `read again as it opens: ${p.listed().join()}`);
    check(count(p, "versions") == 3, `reads of the list: ${count(p, "versions")}`);
    p.inst.toggle(false);
    p.inst.toggle(true);
    await flush();
    check(count(p, "versions") == 3 && error() == "", `opening it with the list read: ${count(p, "versions")} reads, ${error()}`);

    // A refresh fails: the list stays, and says it may be old. Also one that failed while it was closed.
    doc.total++;
    s.refuse("versions", BUSY, 503);
    await p.event("versions");
    check(p.listed()[0] == doc.total - 1 && p.listed().length == RECENT, "a failed refresh changed the list");
    check(error() == `Couldn't refresh the versions: ${BUSY}`, `refresh failed: ${error()}`);
    p.inst.toggle(false);
    s.refuse("versions", "Still busy.", 503);
    await p.event("versions");
    p.inst.toggle(true);
    check(error() == "Couldn't refresh the versions: Still busy.", `failed while closed: ${error()}`);
    await p.event("versions");
    check(p.listed()[0] == doc.total, `the next refresh: ${p.listed()[0]}`);
    p.inst.toggle(false);
    p.inst.toggle(true);
    check(error() == "", `opened after a good refresh: ${error()}`);

    // An answer that comes after a newer one changes nothing: a read of before, and a failure of before.
    let late = s.hold("versions");
    await p.event("versions");
    doc.total += 2;
    await p.event("versions");
    late.release();
    await flush();
    check(p.listed().join() == top(RECENT).join(), `a late answer wrote over a newer one: ${p.listed().join()}`);
    late = s.hold("versions");
    s.refuse("versions", "Late failure.");
    await p.event("versions");
    doc.total++;
    await p.event("versions");
    late.release();
    await flush();
    check(p.listed()[0] == doc.total && error() == "", `a late failure shows: ${error()}`);
    const name = () => p.q("ds-pub-name").textContent;
    const lateLs = s.hold("ls");
    await p.event("tree");
    doc.pub = { ...doc.pub!, domain: "docs.example.com" };
    await p.event("tree");
    lateLs.release();
    await flush();
    check(name() == "docs.example.com", `a late read of the document wrote over a newer one: ${name()}`);

    // Show older versions, slow and then refused: it says Loading, takes no second press, and says why under the list.
    let more = s.hold("older");
    s.refuse("older", BUSY, 503);
    older().click();
    await flush();
    check(
      older().textContent == "Loading…" && older().getAttribute("aria-disabled") == "true",
      `while older ones load: ${older().textContent}`
    );
    older().click();
    await flush();
    check(count(p, "older") == 1, `Show older versions asked ${count(p, "older")} times`);
    more.release();
    await flush();
    check(error() == `Couldn't load older versions: ${BUSY}`, `older refused: ${error()}`);
    check(older().textContent == "Show older versions" && older().getAttribute("aria-disabled") == null, "the button stayed Loading");
    check(p.listed().join() == top(RECENT).join(), "a refused Show older versions changed the list");

    // The published version moves apart while older ones load: they are of the view from before, and are not added.
    more = s.hold("older");
    older().click();
    await flush();
    doc.pub = { ...doc.pub!, version: 3 };
    await p.event("publishing");
    more.release();
    await flush();
    check(p.listed().join() == [...top(5), 5, 4, 3, 2, 1].join(), `older ones of the view before: ${p.listed().join()}`);
    const live = p
      .q("ds-list")
      .querySelectorAll("li[data-n]")
      .filter((li) => !!li.querySelector(".ds-tag.live"));
    check(live.map((li) => li.dataset.n).join() == "3", `rows marked Published: ${live.map((li) => li.dataset.n).join()}`);

    // The read around a published version is refused: said under the list, which shows the latest five.
    s.refuse("around", BUSY, 503);
    doc.pub = { ...doc.pub!, version: 8 };
    await p.event("publishing");
    check(error() == `Couldn't load the published version: ${BUSY}`, `around refused: ${error()}`);
    check(p.listed().join() == top(5).join(), `list when the read around is refused: ${p.listed().join()}`);

    // A document with one version: no total, no Restore, nothing older.
    const before = doc.total;
    doc.total = 1;
    doc.pub = { ...doc.pub!, version: null };
    await p.event("publishing");
    await p.event("versions");
    check(p.listed().join() == "1" && p.q("ds-total").textContent == "" && p.q("ds-foot").hidden, `one version: ${p.listed().join()}`);
    check(p.q("ds-list").querySelector("[data-restore]") == null, "the only version has Restore");
    doc.total = before;
    await p.event("versions");

    // The person may no longer read them: the list goes, it says why, and the focus stays where it was in the panel.
    const edit: El = p.q("ds-page-edit");
    edit.focus();
    s.refuse("versions", EDITORS_READ_VERSIONS, 403);
    await p.event("versions");
    check(
      p.listed().length == 0 && error() == `Couldn't load the versions: ${EDITORS_READ_VERSIONS}`,
      `no longer theirs to read: ${error()}`
    );
    check(p.env.doc.activeElement === edit, "the focus left the control it was on");
  } finally {
    p.env.restore();
  }
}

/**
 * The popover: a dialog named by its heading, under the gear. The gear's hover or focus reads behind it, at most every
 * 2 seconds and never while it is open; Escape closes the publishing menu first, then the popover, and gives the gear
 * the focus; a press outside closes it; the channel's three events refresh it, a burst as one; Publish moves the
 * Published mark at once and reads the document again.
 */
export async function popoverScene(h: { startTotal: number; refreshesAfter: number }, check: Check): Promise<void> {
  const T = h.startTotal;
  const doc = new FakeDoc(T);
  const published = new Date(BASE_NOW - 3 * 86_400_000);
  doc.pub = makePub({
    domain: "erga.example.com",
    canPublish: false,
    version: T - 2,
    at: published.toISOString(),
    state: "published",
    serving: true,
  });
  const right = 300 + 50 * h.refreshesAfter;
  const s = script(doc);
  const p = await mountPanel(s.server, (_env, gear) => {
    gear.rect = { ...gear.rect, right };
  });
  try {
    const { inst, pop, anchor, env } = p;
    const reads = () => `${count(p, "versions")} ${count(p, "ls")}`;
    const tips = (id: string) => `${p.q(id).getAttribute("data-tip")}|${p.q(id).getAttribute("aria-description")}`;
    const edge = () => pop.style.getPropertyValue("--ds-right");
    const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const status = () =>
      p
        .q("ds-status")
        .querySelectorAll("span")
        .map((x) => x.textContent);
    const live = () =>
      p
        .q("ds-list")
        .querySelectorAll("li[data-n]")
        .filter((li) => !!li.querySelector(".ds-tag.live"))
        .map((li) => li.dataset.n)
        .join();

    check(
      pop.hidden && !inst.isOpen() && inst.escape() === false && p.toggles.length == 0,
      "it is open, or Escape did something, before a click"
    );
    const heading = env.doc.getElementById(pop.getAttribute("aria-labelledby") ?? "none");
    check(pop.getAttribute("role") == "dialog" && heading?.textContent == "Document settings", "it is not a dialog named by its heading");
    // A hover tip says the same to a screen reader, and goes when its reason does.
    const llmTip = p.q("ds-llm").getAttribute("data-tip");
    check(!!llmTip && tips("ds-llm") == `${llmTip}|${llmTip}`, `the Document LLM API's tip: ${tips("ds-llm")}`);
    const whyNot = p.q("ds-pub-domain").getAttribute("data-tip");
    check(!!whyNot && tips("ds-pub-domain") == `${whyNot}|${whyNot}`, `someone who can't publish: ${tips("ds-pub-domain")}`);
    // The publish's time: with its date when it isn't today's.
    const day = published.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    check(status().includes(`Published ${day}, ${time(published)}`), `a publish of three days ago: ${status().join(" / ")}`);
    check(live() == String(T - 2), `rows marked Published: ${live()}`);

    // The gear: the pointer or the focus on it reads behind, at most every 2 seconds.
    check(reads() == "1 1", `reads as it mounts: ${reads()}`);
    anchor.dispatch("pointerenter");
    await flush();
    check(reads() == "2 2", `reads at the first hover: ${reads()}`);
    anchor.dispatch("pointerenter");
    await flush();
    check(reads() == "2 2", `reads at a hover right after: ${reads()}`);
    await env.clock.advance(2000);
    anchor.dispatch("focus");
    await flush();
    check(reads() == "3 3", `reads at a focus 2 seconds later: ${reads()}`);

    // It opens under the gear, takes the focus, and tells the host one time.
    inst.toggle();
    check(inst.isOpen() && !pop.hidden && p.toggles.join() == "true", `opened: told ${p.toggles.join()}`);
    check(
      anchor.getAttribute("aria-expanded") == "true" && env.doc.activeElement === pop,
      "the gear doesn't say it is open, or the focus is elsewhere"
    );
    check(edge() == `${Math.max(12, 1024 - right - 4)}px`, `its right edge under a gear that ends at ${right}: ${edge()}`);
    inst.toggle(true);
    check(p.toggles.join() == "true", `opened when open: told ${p.toggles.join()}`);
    await env.clock.advance(5000);
    anchor.dispatch("pointerenter");
    await flush();
    check(reads() == "3 3", `reads at a hover while it is open: ${reads()}`);
    anchor.rect = { ...anchor.rect, right: 1020 };
    env.winEl.dispatch("resize");
    check(edge() == "12px", `after the window's resize, the gear at its edge: ${edge()}`);

    // The channel's events: only its three kinds, and a burst is one read.
    inst.event("presence");
    await env.clock.advance(150);
    check(reads() == "3 3", `reads after an event of another kind: ${reads()}`);
    inst.event("versions");
    inst.event("versions");
    await env.clock.advance(150);
    check(reads() == "4 3", `reads after two "versions": ${reads()}`);
    doc.pub = { ...doc.pub!, canPublish: true };
    inst.event("tree");
    inst.event("publishing");
    await env.clock.advance(150);
    check(reads() == "4 4", `reads after "tree" and "publishing": ${reads()}`);
    check(tips("ds-pub-domain") == "null|null", `someone who can publish: ${tips("ds-pub-domain")}`);

    // Publish, for a document newer than its live site: the Published mark moves at once, and the document is read again.
    const button = p.q("ds-publish");
    check(button.classList.contains("newer"), "Publish doesn't show that the document is newer than the live site");
    const reading = s.hold("ls");
    button.click();
    await flush();
    check(JSON.stringify(p.sent.find((x) => x.name == "publish_document")?.body) == '{"document":"this"}', "Publish sent something else");
    check(live() == String(T) && !button.classList.contains("newer"), `after Publish: marked ${live()}`);
    check(status().includes(`Published ${time(new Date(Date.now()))}`), `a publish of now: ${status().join(" / ")}`);
    check(reads() == "4 5", `reads after Publish: ${reads()}`);
    reading.release();
    await flush();

    // Escape: first the publishing menu, then the popover, and the gear has the focus.
    p.q("ds-pub-domain").click();
    check(!p.q("ds-pub-menu").hidden, "the publishing menu didn't open");
    check(
      inst.escape() === true && inst.isOpen() && p.q("ds-pub-menu").hidden,
      "Escape with the menu open closed more, or less, than the menu"
    );
    check(inst.escape() === true && !inst.isOpen() && pop.hidden, "Escape left the popover open");
    check(
      env.doc.activeElement === anchor && anchor.getAttribute("aria-expanded") == "false",
      "after Escape the gear has no focus, or says open"
    );
    check(p.toggles.join() == "true,false" && inst.escape() === false, `Escape: told ${p.toggles.join()}`);

    // A press outside closes it, also on something that keeps its presses to itself; one inside, or on the gear, doesn't.
    inst.toggle(true);
    p.q("ds-title").bubble("pointerdown");
    anchor.bubble("pointerdown");
    check(inst.isOpen(), "a press inside it, or on the gear, closed it");
    const outside = env.doc.createElement("div");
    outside.addEventListener("pointerdown", (e) => e.stopPropagation());
    env.body.append(outside);
    outside.bubble("pointerdown");
    check(!inst.isOpen() && p.toggles.join() == "true,false,true,false", `a press outside: told ${p.toggles.join()}`);
    outside.bubble("pointerdown");
    check(p.toggles.length == 4, "a press outside told the host of a popover that was closed");
    // Closed with the gear: the focus stays on the gear.
    inst.toggle(true);
    anchor.focus();
    inst.toggle(false);
    check(env.doc.activeElement === anchor && !inst.isOpen(), "closing it moved the focus");
  } finally {
    p.env.restore();
  }
}

/**
 * Advanced, Template. Nothing is asked while its row is closed. As the row opens, the panel asks
 * whether the document is the person's template; the box sends that one change, is off while it is on its way, and
 * shows the server's answer; a refusal is said under it, and the box stays as it was. The popover opened again with
 * the row open asks again.
 */
export async function templateScene(h: { startTotal: number }, check: Check): Promise<void> {
  const doc = new FakeDoc(h.startTotal);
  let template = false,
    standard = false,
    may = false,
    refuse = false,
    held: ReturnType<typeof gate> | null = null;
  const p = await mountPanel(async (name, body) => {
    if (name != "template_document") return doc.answer(name, body);
    held = gate();
    await held.wait;
    if (refuse) return { error: "You can't open that document.", status: 403 };
    if (typeof body.make_template == "boolean") template = body.make_template;
    if (typeof body.standard == "boolean") standard = body.standard;
    return { result: { is_template: template, standard, may_standard: may, document: {} } };
  });
  try {
    const box = p.q("ds-template-on");
    const more = p.q("ds-adv-more");
    const seen = () => [box.checked, box.disabled, p.q("ds-template-error").textContent];
    const same = (label: string, want: unknown[]) =>
      check(JSON.stringify(seen()) == JSON.stringify(want), `${label}: ${JSON.stringify(seen())}, not ${JSON.stringify(want)}`);
    /** One act of the person: what it asks of template_document, the box off while the answer is on its way. */
    const asked = async (act: () => void) => {
      const from = p.sent.length;
      act();
      await flush();
      check(box.disabled === true, "the box is not off while the server's answer is on its way");
      (held as ReturnType<typeof gate> | null)?.release();
      await flush();
      return JSON.stringify(
        p.sent
          .slice(from)
          .filter((s) => s.name == "template_document")
          .map((s) => s.body)
      );
    };
    p.inst.toggle(true);
    await flush();
    check(!p.sent.some((s) => s.name == "template_document"), "the panel asked about the template while Advanced was closed");
    const first = await asked(() => {
      more.setAttribute("open", "");
      more.dispatch("toggle");
    });
    check(first == JSON.stringify([{ document: "this" }]), `Advanced opened: asked ${first}`);
    same("no template, as the server answered", [false, false, ""]);
    const sent = await asked(() => {
      box.checked = true;
      box.dispatch("change");
    });
    check(sent == JSON.stringify([{ document: "this", make_template: true }]), `the tick sent ${sent}`);
    same("ticked, as the server answered", [true, false, ""]);
    refuse = true;
    await asked(() => {
      box.checked = false;
      box.dispatch("change");
    });
    same("a refusal is said, and the box is as it was", [true, false, "Couldn't change it: You can't open that document."]);
    // Taken off elsewhere (an agent): the popover opened again, its row still open, asks again.
    refuse = false;
    template = false;
    p.inst.toggle(false);
    const again = await asked(() => p.inst.toggle(true));
    check(again == JSON.stringify([{ document: "this" }]), `the popover opened again: asked ${again}`);
    same("what the server has now, and the refusal's line is gone", [false, false, ""]);
    // The standard templates' box: only for who may change the list (the server's answer says). A tick asks first, and
    // sends nothing; Cancel takes the tick back; "Add for everyone" sends it. Taking it off asks nothing.
    const std = p.q("ds-standard-on");
    const part = () => [p.q("ds-standard").hidden, std.checked, p.q("ds-standard-tag").hidden, p.q("ds-standard-ask").hidden];
    const parts = (label: string, want: unknown[]) =>
      check(JSON.stringify(part()) == JSON.stringify(want), `${label}: ${JSON.stringify(part())}, not ${JSON.stringify(want)}`);
    parts("someone who may not change the standard list has no box for it", [true, false, false, true]);
    may = true;
    p.inst.toggle(false);
    await asked(() => p.inst.toggle(true));
    parts("an admin who may share the document has the box", [false, false, false, true]);
    const tick = (on: boolean) => {
      std.checked = on;
      std.dispatch("change");
    };
    const quiet = async (label: string, act: () => void, want: unknown[]) => {
      const from = p.sent.length;
      act();
      await flush();
      check(p.sent.length == from, `${label}: it asked the server`);
      parts(label, want);
    };
    await quiet("a tick asks first", () => tick(true), [false, true, false, false]);
    await quiet("Cancel takes the tick back", () => p.q("ds-standard-cancel").dispatch("click"), [false, false, false, true]);
    await quiet("a tick asks again", () => tick(true), [false, true, false, false]);
    await quiet("the tick taken back closes the question", () => tick(false), [false, false, false, true]);
    tick(true);
    const added = await asked(() => p.q("ds-standard-add").dispatch("click"));
    check(added == JSON.stringify([{ document: "this", standard: true }]), `Add for everyone sent ${added}`);
    parts("added: ticked, the question gone", [false, true, true, true]);
    refuse = true;
    await asked(() => tick(false));
    parts("a refusal leaves the box ticked", [false, true, true, true]);
    check(p.q("ds-template-error").textContent == "Couldn't change it: You can't open that document.", "the refusal is not said");
    refuse = false;
    const off = await asked(() => tick(false));
    check(off == JSON.stringify([{ document: "this", standard: false }]), `the tick taken off sent ${off}`);
    parts("off the list", [false, false, false, true]);
    // The row closed asks nothing.
    const before = p.sent.length;
    more.removeAttribute("open");
    more.dispatch("toggle");
    await flush();
    check(p.sent.length == before, "closing Advanced asked the server");
  } finally {
    p.env.restore();
  }
}

/**
 * Sharing: whether the document's editors may share it, for anyone who may edit it. The owner's switch sends that one
 * change, is off while it is on its way, and shows the server's answer; a refusal is said under it, and it shows what
 * the server has. For anyone else it is off, with a line that says whose it is. The channel's "access" reads it again.
 */
export async function sharingScene(h: { startTotal: number }, check: Check): Promise<void> {
  const doc = new FakeDoc(h.startTotal);
  const api = { enabled: true, on: false, model: "haiku", models: ["haiku"], who: "signed_in", guests: false };
  let editorsShare = true,
    refuse = false,
    held: ReturnType<typeof gate> | null = null;
  const access = () => ({ editorsShare, llmApi: api });
  doc.tree.owner = "ada";
  doc.access = access();
  const p = await mountPanel(async (name, body) => {
    if (name != "share_document") return doc.answer(name, body);
    held = gate();
    await held.wait;
    if (refuse) return { error: "Only the owner can change this.", status: 403 };
    editorsShare = body.editors_share as boolean;
    doc.access = access();
    return { result: doc.access };
  });
  try {
    const box = p.q("ds-editors-share");
    const seen = () => [
      p.q("ds-sharing").hidden,
      box.checked,
      box.disabled,
      p.q("ds-editors-note").hidden,
      p.q("ds-sharing-error").textContent,
    ];
    const same = (label: string, want: unknown[]) =>
      check(JSON.stringify(seen()) == JSON.stringify(want), `${label}: ${JSON.stringify(seen())}, not ${JSON.stringify(want)}`);
    /** The owner turns the switch: what is sent, and that it is off while the answer is on its way. */
    const turn = async () => {
      const from = p.sent.length;
      box.checked = !box.checked;
      box.dispatch("change");
      await flush();
      check(box.disabled === true, "the switch is not off while its change is on its way");
      (held as ReturnType<typeof gate> | null)?.release();
      await flush();
      return p.sent.slice(from).filter((s) => s.name == "share_document");
    };
    p.inst.toggle(true);
    same("the owner's switch, on at the start", [false, true, false, true, ""]);
    const sent = await turn();
    check(
      JSON.stringify(sent) == JSON.stringify([{ name: "share_document", body: { document: "this", editors_share: false } }]),
      `the owner's change sent ${JSON.stringify(sent)}`
    );
    same("off, as the server answered", [false, false, false, true, ""]);
    refuse = true;
    await turn();
    same("a refusal is said, and the switch is as the server has it", [
      false,
      false,
      false,
      true,
      "Couldn't change it: Only the owner can change this.",
    ]);
    refuse = false;
    await turn();
    same("on again, and the refusal's line is gone", [false, true, false, true, ""]);
    refuse = true;
    await turn();
    p.inst.toggle(false);
    p.inst.toggle(true);
    same("opened again, with no refusal from before", [false, true, false, true, ""]);
    // Turned off elsewhere (the Share card, another tab, an agent): the channel says so, and the panel reads it again.
    editorsShare = false;
    doc.access = access();
    await p.event("access");
    same("the channel's access reads it again", [false, false, false, true, ""]);
    // Someone else's document: the switch shows how it is, and is not theirs.
    doc.tree.owner = "bob";
    await p.event("tree");
    same("not the owner's: off, with whose it is", [false, false, true, false, ""]);
    // Someone who may not edit it has no access to read: no section.
    doc.access = null;
    await p.event("tree");
    check(p.q("ds-sharing").hidden === true, "Sharing shows for someone ls answers no access to");
  } finally {
    p.env.restore();
  }
}
