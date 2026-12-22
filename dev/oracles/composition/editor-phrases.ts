// The same words occur twice, and one name is escaped. Losing the name, rewriting
// unrelated bytes or letting a typed closing tag terminate the script loses work.
import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { bindPhrases } from "../../../page-runtime/room/phrases.ts";
import { mountSimEditor } from "../page/input-sim.ts";

const valid = '{ "other": "Join", "jo\\u0069n" : "Join" }';
const invalid = "Use a JSON object with a name and a plain text value for each phrase.";
const oneBlock = "Use one application/json script marked data-copy on this page.";
const examples = {
  valid: { json: valid, reason: "" },
  inline: { json: valid, reason: "" },
  readOnly: { json: valid, reason: "" },
  staleLabel: { json: valid, reason: "The displayed words don’t match the plain text in data-copy." },
  wrongType: { json: valid, reason: oneBlock },
  twoBlocks: { json: valid, reason: oneBlock },
  missing: { json: '{"other":"Join"}', reason: "The name “join” is missing from data-copy." },
  duplicate: { json: '{"join":"Join","jo\\u0069n":"Join"}', reason: "The name “join” appears twice in data-copy." },
  emptyName: { json: '{"":"Other","join":"Join"}', reason: "A phrase in data-copy is missing its name." },
  mixed: { json: '{"join":"Join","other":42}', reason: invalid },
  number: { json: '{"join":42}', reason: invalid },
  boolean: { json: '{"join":true}', reason: invalid },
  null: { json: '{"join":null}', reason: invalid },
  array: { json: '[{"join":"Join"}]', reason: invalid },
  nested: { json: '{"join":{"a":"b","c":"d"}}', reason: invalid },
  malformed: { json: '{"join":"Join",}', reason: invalid },
};
type Edit = { kind: keyof typeof examples; value: string };
const kinds = Object.keys(examples) as Edit["kind"][];
const file = (kind: Edit["kind"], json: string) => {
  const type = kind == "wrongType" ? "text/plain" : "application/json";
  const extra = kind == "twoBlocks" ? '<script data-copy type="application/json">{}</script>' : "";
  const label = kind == "inline" ? '<p>Text <span data-copy-key="join"></span>.</p>' : '<button data-copy-key="join"></button>';
  return `<script data-copy type="${type}">${json}</script><p>Join</p>${label}${extra}<p>Next</p>`;
};
const replacement = (value: string) => (value == "Go" ? "Go again" : "Go");
const shown = (kind: Edit["kind"]) => (kind == "staleLabel" ? "Already joined" : "Join");
const law = "editing-a-phrase-keeps-the-file-and-page-together";

