// The Access page's script (/admin/access, server/admin/access.ts): the group rules (add one, remove one), and
// everyone else: Anyone can sign in (OAuth servers), and whether users can share publicly. Each switch saves as it
// changes, with no Save button (client/common/autosave.ts): the save mark left of the buttons' bar says how far it is;
// refused, the value stays, with the server's reason under it. A change that would stop the usernames rule that is set
// (the Sign-in page) asks first (proceeds).

import type { ToolArgs } from "../../contracts/tools/index";
import { proceeds, runTool, say } from "../common/admin-post";
import { saveMark } from "../common/admin-save";
import { autosave } from "../common/autosave";
import { liveList, refresh } from "../common/live-rows";

export default function adminAccess(): void {
  const mark = saveMark();
  const publicHint = document.getElementById("public-hint")!;
  const everyone = document.querySelector<HTMLElement>("section.everyone ol")!;
  /** Open sign-in switch (its row comes again when it changes elsewhere). */
  const wireAnyone = (li: HTMLElement) => {
    const box = li.querySelector<HTMLInputElement>("input")!;
    const state = li.querySelector(".state");
    const shown = () => {
      if (state) state.textContent = box.checked ? "On" : "Off";
    };
    mark.set("access:anyone", "saved");
    const auto = autosave({
      mark,
      key: "access:anyone",
      label: "Anyone can sign in",
      row: li,
      read: () => String(box.checked),
      saved: String(box.checked),
      async save(value) {
        if (await proceeds((proceed) => runTool("set_access", { action: "anyone", on: value == "true", ...proceed }))) return;
        // Cancel: the switch goes back. A refused save whose field shows the saved value is no failure (autosave).
        box.checked = auto.saved == "true";
        shown();
        auto.changed(true);
        throw new Error("");
      },
      ended(why) {
        say(publicHint, why ?? "", !!why);
        box.toggleAttribute("aria-invalid", !!why);
      },
    });
    box.addEventListener("change", () => {
      shown();
      auto.changed(true);
    });
  };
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
    publicBox.addEventListener("change", () => {
      const prompt = publicBox.dataset.gated
        ? "Let users share by link? Documents already shared with anyone who can sign in to this server, with the link will open again."
        : "Let users share content publicly? Documents already shared with anyone with the link will open again, for people who aren't signed in too.";
      if (publicBox.checked && auto.saved == "false" && !confirm(prompt)) publicBox.checked = false;
      shown();
      auto.changed(true);
    });
  };
  const rulesHint = document.getElementById("rules-hint")!,
    // There only where the server's sign-in gives groups.
    ruleForm = document.querySelector<HTMLFormElement>("form.add-rule");
  const field = (name: string) => ruleForm!.elements.namedItem(name) as HTMLInputElement;
  ruleForm?.querySelector<HTMLSelectElement>('select[name="kind"]')?.addEventListener("change", () => {
    const kind = field("kind") as unknown as HTMLSelectElement;
    field("value").placeholder = kind.selectedOptions[0]?.dataset.placeholder ?? "";
    field("value").setAttribute("list", "suggest-" + kind.value);
  });
  ruleForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    say(rulesHint, "Adding…");
    try {
      const rule = await proceeds((proceed) =>
        runTool("set_access", {
          action: "add",
          kind: field("kind").value as ToolArgs<"set_access">["kind"],
          value: field("value").value.trim(),
          ...proceed,
        })
      );
      say(rulesHint, "");
      if (!rule || !("kind" in rule)) return;
      field("value").value = "";
      refresh(`rule:${rule.kind}:${rule.value}`);
    } catch (err) {
      say(rulesHint, (err as Error).message, true);
    }
  });
  /** A rule's row: Remove. */
  function wire(li: HTMLElement) {
    li.querySelector(".remove-rule")?.addEventListener("click", async () => {
      if (!confirm("Remove this rule? The people only it lets in can't sign in any more.")) return;
      try {
        if (!(await proceeds((proceed) => runTool("set_access", { action: "remove", id: Number(li.dataset.id), ...proceed })))) return;
        refresh(li.dataset.live!);
      } catch (err) {
        say(rulesHint, (err as Error).message, true);
      }
    });
  }
  const rules = document.querySelector<HTMLElement>("ol.rules")!;
  for (const li of rules.querySelectorAll<HTMLElement>(":scope > li")) wire(li);
  /** A row of Everyone else: Anyone can sign in, or Public sharing. */
  const wireSetting = (li: HTMLElement) => (li.dataset.live == "setting:anyone_sign_in" ? wireAnyone(li) : wirePublic(li));
  for (const li of everyone.querySelectorAll<HTMLElement>(":scope > [data-live]")) wireSetting(li);
  // Changes made elsewhere (another admin, an agent) show here as they're made (client/common/live-rows.ts).
  const signal = window.ergaView?.signal;
  liveList(rules, { wire }, signal);
  liveList(everyone, { wire: wireSetting }, signal);
}
