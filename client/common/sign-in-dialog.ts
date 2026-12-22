// The sign-in dialog: the Document LLM API was asked by someone signed out (client/common/page-llm.ts, llmFetch). The viewer
// shows it around the document's frame; a published site, which isn't in the viewer, shows it in the page itself. It offers
// the providers that are on (shared/sign-in.ts), each back to `next`. One dialog for each page: a call while it is open
// changes nothing. Escape, its close button and a click outside it close it.

import { PROVIDER_CSS, providerButtons, type SignInChoice } from "../../shared/sign-in";
import { shadowDialog } from "./dialog";

const CSS = `
:host { --bg: #fff; --fg: #3a3a40; --fg-strong: #1c1c1f; --soft: #6b6b73; --ring: #e6e6ea; --caret: #3b7cf0; }
@media (prefers-color-scheme: dark) { :host { --bg: #1f1f23; --fg: #c9c9d1; --fg-strong: #ececf1; --soft: #8f8f99; --ring: #2f2f35; } }
dialog { width: min(360px, calc(100vw - 32px)); }
h2 { margin-bottom: 6px; }
p { margin: 0 0 14px; color: var(--soft); }
.providers { max-width: none; }
${PROVIDER_CSS}`;

/** Shows the dialog with `choices`, each back to `next` (`base`: where Erga's paths are); while it's open, nothing. */
export function showSignIn(choices: SignInChoice[], next: string, base = ""): void {
  const root =
    document.querySelector("erga-sign-in")?.shadowRoot ??
    shadowDialog("erga-sign-in", "Sign in", `<p>Sign in to use this page's AI.</p><div class="providers"></div>`, CSS).root;
  const dialog = root.querySelector("dialog")!;
  if (dialog.open) return;
  root.querySelector(".providers")!.innerHTML = choices.length ? providerButtons(choices, next, base) : "<p>No sign-in is on here.</p>";
  dialog.showModal();
}