defineOracle<Edit, Edit, { edit: unknown[]; undo: unknown[]; redo: unknown[]; refused: string }>({
  id: "composition.editor-phrases",
  owns: [
    "contracts/page/copy.ts",
    "page-runtime/room/phrases.ts",
    "page-runtime/room/mirror.ts",
    "page-runtime/room/core.ts",
    "page-runtime/room/render.ts",
    "page-runtime/room/change.ts",
    "shared/manuscript.ts",
  ],
  law: {
    id: law,
    statement:
      "Only matching labels on writable pages with one valid JSON block open for editing. An edit changes just the named string. The script and page agree through Undo and Redo.",
    authority: "templates/AGENTS.md",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ kind: Schema.Literals(kinds), value: Schema.String })),
  histories: {
    fixedSeeds: [9],
    runs: 20,
    fixed: kinds.map((kind) => ({ name: kind, history: { kind, value: '"</script>\\🌲' } })),
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive({ kind, value }, observe) {
        const { doc, page, notices, browserInput } = mountSimEditor(file(kind, examples[kind].json), (d) => {
          // Chrome puts the guide's leading script into an implicit head.
          d.documentElement.insertBefore(d.head, d.body);
          const script = d.head.appendChild(d.querySelector("script")!);
          // A page script can change the live type. The file must also say application/json.
          if (kind == "wrongType") script.setAttribute("type", "application/json");
          d.querySelector("[data-copy-key]")!.textContent = shown(kind);
        });
        bindPhrases(page);
        if (kind == "readOnly") page.setReadOnly(true);
        const label = doc.querySelector("[data-copy-key]")!;
        // A click edits words in the text; a button runs on a click, and F2 (or its pencil) edits its label.
        const open = () =>
          kind == "inline"
            ? label.click()
            : label.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "F2" }));
        open();
        const box = label.querySelector("[contenteditable]");
        observe("opened", !!box);
        if (kind == "readOnly") {
          // The source lock can also arrive after the click. The box must cancel a pending input
          // itself, even when blur has detached it and the event cannot reach the document.
          page.setReadOnly(false);
          open();
          const pending = label.querySelector("[contenteditable]")!;
          page.setReadOnly(true);
          pending.dispatchEvent(new Event("blur"));
          observe("acceptedWhileLocked", pending.dispatchEvent(new Event("beforeinput", { bubbles: true, cancelable: true })));
        }
        if (box) {
          box.textContent = value;
          box.dispatchEvent(new Event("input", { bubbles: true }));
        }
        const snapshot = () => [page.state.doc.toString(), doc.querySelector("script")!.textContent, label.textContent, page.upToDate];
        const edit = snapshot();
        const input = (inputType: string) =>
          box?.dispatchEvent(Object.assign(new Event("beforeinput", { bubbles: true, cancelable: true }), { inputType }));
        input("historyUndo");
        const undo = snapshot();
        input("historyRedo");
        const redo = snapshot();
        if (box && kind == "inline") {
          box.dispatchEvent(new Event("blur"));
          page.editor!.focus();
          const line = label.parentElement!;
          doc.getSelection().collapse(line.firstChild!, 1);
          browserInput({ inputType: "insertText", data: "x" });
          observe("inline", [page.state.doc.toString(), line.textContent, label.getAttribute("contenteditable")]);
        }
        if (box && kind == "valid") {
          // The mock redraws while the person is still typing. A second label makes the next key ambiguous.
          const other = doc.createElement("button");
          other.setAttribute("data-copy-key", "join");
          label.after(other);
          input("insertText");
          box.textContent += "?";
          box.dispatchEvent(new Event("input", { bubbles: true }));
          other.remove();
          observe("ambiguous", [snapshot(), box.isConnected, notices.at(-1)]);
          // The page redraws between beforeinput and input. The old box can still receive that last event.
          open();
          const stale = label.querySelector("[contenteditable]")!;
          stale.dispatchEvent(new Event("beforeinput", { bubbles: true, cancelable: true }));
          label.textContent = value;
          stale.textContent += "!";
          stale.dispatchEvent(new Event("input", { bubbles: true }));
          observe("redraw", [snapshot(), notices.at(-1)]);
          // A remote edit arrives after the browser changed the box but before it delivered input.
          open();
          const outside = (insert: string) => {
            const src = page.state.doc.toString();
            const from = src.indexOf("{"),
              to = src.lastIndexOf("}") + 1;
            page.applyExternal(ChangeSet.of({ from, to, insert }, src.length));
          };
          const typing = label.querySelector("[contenteditable]")!;
          typing.dispatchEvent(new Event("beforeinput", { bubbles: true, cancelable: true }));
          typing.textContent += "!";
          outside(JSON.stringify({ other: "Join", join: replacement(value) }));
          typing.dispatchEvent(new Event("input", { bubbles: true }));
          observe("concurrent", [snapshot(), typing.isConnected, notices.at(-1)]);
          // A collaborator drops and restores the name. Never let stale words overwrite their edit.
          open();
          outside("{}");
          outside('{"join":"Go"}');
          const active = label.querySelector("[contenteditable]");
          if (active) {
            active.textContent += "!";
            active.dispatchEvent(new Event("input", { bubbles: true }));
          }
          observe("restored", page.state.doc.toString());
        }
        observe("phrase", { edit, undo, redo, refused: box ? "" : (notices[0] ?? "") });
      },
    },
  ],
  model({ kind, value }) {
    const { json: old, reason } = examples[kind];
    const editable = kind == "valid" || kind == "inline";
    const next = editable ? old.replace(': "Join" }', () => ": " + JSON.stringify(value).replaceAll("<", "\\u003c") + " }") : old;
    const undo = [file(kind, old), old, shown(kind), true];
    const edit = editable ? [file(kind, next), next, value, true] : undo;
    return { edit, undo, redo: edit, refused: reason ? "Can’t save this phrase. " + reason : "" };
  },
  check: (plan, trace, model) => {
    const seen = (name: string) => trace.find((o) => o.checkpoint == name)?.value;
    const remote = JSON.stringify({ other: "Join", join: replacement(plan.value) });
    return (
      differs(law, "opened", seen("opened"), plan.kind == "valid" || plan.kind == "inline") ??
      (plan.kind == "readOnly" ? differs(law, "acceptedWhileLocked", seen("acceptedWhileLocked"), false) : null) ??
      differs(law, "phrase", seen("phrase"), model) ??
      (plan.kind == "inline"
        ? differs(law, "inline", seen("inline"), [
            String(model.edit[0]).replace("<p>Text ", "<p>Txext "),
            "Txext " + plan.value + ".",
            "false",
          ])
        : null) ??
      (plan.kind == "valid"
        ? (differs(law, "ambiguous", seen("ambiguous"), [model.edit, false, "Can’t save this phrase. Two elements use the name “join”."]) ??
          differs(law, "redraw", seen("redraw"), [model.edit, "Can’t save this phrase. The page changed while you were typing."]) ??
          differs(law, "concurrent", seen("concurrent"), [
            [file(plan.kind, remote), remote, replacement(plan.value), true],
            false,
            "Can’t save this phrase. The page changed while you were typing.",
          ]) ??
          differs(law, "restored", seen("restored"), file(plan.kind, '{"join":"Go"}')))
        : null) ??
      pass
    );
  },
});
