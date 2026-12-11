// Parts of each person's agent panel (./person-agent.ts) that keep none of its state: this browser's store, the
// tools' words, what the panel tells the agent of the page, and the dialogs that any page opens.

/** This browser's localStorage, where it has one (not in a private window). */
export const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v) localStorage.setItem(k, v);
      else localStorage.removeItem(k);
    } catch {
      /* private window */
    }
  },
};

/** A tool's name, as the panel's line for it says it: while it runs, and when it is done. */
export const VERBS: Record<string, [string, string]> = {
  read: ["Reading", "Read"],
  edit: ["Editing", "Edited"],
  document_api: ["Reading the page's edits", "Read the page's edits"],
  call_edit: ["Editing the page", "Edited the page"],
  write: ["Writing", "Wrote"],
  ls: ["Listing", "Listed"],
  grep: ["Searching", "Searched"],
  view_page: ["Looking at the page", "Looked at the page"],
  page: ["Looking at the page", "Looked at the page"],
  documents: ["Listing the documents", "Listed the documents"],
  eval_in_page: ["Running code in the page", "Ran code in the page"],
  page_log: ["Reading the live page", "Read the live page"],
  page_input: ["Acting on the page", "Acted on the page"],
  settings: ["Reading the settings", "Read the settings"],
  set_setting: ["Changing", "Changed"],
  people: ["Reading the users", "Read the users"],
  set_user: ["Changing the users:", "Changed the users:"],
  set_access: ["Changing who can sign in:", "Changed who can sign in:"],
  sign_in: ["Reading how people sign in", "Read how people sign in"],
  set_sign_in: ["Changing sign-in:", "Changed sign-in:"],
  set_publishing: ["Changing the document's domain", "Changed the document's domain"],
  publish_document: ["Publishing the document", "Published the document"],
  run_command: ["Running command", "Ran command"],
  read_file: ["Reading", "Read"],
  view_file: ["Reading", "Read"],
  edit_file: ["Editing", "Edited"],
  replace_file_content: ["Editing", "Edited"],
  multi_replace_file_content: ["Editing", "Edited"],
  write_file: ["Writing", "Wrote"],
  write_to_file: ["Writing", "Wrote"],
  list_dir: ["Listing", "Listed"],
  find_by_name: ["Finding", "Found"],
  grep_search: ["Searching", "Searched"],
  search_web: ["Searching the web", "Searched the web"],
  read_url_content: ["Reading page", "Read page"],
  call_mcp_tool: ["Calling tool", "Called tool"],
};

/** The page note: what the person has open (the breadcrumbs, the document's address; in the editor, the selection), so "this" means something. */
export function context(): string | null {
  const trail = [...document.querySelectorAll(".erga-crumbs > :not(.erga-brand, .erga-sep)")]
    .map((e) => e.textContent?.trim())
    .filter(Boolean)
    .join(" › ");
  const doc = document.querySelector<HTMLMetaElement>('meta[name="erga-address"]')?.content;
  const page = document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content;
  const editor = window.ergaPage as { agentContext?: () => string | null } | undefined;
  const editing = document.body.classList.contains("erga-editing") ? editor?.agentContext?.() : null;
  return `Open: ${trail || document.title} (${location.pathname}).${doc ? ` The document ${doc}${page ? `, its file ${page}` : ""}${editing ? ", in the editor" : ""}.` : ""}${editing ? `\n${editing}` : ""}`;
}

/** What the editor's menu knows of the account (meta erga-account, server/documents/view.ts): {} on any other page. */
const accountMeta = (): Record<string, unknown> =>
  JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="erga-account"]')?.content ?? "{}");

/**
 * The editor's context for a feedback (shared/feedback-context.ts), while the server asks for it (the setting
 * feedback_context): it goes with each message, and the agent's send_feedback keeps the last one.
 */
export function feedbackContext(): object | undefined {
  if (!accountMeta().feedbackContext || !document.body.classList.contains("erga-editing")) return undefined;
  return (window.ergaPage as { feedbackContext?: () => object } | undefined)?.feedbackContext?.();
}

/**
 * Settings (client/agent/settings-dialog.ts), Connected agents (client/agent/connected-dialog.ts), Send feedback (client/agent/feedback-dialog.ts) and Keyboard shortcuts
 * (client/common/shortcuts-dialog.ts): dialogs on any page, each loaded the first time it's asked for. The account
 * menu's Settings, Connected agents and Send feedback, and any link to "#settings", "#agents", "#feedback" or "#shortcuts" (the quick search's),
 * open them; so does an address that ends with one. A key saved or removed in Settings
 * gives the agent other models: the panel reads them again. Send feedback opens only where the server offers it (the
 * setting feedback): its link is in the account menu (server/pages/account-menu.ts), or among the editor's (meta
 * erga-account, server/documents/view.ts).
 */
export function mountDialogs(): void {
  const feedbackOn = () => !!document.querySelector('.erga-account-menu a[href="#feedback"]') || "feedback" in accountMeta();
  const DIALOGS: Record<string, () => void> = {
    "#settings": () => void import("./settings-dialog").then((m) => m.openSettings()),
    "#agents": () => void import("./connected-dialog").then((m) => m.openConnected()),
    "#feedback": () => void (feedbackOn() && import("./feedback-dialog").then((m) => m.openFeedback())),
    "#shortcuts": () => void import("../common/shortcuts-dialog").then((m) => m.toggleShortcuts()),
  };
  const openDialog = (hash: string) => {
    if (location.hash == hash) history.replaceState(history.state, "", location.pathname + location.search);
    DIALOGS[hash]();
  };
  document.addEventListener(
    "click",
    (e) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      const hash = a && new URL((a as HTMLAnchorElement).href, location.href).hash;
      if (!hash || !DIALOGS[hash] || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      openDialog(hash);
    },
    true
  );
  window.addEventListener("hashchange", () => DIALOGS[location.hash] && openDialog(location.hash));
  if (DIALOGS[location.hash]) openDialog(location.hash);
}
