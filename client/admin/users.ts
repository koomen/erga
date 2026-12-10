// The script of the Access page's people (/admin/access, server/admin/users.ts): the listed people (under Sign-in's
// option "Only these people") and the admins, each a list with a form that adds to it; a row has Remove. Each change
// goes to the server, which checks it (admins only, and never the last admin), and the rows show it as it is now: a
// person who stops being an admin goes to the listed people.

import type { ToolArgs } from "../../contracts/tools/index";
import { runTool, say } from "../common/admin-post";
import { liveList, refresh } from "../common/live-rows";
import times from "../inline/times";

export interface UsersConfig {
  /** The signed-in admin's login, in lower case. */
  me: string;
}

export default function adminUsers(c: UsersConfig): void {
  const { me } = c;
  for (const section of document.querySelectorAll<HTMLElement>(".users-section")) {
    const hint = section.querySelector<HTMLElement>(".hint")!,
      addForm = section.querySelector<HTMLFormElement>("form.add-user")!,
      list = section.querySelector<HTMLElement>("ol.users")!;
    const role = addForm.dataset.role as NonNullable<ToolArgs<"set_user">["role"]>;
    const field = <T extends HTMLElement = HTMLInputElement>(name: string) => addForm.elements.namedItem(name) as unknown as T;
    /** An operation on a user or a waiting person; their row, in each list, shows it (theirs is `login` or `person` in args, else in the answer). */
    async function change(args: ToolArgs<"set_user">, saying: string) {
      say(hint, saying);
      try {
        const answer = await runTool("set_user", args);
        say(hint, ("note" in answer && answer.note) || "");
        const login = args.login ?? ("user" in answer ? answer.user?.login : undefined),
          person = args.person ?? ("person" in answer && typeof answer.person == "object" ? answer.person?.person : undefined);
        await refresh(...(login ? [`user:${login}`] : []), ...(person != null ? [`person:${person}`] : []));
        if (args.action == "add") field("handle").value = "";
      } catch (err) {
        say(hint, (err as Error).message, true);
      }
    }
    const provider = field<HTMLSelectElement>("provider");
    provider.addEventListener("change", () => {
      field("handle").placeholder = provider.selectedOptions[0]?.dataset.placeholder ?? "";
    });
    addForm.addEventListener("submit", (e) => {
      e.preventDefault();
      change(
        { action: "add", provider: provider.value as ToolArgs<"set_user">["provider"], handle: field("handle").value.trim(), role },
        "Adding…"
      );
    });
    /** A row's Remove: an invite goes; an admin becomes a listed person; a listed person leaves the list. */
    function wire(li: HTMLElement) {
      const login = li.dataset.login,
        who = li.querySelector(".title")?.textContent ?? "this person";
      li.querySelector(".remove")?.addEventListener("click", () => {
        if (!login) {
          if (confirm(`Remove the invite of ${who}? They have not signed in yet.`))
            change({ action: "remove", person: Number(li.dataset.person) }, "Removing…");
        } else if (role == "admin") {
          if (login != me || confirm("Stop being an admin? You won't see the admin pages any more."))
            change({ action: "role", login, role: "user" }, "Removing…");
        } else if (confirm(`Remove ${who} from the list? While only these people can sign in, they can't any more.`))
          change({ action: "remove", login }, "Removing…");
      });
    }
    for (const li of list.querySelectorAll<HTMLElement>(":scope > li")) wire(li);
    // Changes made elsewhere (another admin, an agent, someone's first sign-in) show here as they're made (client/common/live-rows.ts).
    liveList(list, { wire: (row) => (wire(row), times()) }, window.ergaView?.signal);
  }
}
