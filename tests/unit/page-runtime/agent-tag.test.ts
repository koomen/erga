// "@agent" typed in a page's text: the request it stands for (shared/agent-tag.ts, and tagsOf over the page's source),
// and the editor's one state of it (page-runtime/room/agent-tag-state.ts), apart from the page and the shell.

import { ChangeSet } from "@codemirror/state";
import { expect, test } from "bun:test";
import { initial, step, tagsOf, type Effect, type State, type Tag, type TagEvent } from "../../../page-runtime/room/agent-tag-state.ts";
import { askingTag, REQUEST_MAX, tagScope, tagsIn } from "../../../shared/agent-tag.ts";
import { analyzeHtml } from "../../../shared/manuscript.ts";

/** The request of each tag in a block's text (null: nothing to ask). */
const asks = (text: string) =>
  tagsIn(text).map((at) => {
    const { request } = tagScope(text, at);
    return request && text.slice(request.from, request.to);
  });

test("a tag's request is its line; when the tag opens a note in parentheses or brackets, the note's inside alone", () => {
  expect(asks("  @agent make this a table ")).toEqual(["@agent make this a table"]);
  expect(asks("Budget: 40k @agent check the sum")).toEqual(["Budget: 40k @agent check the sum"]);
  expect(asks("Revenue grew 40% (@agent check this number) last year.")).toEqual(["@agent check this number"]);
  expect(asks("Revenue grew 40% [@agent check this number] last year.")).toEqual(["@agent check this number"]);
  expect(asks("See ( @Agent, shorter ) here")).toEqual(["@Agent, shorter"]);
  // A note in the note has its own marks: the request ends at the note's own.
  expect(asks("A (@agent compare (a) and [b]) c")).toEqual(["@agent compare (a) and [b]"]);
  expect(asks("A [@agent merge [1] and (2)] c) d")).toEqual(["@agent merge [1] and (2)"]);
  // Not at the note's start, or a note that never closes: the line.
  expect(asks("Hello (please @agent fix this) world")).toEqual(["Hello (please @agent fix this) world"]);
  expect(asks("Hello (@agent fix this")).toEqual(["Hello (@agent fix this"]);
  expect(asks("one\ntwo @agent fix\nthree")).toEqual(["two @agent fix"]);
});

test("an address or a longer name is no tag, and a tag alone asks nothing", () => {
  for (const text of ["mail a@agent.com", "a@agent", "@agents", "@agent-x", "@agent.example", "@erga do it", "/@agent"])
    expect(tagsIn(text)).toEqual([]);
  expect(asks("@agent")).toEqual([null]);
  expect(asks("See (@agent) and [ @agent. ]")).toEqual([null, null]);
  // More than a comment holds is no request either.
  expect(asks(`@agent ${"x".repeat(REQUEST_MAX - 7)}`)).not.toEqual([null]);
  expect(asks(`@agent ${"x".repeat(REQUEST_MAX - 6)}`)).toEqual([null]);
});

test("of the tags in a request's words, the one that asked is the one whose line or note they are", () => {
  expect(askingTag("@agent total these")).toBe(0);
  expect(askingTag("Old (@agent pasted) note stays @agent sum it")).toBe(31);
  // (Words that are no tag's whole request, as after an edit: the first.)
  expect(askingTag("(@agent a) b")).toBe(1);
  expect(askingTag("no tag")).toBeUndefined();
});

/** The tags of a page's source: each one's request, and the source it covers. */
const inPage = (src: string) => analyzeHtml(src).units.flatMap((u) => tagsOf(u, src));
const said = (src: string) => inPage(src).map((t) => t.request && [t.request.text, src.slice(t.request.from, t.request.to)]);

test("in a page's source: the block's text with its markup, a <br>'s line; none in code or in text that can't be edited", () => {
  expect(said("<p>Fix <b>this</b> &amp; that @agent</p><p>Next</p>")).toEqual([
    ["Fix this & that @agent", "Fix <b>this</b> &amp; that @agent"],
  ]);
  expect(said("<ul><li>Milk</li><li>Eggs (@agent how&nbsp;many?) today</li></ul>")).toEqual([
    ["@agent how many?", "@agent how&nbsp;many?"],
  ]);
  expect(said("<p>One<br>two @agent shorten</p>")).toEqual([["two @agent shorten", "two @agent shorten"]]);
  const [tag] = inPage("<p>Hi (@agent fix) there</p>");
  expect(tag).toEqual({ at: 7, from: 7, to: 17, request: { from: 7, to: 17, text: "@agent fix" } });
  expect(inPage("<pre>@agent run this</pre>")).toEqual([]);
  expect(inPage("<pre><code>x = 1 # @agent explain</code></pre>")).toEqual([]);
  expect(inPage("<p>Type <code>@agent help</code> to ask.</p>")).toEqual([]);
  expect(inPage("<p>Mail a@agent.com today</p>")).toEqual([]);
  expect(inPage("<p><span data-erga-noedit>@agent count</span></p>")).toEqual([]);
});

