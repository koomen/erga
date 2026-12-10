// The Access page's script (/admin/access, server/admin/access.ts): Sign-in, one choice (anyone, only the people of one
// group, only the listed people), with the group's own field under its option; and Sharing: whether users can share
// by link, and whether a share link opens for someone who isn't signed in. Each saves as it changes, with no Save
// button (client/common/autosave.ts): the save mark left of the buttons' bar says how far it is; refused, the value
// stays, with the server's reason under it. A change that would stop the usernames rule that is set (the Sign-in page)
// asks first (proceeds). The Organization name is a setting's row (./settings.ts).

import type { ToolArgs } from "../../contracts/tools/index";
import { proceeds, runTool, say } from "../common/admin-post";
import { saveMark } from "../common/admin-save";
import { autosave } from "../common/autosave";
import { liveList } from "../common/live-rows";

type Rule = NonNullable<ToolArgs<"set_access">["rule"]>;

/**
 * Asks before a switch of Sharing changes (`ok`: its button's words, red where it deletes): true, go on. Meanwhile its
 * row has data-asking, so a change heard from the server waits (client/common/live-rows.ts): a row that came again
 * would take the switch that the question gives the focus back to. (Its own mark: data-unsaved is its save's.)
 */
async function asks(row: HTMLElement, title: string, text: string, ok: string, danger = false): Promise<boolean> {
  const d = Object.assign(document.createElement("dialog"), { className: "proceed links-off" });
  d.setAttribute("aria-labelledby", "links-off-title");
  d.innerHTML = `<h2 id="links-off-title"></h2><p></p><form method="dialog" class="buttons"><button value="" autofocus>Cancel</button><button${danger ? ' class="danger"' : ""} value="ok"></button></form>`;
  d.querySelector("h2")!.textContent = title;
  d.querySelector("p")!.textContent = text;
  d.querySelector("button[value=ok]")!.textContent = ok;
  document.body.append(d);
  row.toggleAttribute("data-asking", true);
  d.showModal();
  await new Promise((closed) => d.addEventListener("close", closed, { once: true }));
  d.remove();
  row.removeAttribute("data-asking");
  return d.returnValue == "ok";
}

/** Asks before link sharing goes off, which deletes every share link: true, turn it off. */
async function linksOff(row: HTMLElement): Promise<boolean> {
  const n = await runTool("people", {}).then(
    (r) => r.shareLinks,
    () => null
  );
  const again = "If turned back on later, users must create new links and reshare.";
  return asks(
    row,
    "Turn off link sharing?",
    n === 0
      ? again
      : `This deletes ${n == null ? "every active share link" : n == 1 ? "the one active share link" : `all ${n} active share links`} immediately. ${again}`,
    "Turn off and delete links",
    true
  );
}

