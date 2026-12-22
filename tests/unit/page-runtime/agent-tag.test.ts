// "@agent" typed in a page's text (page-runtime/room/agent-tag.ts): what is a tag (shared/agent-tag.ts), where one is
// in the page's source (its comment is on it), and which one the person just typed.

import { expect, test } from "bun:test";
import { tagsOf, typedTag } from "../../../page-runtime/room/agent-tag.ts";
import { initial, step } from "../../../shared/browser/mention-state";
import { tagged, tagsIn } from "../../../shared/agent-tag.ts";
import { analyzeHtml } from "../../../shared/manuscript.ts";

test("an address or a longer name is no tag", () => {
  for (const text of ["mail a@agent.com", "a@agent", "@agents", "@agent-x", "@agent.example", "@erga do it", "/@agent"])
    expect(tagsIn(text)).toEqual([]);
  expect(tagsIn("@agent, (@Agent) and x @agent.")).toEqual([0, 9, 23]);
});

/** The tags of a page's source, by their text there. */
const inPage = (src: string) => analyzeHtml(src).units.flatMap((u) => tagsOf(u, src).map((t) => src.slice(t.at, t.end)));

test("in a page's source: a tag; none in code, in an address, or in text that can't be edited", () => {
  expect(inPage("<p> Fix <b>this</b> &amp; that @agent </p><p>Next</p>")).toEqual(["@agent"]);
  expect(inPage("<ul><li>Milk</li><li>Eggs (@Agent) today</li></ul>")).toEqual(["@Agent"]);
  for (const src of [
    "<pre>@agent run this</pre>",
    "<pre><code>x = 1 # @agent explain</code></pre>",
    "<p>Type <code>@agent help</code> to ask.</p>",
    "<p>Mail a@agent.com today</p>",
    "<p><span data-erga-noedit>@agent count</span></p>",
    // (Across two runs of the text: taking it out would break the markup between them.)
    "<p>See @ag<b>ent</b> here</p>",
  ])
    expect(inPage(src)).toEqual([]);
});

test("the typed tag: whole in the text the person is typing, with the caret at its end", () => {
  const src = "<p>Old @agent note, new @agent</p>",
    { units } = analyzeHtml(src);
  const at = (typed: { from: number; to: number } | null, head: number) => {
    const t = typedTag(units, src, typed, head);
    return t && [t.at, t.end];
  };
  // "new @agent" just typed, the caret after its "t".
  expect(at({ from: 20, to: 30 }, 30)).toEqual([24, 30]);
  // Its last letter typed onto letters that were there ("@agen"), a paste or an undo (no typing), the caret elsewhere,
  // and a tag that stood there before the typing: none.
  expect(at({ from: 29, to: 30 }, 30)).toBeNull();
  expect(at(null, 30)).toBeNull();
  expect(at({ from: 20, to: 30 }, 27)).toBeNull();
  expect(at({ from: 3, to: 6 }, 13)).toBeNull();
  expect(at({ from: 14, to: 19 }, 13)).toBeNull();
});

test("only the current agent handle is offered, and code never asks", () => {
  for (const handle of ["@qm", "@quartermaster", ""]) {
    const { state } = step(initial, { type: "input", text: "@", end: 1, handle });
    expect(state.kind === "open" && state.options).toEqual([{ login: handle.slice(1) || "agent", role: "agent" }]);
    expect(tagged("`@agent` or\n```ts\n@qm\n```\n~~~\n@quartermaster", handle)).toBeNull();
    expect(tagged("@agent!", handle)).toBe("selected");
    if (handle) expect(tagged(handle.toUpperCase() + " @agent", handle)).toBe("service");
  }
});
