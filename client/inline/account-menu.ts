// The account corner's menu (server/pages/account-menu.ts, accountHtml): the script after the corner and its style.
// It opens and closes the menu, and keeps each control's label on the page inside the window.

import { fastClick } from "../common/fast-click";
import { imgFallback } from "../common/img-fallback";
import { installQuickSearch, quickLink } from "../common/quick-search";
import { keepTipsInWindow } from "../common/tip-edge";

export default function accountMenu(): void {
  const root = document.currentScript!.previousElementSibling!.previousElementSibling!,
    btn = root.querySelector("button")!,
    menu = root.querySelector<HTMLElement>(".erga-account-menu")!;
  imgFallback(root);
  // ⌘K, for someone signed in: on a document's page, from inside its frame too.
  if ((root as HTMLElement).dataset.ergaAccount == "in") installQuickSearch((e) => typeof ergaFrames != "undefined" && ergaFrames.from(e));
  const show = (open: boolean) => {
    menu.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  };
  quickLink(menu.querySelector(".erga-account-go"), () => show(false));
  // A link in the menu that opens a dialog on this page (Settings, Send feedback) leaves the menu closed behind it.
  menu.addEventListener("click", (e) => {
    if ((e.target as Element).closest("a")) show(false);
  });
  btn.addEventListener("click", () => {
    show(!!menu.hidden);
    if (!menu.hidden) menu.querySelector("a")?.focus({ preventScroll: true });
  });
  // It opens as the press starts (client/common/fast-click.ts).
  fastClick(root, ".erga-account-btn");
  document.addEventListener("pointerdown", (e) => {
    if (!root.contains(e.target as Node)) show(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key == "Escape" && !menu.hidden) {
      show(false);
      btn.focus();
    }
  });
  window.addEventListener("blur", () => show(false));
  // Every control's label on the page (the editor's too) stays inside the window.
  keepTipsInWindow(document);
}