export default function adminAccess(): void {
  const mark = saveMark();
  const signal = window.ergaView?.signal;
  const publicHint = document.getElementById("public-hint")!;
  const everyone = document.querySelector<HTMLElement>("section.everyone ol")!;
  /** The switch for sharing publicly (its row comes again when it changes elsewhere). */
  const wirePublic = (li: HTMLElement) => {
    const publicBox = li.querySelector<HTMLInputElement>("input")!;
    const state = li.querySelector(".state");
    const shown = () => {
      if (state) state.textContent = publicBox.checked ? "On" : "Off";
    };
    mark.set("access:public", "saved");
    const auto = autosave({
      mark,
      key: "access:public",
      label: "Public sharing",
      row: li,
      read: () => String(publicBox.checked),
      saved: String(publicBox.checked),
      save: (value) => runTool("set_access", { action: "public", on: value == "true" }),
      ended(why) {
        say(publicHint, why ?? "", !!why);
        publicBox.toggleAttribute("aria-invalid", !!why);
      },
    });
    publicBox.addEventListener("change", async () => {
      // Off deletes every share link: asked first, in a dialog that says how many (people: shareLinks).
      if (!publicBox.checked && auto.saved == "true") {
        publicBox.checked = true;
        if (!(await linksOff(li))) return;
        publicBox.checked = false;
      }
      shown();
      auto.changed(true);
    });
  };
  /** The switch for reading by a share link signed out (no switch with single sign-on; its row comes again with each change of sharing by link). */
  const wireSignedOut = (li: HTMLElement) => {
    const box = li.querySelector<HTMLInputElement>("input");
    if (!box) return;
    const state = li.querySelector(".state")!;
    mark.set("access:signed-out", "saved");
    const auto = autosave({
      mark,
      key: "access:signed-out",
      label: "Signed-out reading",
      row: li,
      read: () => String(box.checked),
      saved: String(box.checked),
      save: (value) => runTool("set_access", { action: "signed_out", on: value == "true" }),
      ended(why) {
        say(publicHint, why ?? "", !!why);
        box.toggleAttribute("aria-invalid", !!why);
      },
    });
    box.addEventListener("change", async () => {
      if (box.checked && auto.saved == "false") {
        box.checked = false;
        const text = "Existing link-shared documents will become viewable without signing in.";
        if (!(await asks(li, "Allow signed-out reading?", text, "Turn on"))) return;
        box.checked = true;
      }
      state.textContent = box.checked ? "On" : "Off";
      auto.changed(true);
    });
  };
  const wire = (li: HTMLElement) => (li.dataset.live == "setting:public_sharing" ? wirePublic : wireSignedOut)(li);
  for (const li of everyone.querySelectorAll<HTMLElement>(":scope > [data-live]")) wire(li);
  // Changes made elsewhere (another admin, an agent) show here as they're made (client/common/live-rows.ts).
  liveList(everyone, { wire }, signal);

  // Sign-in: the choice (not there with single sign-on, where the provider decides who is in).
  const choices = document.querySelector<HTMLElement>("section.signin .choices");
  if (!choices) return;
  const hint = document.getElementById("signin-hint")!;
  const radios = [...choices.querySelectorAll<HTMLInputElement>('input[name="sign-in"]')];
  const chosen = () => radios.find((r) => r.checked)?.value ?? "";
  /** The server's rule and group as last heard (heard), each until the page shows it or saves its own. */
  const waits: { rule: string | null; group: string | null } = { rule: null, group: null };
  /** The chosen option alone shows what is under it. */
  const show = (rule: string) => {
    for (const r of radios) {
      r.checked = r.value == rule;
      r.closest(".choice")!.classList.toggle("on", r.checked);
    }
  };
  mark.set("access:sign-in", "saved");
  /** Keeps the choice saved, from what the server has (`saved`). */
  const choiceFrom = (saved: string) =>
    autosave({
      mark,
      key: "access:sign-in",
      label: "Who can sign in",
      row: choices,
      read: chosen,
      saved,
      async save(value) {
        if (await proceeds((proceed) => runTool("set_access", { action: "sign_in", rule: value as Rule, ...proceed }))) {
          waits.rule = null;
          return;
        }
        // Cancel: the choice goes back. A refused save whose field shows the saved value is no failure (autosave).
        show(auto.saved);
        auto.changed(true);
        throw new Error("");
      },
      ended: (why) => say(hint, why ?? "", !!why),
    });
  let auto = choiceFrom(chosen());
  for (const r of radios)
    r.addEventListener("change", () => {
      show(r.value);
      auto.changed(true);
      heard();
    });

  // The one group, under its option (there only where the server's sign-in gives groups): it saves as it changes.
  const groupForm = choices.querySelector<HTMLFormElement>("form.add-rule");
  const kind = groupForm?.elements.namedItem("kind") as HTMLSelectElement | undefined,
    value = groupForm?.elements.namedItem("value") as HTMLInputElement | undefined;
  const groupHint = document.getElementById("rules-hint");
  /** The group as the fields have it: its kind and name; no name is no group, of any kind. */
  const read = () => (value!.value.trim() ? `${kind!.value}:${value!.value.trim()}` : ":");
  const kindShown = () => {
    value!.placeholder = kind!.selectedOptions[0]?.dataset.placeholder ?? "";
    value!.setAttribute("list", "suggest-" + kind!.value);
  };
  /** Keeps the group saved, from what the server has (`saved`). */
  const groupFrom = (saved: string) =>
    autosave({
      mark,
      key: "access:group",
      label: "The group",
      row: groupForm!,
      read,
      saved,
      async save(typed) {
        const at = typed.indexOf(":"),
          name = typed.slice(at + 1);
        // (An empty field: no group.)
        const args = {
          action: "group" as const,
          ...(name ? { kind: typed.slice(0, at) as ToolArgs<"set_access">["kind"], value: name } : {}),
        };
        if (await proceeds((proceed) => runTool("set_access", { ...args, ...proceed }))) {
          waits.group = null;
          return;
        }
        throw new Error("The group stays as it was.");
      },
      ended(why) {
        say(groupHint!, why ?? "", !!why);
        value!.toggleAttribute("aria-invalid", !!why);
      },
    });
  let group: ReturnType<typeof autosave> | null = null;
  if (groupForm && kind && value && groupHint) {
    mark.set("access:group", "saved");
    group = groupFrom(read());
    const typed = () => (group!.changed(true), heard());
    // (Another kind with no name yet is no change: the group stays until its name is typed.)
    kind.addEventListener("change", () => (kindShown(), value.value.trim() && typed()));
    value.addEventListener("change", typed);
    groupForm.addEventListener("submit", (e) => (e.preventDefault(), typed()));
    value.addEventListener("blur", () => heard());
  }

  // What another admin, or an agent, set meanwhile: the server's state comes as a hidden row (signInRow), and the
  // choice and the group's field show it. While this page has a change of its own that isn't saved, or the field has
  // the focus, it waits: it shows when the page is back at what was saved (a save of its own takes its place).
  const stateList = document.querySelector<HTMLElement>("ol.signin-state")!;
  function heard(): void {
    if (waits.rule != null && chosen() == auto.saved) {
      if (waits.rule != auto.saved) {
        show(waits.rule);
        auto.stop();
        auto = choiceFrom(waits.rule);
      }
      waits.rule = null;
    }
    if (waits.group != null && group && kind && value && read() == group.saved && document.activeElement != value) {
      if (waits.group != group.saved) {
        const at = waits.group.indexOf(":");
        if (at) kind.value = waits.group.slice(0, at);
        value.value = waits.group.slice(at + 1);
        kindShown();
        group.stop();
        group = groupFrom(read());
      }
      waits.group = null;
    }
  }
  liveList(
    stateList,
    {
      wire(row) {
        const { rule = "", kind: k = "", value: v = "" } = row.dataset;
        waits.rule = rule;
        waits.group = `${v ? k : ""}:${v}`;
        heard();
      },
    },
    signal
  );
}
