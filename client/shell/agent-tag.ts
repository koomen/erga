// "@agent" typed in the page's text, in the editor: keeps agent-tag-state.ts's state and does what its steps say. The
// page says a tag's request; this sends it as the person's comment on that text, with their session (the edit op
// comment: the server asks their agent, as for any comment with the tag), and tells the page the thread. A request
// that the person typed whole goes by itself: what they type comes on a port of this window's own
// (page-runtime/reader/typed.ts). Any other waits on a card here, among the notes, for the person's click.
//
// Everything from the page is checked (contracts/page/messages.ts): the page itself could have sent it.

import { decodeFromPage } from "../../contracts/page/messages";
import { ms } from "../../shared/browser/timescale";
import type { mountCommentBox } from "../common/comment-box";
import { runTool } from "../common/tools";
import { initial, READY_MS, step, type Effect, type TagEvent } from "./agent-tag-state";
import { $ } from "./shell";

/** For document `doc` (its id) and the page the frame shows (`page`: its path); `keep`: the comment box's, for a tag's thread. */
export function mountAgentTag(doc: string, page: () => string, keep: ReturnType<typeof mountCommentBox>["keep"]) {
  const card = $("agent-tag-ask");
  card.innerHTML = `<h2>Send this to your agent?</h2><p class="words"></p>
<p class="note">Not all of these words were typed here just now, so Erga asks first.</p>
<div class="alert-actions"><button type="button" class="alert-action" data-do="dismiss">Not now</button><button type="button" class="alert-action primary" data-do="confirm">Send</button></div>`;
  const words = card.querySelector<HTMLElement>(".words")!;
  let state = initial;

  function send(e: TagEvent) {
    const next = step(state, e);
    state = next.state;
    for (const f of next.effects) run(f);
    const first = state.waiting[0];
    card.hidden = !first;
    if (first) words.textContent = first.text + (state.waiting.length > 1 ? ` (and ${state.waiting.length - 1} more)` : "");
    card.querySelector('[data-do="confirm"]')!.setAttribute("aria-disabled", String(!state.ready));
  }

  const tell = (m: unknown) => ergaFrames.send(m);

  function run(f: Effect) {
    if (f.do == "wait") window.setTimeout(() => send({ type: "ready", n: f.n }), ms(READY_MS));
    else if (f.do == "decline") tell({ type: "erga-comment-tag", id: f.id });
    else {
      const { id, anchor, text } = f.offer;
      // (The thread's quote is the request's words: the page says only where they are.)
      runTool("comment", { document: doc, action: "add", page: page(), anchor: { ...anchor, quote: text }, text }).then(
        (r) => {
          // (Its ✎ opens the comment box with its text: the box has it from here.)
          if (r.thread) keep([r.thread]);
          tell({ type: "erga-comment-tag", id, thread: r.thread, ...(r.agent ? { agent: r.agent } : {}) });
        },
        (err: Error) => tell({ type: "erga-comment-tag", id, message: err.message })
      );
    }
  }

  /** The port on which the page in the frame says what the person types: a new one for each page. */
  let port: MessagePort | undefined;
  function listen() {
    const { port1, port2 } = new MessageChannel();
    port = port1;
    port1.onmessage = ({ data: d }) => {
      if (port !== port1) return;
      if (typeof d?.typed == "string") send({ type: "typed", text: d.typed });
      else if (d?.erased == "one" || d?.erased == "more") send({ type: "erased", much: d.erased });
    };
    ergaFrames.send({ type: "erga-typed" }, [port2]);
  }
  listen();

  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (m?.type == "erga-hello" || m?.type == "erga-nav") send({ type: "gone" });
    if (m?.type == "erga-hello") listen();
    else if (m?.type == "erga-agent-tag") send({ type: "offered", offer: { id: m.id, anchor: m.anchor, text: m.text } });
  });
  // (The card never takes the focus: the caret stays in the text.)
  card.addEventListener("mousedown", (e) => e.preventDefault());
  card.addEventListener("click", (e) => {
    const act = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (act == "confirm" || act == "dismiss") send({ type: act });
  });
}
