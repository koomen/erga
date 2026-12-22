// Keyboard shortcuts: a dialog on every page of someone signed in, loaded the first time it's asked for. The quick
// search's "Keyboard shortcuts" opens it (a link to "#shortcuts": client/agent/person-agent.ts), and ⌘/ does while
// editing (client/shell/shortcuts.ts). It lists the editor's keys and its Markdown. The browser's own modal dialog: Esc, the
// ✕ or a click outside it closes it, and the focus goes back where it was. No bar has a button for it.

import { isMac } from "../../shared/browser/app-keys";
import { pageDialog } from "./dialog";

let dialog: HTMLDialogElement | null = null;

/** Opens the dialog (made the first time), or closes it when it's open. */
export function toggleShortcuts(): void {
  dialog ??= make();
  if (dialog.open) dialog.close();
  else dialog.showModal();
}

function make(): HTMLDialogElement {
  const d = pageDialog(
    "erga-shortcuts",
    "Keyboard shortcuts",
    `<div class="keys"><dl>
<dt>Bold</dt><dd><kbd>⌘</kbd><kbd>B</kbd></dd>
<dt>Italic</dt><dd><kbd>⌘</kbd><kbd>I</kbd></dd>
<dt>Code</dt><dd><kbd>⌘</kbd><kbd>E</kbd></dd>
<dt>Link</dt><dd><kbd>⌘</kbd><kbd>⇧</kbd><kbd>K</kbd></dd>
<dt>Clear formatting</dt><dd><kbd>⌘</kbd><kbd>\\</kbd></dd>
<dt>Text</dt><dd><kbd>⌘</kbd><kbd>⌥</kbd><kbd>0</kbd></dd>
<dt>Heading 1, 2, 3</dt><dd><kbd>⌘</kbd><kbd>⌥</kbd><kbd>1</kbd> to <kbd>3</kbd></dd>
<dt>Numbered list</dt><dd><kbd>⌘</kbd><kbd>⇧</kbd><kbd>7</kbd></dd>
<dt>Bulleted list</dt><dd><kbd>⌘</kbd><kbd>⇧</kbd><kbd>8</kbd></dd>
<dt>Comment</dt><dd><kbd>⌘</kbd><kbd>⌥</kbd><kbd>M</kbd></dd>
<dt>Insert a block</dt><dd><kbd>/</kbd></dd>
<dt>Heading</dt><dd><kbd>#</kbd> to <kbd>######</kbd></dd>
<dt>List</dt><dd><kbd>-</kbd> or <kbd>1.</kbd></dd>
<dt>To-do</dt><dd><kbd>[ ]</kbd></dd>
<dt>Quote</dt><dd><kbd>&gt;</kbd></dd>
<dt>Code block</dt><dd><kbd>\`\`\`</kbd> <kbd>Enter</kbd></dd>
<dt>Divider</dt><dd><kbd>---</kbd> <kbd>Enter</kbd></dd>
<dt>Indent a list item</dt><dd><kbd>Tab</kbd> / <kbd>⇧</kbd><kbd>Tab</kbd></dd>
<dt>New paragraph</dt><dd><kbd>Enter</kbd></dd>
<dt>Line break</dt><dd><kbd>⇧</kbd><kbd>Enter</kbd></dd>
<dt>Undo / redo</dt><dd><kbd>⌘</kbd><kbd>Z</kbd> / <kbd>⌘</kbd><kbd>⇧</kbd><kbd>Z</kbd></dd>
<dt>Leave text</dt><dd><kbd>Esc</kbd></dd>
<dt>Open or close the editor</dt><dd><kbd>⌘</kbd><kbd>⇧</kbd><kbd>E</kbd></dd>
<dt>Agent</dt><dd><kbd>⌘</kbd><kbd>J</kbd></dd>
<dt>Go to a document or page</dt><dd><kbd>⌘</kbd><kbd>K</kbd></dd>
<dt>Zoom</dt><dd><kbd>⌘</kbd><kbd>+</kbd> <kbd>⌘</kbd><kbd>−</kbd> <kbd>⌘</kbd><kbd>0</kbd></dd>
<dt>Print</dt><dd><kbd>⌘</kbd><kbd>P</kbd></dd>
<dt>This list</dt><dd><kbd>⌘</kbd><kbd>/</kbd></dd>
</dl>
<p>Type the Markdown at the start of a line, then a space (a heading, a list, a to-do, a quote); <kbd>\`\`\`</kbd> and <kbd>---</kbd> alone on a line, then Enter. In a line: **bold**, *italic*, \`code\`. Select text for the style bar. <kbd>⌘</kbd>-click a link to open it.</p>
<p>Others who edit the page show as carets with their names. ⌘Z only undoes your own edits; the agent panel has its own undo for your agent's.</p></div>`,
    STYLE
  );
  // Another system's names for the keys.
  if (!isMac)
    for (const k of d.querySelectorAll("kbd")) {
      if (k.textContent == "⌘") k.textContent = "Ctrl";
      else if (k.textContent == "⌥") k.textContent = "Alt";
      else if (k.textContent == "⇧") k.textContent = "Shift";
    }
  return d;
}

// (kbd's look is every page's: client/style.css.)
const STYLE = `
#erga-shortcuts { width: min(440px, calc(100vw - 32px)); overscroll-behavior: contain; font-size: 13.5px; line-height: 1.5; }
#erga-shortcuts .keys { padding: 16px 20px; }
#erga-shortcuts dl { display: grid; grid-template-columns: 1fr auto; gap: 5px 12px; margin: 0; }
#erga-shortcuts dt { color: var(--soft); }
#erga-shortcuts dd { margin: 0; display: flex; gap: 3px; align-items: center; color: var(--soft); }
#erga-shortcuts p { margin: 14px 0 0; color: var(--soft); font-size: 12.5px; }
`;