/** The events in turn: the last state, and every effect. */
function run(s: State, ...events: TagEvent[]) {
  const effects: Effect[] = [];
  for (const e of events) {
    const r = step(s, e);
    s = r.state;
    effects.push(...r.effects);
  }
  return { state: s, effects };
}
const insert = (at: number, text: string) => ChangeSet.of({ from: at, insert: text }, 100);
const remove = (from: number, to: number) => ChangeSet.of({ from, to }, 100);
const tag = (at: number, text: string | null): Tag => ({
  at,
  from: at,
  to: at + 20,
  request: text == null ? null : { from: at, to: at + 20, text },
});

test("a typed tag waits for the typing to rest, then goes one time; typing on around it sends nothing more", () => {
  const typed = run(initial, { type: "edit", changes: insert(10, "@agent"), typed: [10] });
  expect(typed.state.armed).toBe(10);
  expect(typed.effects).toEqual([{ do: "pause", n: 1 }]);
  // Each key starts the pause again: the one before counts for nothing. A pause with nothing to ask yet waits for more.
  const more = run(typed.state, { type: "edit", changes: insert(16, " fix"), typed: [10] });
  expect(more.effects).toEqual([{ do: "pause", n: 2 }]);
  expect(run(more.state, { type: "paused", n: 1, tag: tag(10, "@agent fix") }).effects).toEqual([]);
  expect(run(more.state, { type: "paused", n: 2, tag: tag(10, null) })).toEqual({ state: more.state, effects: [] });
  const sent = run(more.state, { type: "paused", n: 2, tag: tag(10, "@agent fix") });
  expect(sent.effects).toEqual([{ do: "send", id: 1, request: { from: 10, to: 30, text: "@agent fix" } }]);
  expect(sent.state).toMatchObject({ armed: null, sending: { 1: 10 }, sent: [10] });
  // The same tag, still in the typing: handled. Text before it moves it; its answer ends the wait.
  const on = run(
    sent.state,
    { type: "edit", changes: insert(5, "abc"), typed: [13] },
    { type: "paused", n: 3, tag: tag(13, "@agent fix it") }
  );
  expect(on.effects).toEqual([]);
  expect(on.state).toMatchObject({ armed: null, sending: { 1: 13 }, sent: [13] });
  expect(run(on.state, { type: "answered", id: 1 }).state.sending).toEqual({});
  // The sent tag deleted, and a tag typed in its place: a new one.
  const again = run(
    on.state,
    { type: "edit", changes: remove(13, 19), typed: [] },
    { type: "edit", changes: insert(13, "@agent"), typed: [13] }
  );
  expect(again.state).toMatchObject({ armed: 13, sent: [] });
});

test("leaving the tag's line sends it at once, or lets a tag with nothing to ask go; pasted text and others' edits arm none", () => {
  const typed = run(initial, { type: "edit", changes: insert(10, "@agent fix"), typed: [10] }).state;
  expect(run(typed, { type: "left", tag: tag(10, "@agent fix") }).effects).toEqual([
    { do: "send", id: 1, request: { from: 10, to: 30, text: "@agent fix" } },
  ]);
  expect(run(typed, { type: "left", tag: tag(10, null) })).toEqual({ state: { ...typed, armed: null }, effects: [] });
  expect(run(typed, { type: "left", tag: null }).state.armed).toBeNull();
  // A paste or an undo (nothing typed), and a change from elsewhere (null): no tag is armed, and no pause starts.
  expect(run(initial, { type: "edit", changes: insert(10, "@agent fix"), typed: [] })).toEqual({ state: initial, effects: [] });
  expect(run(initial, { type: "edit", changes: insert(10, "@agent fix"), typed: null })).toEqual({ state: initial, effects: [] });
  expect(run(initial, { type: "left", tag: null }, { type: "paused", n: 0, tag: tag(10, "x") }).effects).toEqual([]);
  // Someone else's edit moves an armed tag, and leaves its pause as it is.
  expect(run(typed, { type: "edit", changes: insert(0, "abc"), typed: null })).toEqual({ state: { ...typed, armed: 13 }, effects: [] });
});
