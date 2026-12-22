// The editor's keyboard shortcuts, and what Escape closes: the keys pressed in the shell, and those that the page sends
// (page-frame.ts, onKey).

import { isMac, type Keys } from "../../shared/browser/app-keys";
import { $, type Shell } from "./shell";

/** Does what the key asks for, and says whether it was a shortcut. `fromPage`: the key was pressed in the page (the frame sent it). */
export function appShortcut(shell: Shell, e: Keys, fromPage = false): boolean {
  if (!shell.editor.state.editing) return false;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  // (In the shell itself, the agent's own script hears ⌘J: client/inline/agent-toggle.ts.)
  if (fromPage && mod && !e.shiftKey && key == "j") {
    window.ergaAgent?.show(!window.ergaAgent.open());
    return true;
  }
  if (mod && !e.shiftKey && key == "k") {
    window.ergaQuickSearch?.();
    return true;
  }
  if (mod && !e.shiftKey && (key == "/" || key == "?")) {
    void import("../common/shortcuts-dialog").then((m) => m.toggleShortcuts());
    return true;
  }
  if (mod && !e.shiftKey && key == "s") {
    shell.toast.flash(shell.room.connected ? "Saved: edits go to disk as you type" : "Offline: edits sync when the host is back", 2200);
    return true;
  }
  // A dialog over the page (Settings, Send feedback, Keyboard shortcuts) is the browser's own: Escape closes it.
  if (e.key == "Escape" && document.querySelector("dialog:modal")) return false;
  if (e.key == "Escape" && (shell.save.close() || shell.alerts.close())) return true;
  if (e.key == "Escape") {
    // Naming something in the pages tree, a question in it or one of its menus, the comment box, or the menu of the agent's
    // panel or its question before a new conversation: Escape is theirs to cancel.
    if (
      document.activeElement?.closest(".et-input, .et-row.confirm, .et-menu, erga-comment-box, .agent-menu, #agent-zoom-menu, .agent-ask")
    )
      return false;
    if (shell.docSettings?.escape()) {
      /* its menu, or itself, closed */
    } else if (!$("account").hidden) {
      shell.people.toggleAccount(false);
      shell.people.accountBtn?.focus();
    } else if (!$("naming").hidden) shell.naming.toggleNaming(false);
    else if (!$("pages").hidden) {
      shell.naming.togglePages(false);
      shell.naming.opener().focus();
    }
    // (Its box had the focus: the caret goes back to the text.)
    else if (!$("sharing").hidden) {
      shell.sharing.toggleSharing(false);
      shell.page.focus();
    }
    // Nothing else to close: the controls fade (in the page, the editor takes the focus off the text itself).
    else shell.chrome.hideChrome();
    return true;
  }
  return false;
}

/** The shortcuts hear the keys pressed in the shell. */
export function hearShortcuts(shell: Shell): void {
  // (Not the quick search's keys: they're its own, client/common/quick-search.ts. Nor the Escape of a dialog in a shadow
  // root of its own, which `dialog:modal` above can't see: Connect an agent, client/common/connect-dialog.ts.)
  window.addEventListener(
    "keydown",
    (e) => {
      const closes = e.key == "Escape" && e.composedPath().some((n) => n instanceof HTMLDialogElement && n.open);
      if (!closes && !(e.target as Element).closest?.(".erga-qs, #erga-find") && appShortcut(shell, e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );
}
