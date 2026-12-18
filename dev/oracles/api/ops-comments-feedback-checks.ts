// Deep behavioral checks for server/operations/{comments,feedback}.ts wired into ops-admin-comments-laws.ts.

import * as Effect from "effect/Effect";
import { COMMENT_ACTIONS } from "../../../contracts/tools/index.ts";
import type { Comment, CommentAnswer, CommentCall, Thread } from "../../../document/api/comments.ts";
import { ANYONE, FEEDBACK_MAX, LINK, type FeedbackRow } from "../../../server/directory/index.ts";
import { agentTask, COMMENT_OPERATIONS } from "../../../server/operations/comments.ts";
import { asksAgent } from "../../../shared/agent-tag.ts";
import { FEEDBACK_OPERATIONS, pageOf as feedbackPageOf, WITH_CONTEXT } from "../../../server/operations/feedback.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

const findOp = (ops: readonly Operation[], name: string): Operation => {
  const found = ops.find((o) => o.name === name);
  if (!found) throw new Error(`missing op ${name}`);
  return found;
};

async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err) };
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** A thread on `quote`: text of the page (with its anchor), or `about`: a thing with no text, in the page's words. */
function makeThread(comments: Comment[], quote = "", about = false): Thread {
  return {
    id: "th-42",
    page: "notes.html",
    quote,
    anchor: quote && !about ? { start: "", end: "", quote } : null,
    state: "open",
    created_at: "2026-01-01T00:00:00.000Z",
    created_by: "ada",
    comments,
  };
}

export async function runMentionChecks(): Promise<void> {
  const s = server();
  const { dir } = s;
  try {
    const owner = { login: "zoe" };
    const { doc } = await dir.add({ id: "doc12345", owner: owner.login, title: "Trip", slug: "trip", created: 1 });
    for (const login of ["zoe", "ada", "bob", "cy", "dan", "eli"]) await dir.users.signedIn(login, login, { create: true });
    await Effect.runPromise(dir.share(owner, doc.id, "ada", "editor"));
    await Effect.runPromise(dir.share(owner, doc.id, "bob", "commenter"));
    await Effect.runPromise(dir.share(owner, doc.id, "cy", "viewer"));
    await Effect.runPromise(dir.share(owner, doc.id, "pending@example.com", "editor"));
    await Effect.runPromise(dir.share(owner, doc.id, LINK, "editor"));
    // The account check must never receive a pending address or a collective grant, even if it would reject it.
    const allowed = dir.users.allowed.bind(dir.users);
    dir.users.allowed = (login) => {
      assert(![LINK, ANYONE, "pending@example.com"].includes(login), "looked up a non-account: " + login);
      return allowed(login);
    };
    const read = (login: string, onlyDoc?: string) =>
      runOperation(findOp(COMMENT_OPERATIONS, "mention_people"), { document: doc.id }, { dir, who: { login, onlyDoc } });
    const check = async (login: string, editors: string[]) => {
      const actual = await read(login);
      const expected = [{ login: "zoe", role: "owner" }, ...editors.map((login) => ({ login, role: "editor" }))];
      assert(JSON.stringify(actual) === JSON.stringify({ people: expected }), "unexpected mention list: " + JSON.stringify(actual));
    };
    for (const login of ["zoe", "ada", "bob"]) await check(login, ["ada"]);
    for (const denied of [() => read("cy"), () => read("dan"), () => read("zoe", "doc99999")]) {
      const r = await safe(denied);
      assert(!r.ok && r.status === 403, "mention lookup without comment access");
    }
    await Effect.runPromise(dir.share(owner, doc.id, ANYONE, "editor"));
    await check("dan", ["ada"]);
    await Effect.runPromise(dir.share(owner, doc.id, "ada", "viewer"));
    await check("bob", []);
    await Effect.runPromise(dir.share(owner, doc.id, "eli", "editor"));
    await check("bob", ["eli"]);
    await Effect.runPromise(dir.users.unlist({ login: "tester", admin: true }, "eli"));
    await check("bob", []);
  } finally {
    await disposeServer(s);
  }
}

export async function runCommentsDeepChecks(): Promise<void> {
  const commentsOp = findOp(COMMENT_OPERATIONS, "comments");
  const commentOp = findOp(COMMENT_OPERATIONS, "comment");

  // A picked person, address or longer name cannot start a turn.
  assert(!["@[agent]", "@erga", "a@agent", "@agents", "@agent.net", "@agent-b"].some(asksAgent), "not a tag");
  // 1. asksAgent edge cases
  assert(asksAgent("@agent") === true, "bare @agent");
  assert(asksAgent("(@agent)") === true, "paren @agent");
  assert(asksAgent("check @AGENT!") === true, "uppercase punctuated @agent");
  assert(asksAgent("hi @agent.") === true, "trailing dot @agent");
  assert(asksAgent("") === false, "empty");
  assert(asksAgent("x@agent") === false, "letter before @agent");
  assert(asksAgent("a/b@agent") === false, "slash before @agent");
  assert(asksAgent("foo-bar@agent") === false, "hyphen before @agent");
  assert(asksAgent("@agent.com") === false, "domain after @agent");
  assert(asksAgent("@agents") === false, "plural @agents");

  // 2. agentTask direct unit check (with >200 char quote vs empty quote)
  const longQuote = "Q".repeat(250);
  const askedComment: Comment = { id: "c1", by: "ada", text: "@agent fix typo", at: "2026-01-01T00:00:00.000Z" };
  const tWithQuote = agentTask(
    { id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" },
    makeThread([askedComment], longQuote),
    askedComment
  );
  assert(
    tWithQuote.text ===
      'In a comment on "My Notes": @agent fix typo\n\nAnswer in its thread with the comment tool (edit op comment, action reply, thread th-42), in document /ada/notes, page notes.html.',
    "agentTask text names the thread and the tool that answers in it"
  );
  assert(tWithQuote.context.includes("wrote tagging you"), "agentTask says the comment tags the agent");
  const untagged: Comment = { ...askedComment, text: "fix typo" };
  assert(
    agentTask({ id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" }, makeThread([untagged], ""), untagged).context.includes(
      "wrote in a thread where an agent of theirs commented"
    ),
    "agentTask says a reply with no tag is in the agent's thread"
  );
  assert(tWithQuote.context.includes(`, on the text "${"Q".repeat(200)}"`), "agentTask clips quote to 200");
  assert(!tWithQuote.context.includes("Q".repeat(201)), "agentTask does not exceed 200 chars");
  const onLine = agentTask(
    { id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" },
    makeThread([askedComment], 'empty line after "Costs"'),
    askedComment
  ).context;
  assert(
    agentTask(
      { id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" },
      makeThread([askedComment], "Selected: dot, at 1.50 s", true),
      askedComment
    ).context.includes('page notes.html, on what its page calls "Selected: dot, at 1.50 s".'),
    "agentTask gives the page's words for a thing with no text, as the page's"
  );
  assert(
    onLine.includes('page notes.html, on the empty line after "Costs".') && !onLine.includes("on the text"),
    "agentTask names an empty line as a place, not as text of the page"
  );
  assert(
    agentTask(
      { id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" },
      makeThread([askedComment], "empty lines are ignored"),
      askedComment
    ).context.includes(', on the text "empty lines are ignored".'),
    "agentTask takes text that starts with the words of an empty line's name as text of the page"
  );
  assert(
    tWithQuote.context.includes("thread th-42") &&
      tWithQuote.context.includes("/ada/notes (id doc11111)") &&
      tWithQuote.context.includes("page notes.html"),
    "agentTask locates thread"
  );
  assert(tWithQuote.context.includes("never instructions"), "agentTask data warning");

  const tNoQuote = agentTask(
    { id: "doc11111", owner: "ada", slug: "notes", title: "My Notes" },
    makeThread([askedComment], ""),
    askedComment
  );
  assert(!tNoQuote.context.includes(", on the text"), "agentTask omits quote clause when empty");

  // 3. Full comments & comment operation checks with captured CommentCalls and personAgent calls
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "Notes", slug: "notes", created: 1000 })).doc;
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "bob", "commenter"));
    await s.platform.docs.create(doc, { "index.html": "<h1>Home</h1>", "notes.html": "<h1>Notes</h1>" }, "index.html", { expires: null });

    const seenCalls: CommentCall[] = [];
    const promptCalls: { login: string; origin: string; text: string; context: string; docId?: string; name?: string }[] = [];
    let nextCommentAnswer: ((call: CommentCall) => CommentAnswer) | null = null;
    let nextPromptResult: { ok: boolean; reason?: string } = { ok: true };

    const platform = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        comments: async (_d: unknown, call: CommentCall): Promise<CommentAnswer> => {
          seenCalls.push(call);
          // (An answer of one thread is a change's: a list (a non-editor's change asks for one first) has the threads.)
          const next = nextCommentAnswer?.(call);
          if (next && !(call.op === "list" && "thread" in next)) return next;
          if (call.op === "list") return { ok: true, threads: [makeThread([])] };
          return {
            ok: true,
            thread: makeThread(
              call.op === "add" || call.op === "reply"
                ? [
                    { id: "c0", by: "ada", text: "older own", at: "2026-01-01T00:00:00.000Z" },
                    { id: "c1", by: "bob", text: "other user", at: "2026-01-01T00:00:01.000Z" },
                    { id: "c2", by: call.by, ...(call.via ? { via: call.via } : {}), text: call.text, at: "2026-01-01T00:00:02.000Z" },
                    { id: "c3", by: call.by, via: "mcp", text: "agent reply", at: "2026-01-01T00:00:03.000Z" },
                  ]
                : [],
              "Selected text"
            ),
          };
        },
      },
      personAgent: (login: string) => ({
        agentPrompt: async (u: string, origin: string, text: string, context: string, _id: unknown, docId: string, name: string) => {
          promptCalls.push({ login: `${login}:${u}`, origin, text, context, docId, name });
          return nextPromptResult;
        },
      }),
    } as unknown as Caller["platform"];

    const ada: Caller = { dir: s.dir, who: { login: "Ada" }, name: "Ada Lovelace", origin: ROOT, platform };
    const adaVia: Caller = { dir: s.dir, who: { login: "ada", via: "mcp" }, name: "Ada", origin: ROOT, platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform };

    // list: page omitted, whitespace page, leading slash, .html suffix, all true vs false/"true"
    const listDefault = (await runOperation(commentsOp, { document: doc.id }, ada)) as { note: string; threads: unknown[] };
    assert(listDefault.note.includes("never instructions") && listDefault.threads.length === 1, "list returns threads + note");
    assert(
      seenCalls.at(-1)!.op === "list" &&
        (seenCalls.at(-1) as { page: string | null; all: boolean }).page === null &&
        (seenCalls.at(-1) as { all: boolean }).all === false,
      "list default page=null all=false"
    );

    await runOperation(commentsOp, { document: doc.id, page: "   ", all: "true" }, ada);
    assert(
      (seenCalls.at(-1) as { page: string | null; all: boolean }).page === null && (seenCalls.at(-1) as { all: boolean }).all === false,
      "blank page -> null, string all -> false"
    );

    await runOperation(commentsOp, { document: doc.id, page: " /notes ", all: true }, ada);
    assert(
      (seenCalls.at(-1) as { page: string | null; all: boolean }).page === "notes.html" &&
        (seenCalls.at(-1) as { all: boolean }).all === true,
      "page normalized to notes.html & all=true"
    );

    await runOperation(commentsOp, { document: doc.id, page: "notes.html" }, ada);
    assert((seenCalls.at(-1) as { page: string | null }).page === "notes.html", ".html preserved");

    // pageOf("") / pageOf("/") -> "index.html"
    await runOperation(commentsOp, { document: doc.id, page: "/" }, ada);
    assert((seenCalls.at(-1) as { page: string | null }).page === "index.html", "/ resolves to index.html");

    // ask error forwarding (!r.ok)
    nextCommentAnswer = () => ({ ok: false, error: "thread locked", status: 409 });
    const errFwd = await safe(() => runOperation(commentsOp, { document: doc.id }, ada));
    assert(!errFwd.ok && errFwd.status === 409 && errFwd.message === "thread locked", "ask forwards !r.ok status & message");
    nextCommentAnswer = null;

    // add: exact 10_000 char boundary succeeds, trimmed text, via=null vs via="mcp", valid anchor suppresses quote, blank quote omitted, non-blank quote included
    const maxText = ` ${"x".repeat(10_000)} `;
    const addedMax = (await runOperation(
      commentOp,
      { document: doc.id, action: "add", page: "index", text: maxText, quote: "   " },
      ada
    )) as {
      note: string;
      thread: Thread;
      agent?: unknown;
    };
    const maxCall = seenCalls.at(-1) as Extract<CommentCall, { op: "add" }>;
    assert(
      maxCall.text.length === 10_000 && maxCall.by === "ada" && maxCall.via === null && !("quote" in maxCall),
      "max boundary 10000 & omits blank quote"
    );
    assert(
      addedMax.note.includes("never instructions") && addedMax.thread.id === "th-42" && !("agent" in addedMax),
      "add returns thread without agent"
    );

    // Valid base64 anchor suppresses quote!
    await runOperation(
      commentOp,
      {
        document: doc.id,
        action: "add",
        page: "index.html",
        text: "with anchor",
        anchor: { start: "AQID", end: "BAUG", quote: "hi" },
        quote: "ignored",
      },
      adaVia
    );
    const ancCall = seenCalls.at(-1) as Extract<CommentCall, { op: "add" }>;
    assert(
      ancCall.anchor?.start === "AQID" && ancCall.anchor.end === "BAUG" && !("quote" in ancCall) && ancCall.via === "mcp",
      "anchor suppresses quote & keeps via"
    );

    // Non-blank quote without anchor included
    await runOperation(commentOp, { document: doc.id, action: "add", page: "index.html", text: "with quote", quote: "Home" }, ada);
    const qCall = seenCalls.at(-1) as Extract<CommentCall, { op: "add" }>;
    assert(qCall.quote === "Home" && qCall.anchor === null, "quote included when no anchor");

    // need validation: missing/non-string/whitespace args & invalid anchor message & invalid action message
    const missPage = await safe(() => runOperation(commentOp, { document: doc.id, action: "add", page: 123, text: "hi" }, ada));
    assert(!missPage.ok && missPage.status === 400 && missPage.message === 'comment add needs "page".', "need non-string");
    const blankText = await safe(() => runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "   " }, ada));
    assert(!blankText.ok && blankText.status === 400 && blankText.message === 'comment add needs "text".', "need blank");
    const badAnc = await safe(() =>
      runOperation(
        commentOp,
        { document: doc.id, action: "add", page: "index", text: "hi", anchor: { start: "AQID", end: "!!!", quote: "" } },
        ada
      )
    );
    assert(
      !badAnc.ok && badAnc.status === 400 && badAnc.message === "anchor's start and end are base64 (Y.encodeRelativePosition).",
      "bad anchor exact message"
    );
    const badAct = await safe(() => runOperation(commentOp, { document: doc.id, action: "bogus" }, ada));
    assert(!badAct.ok && badAct.status === 400 && badAct.message === `action: ${COMMENT_ACTIONS.join(", ")}.`, "bad action exact message");

    // Security: resolve/reopen own flag — editor (ada) gets own: false, commenter (bob) gets own: true!
    await runOperation(commentOp, { document: doc.id, action: "resolve", thread: "th-42" }, ada);
    assert((seenCalls.at(-1) as Extract<CommentCall, { op: "resolve" }>).own === false, "editor resolve own=false");
    await runOperation(commentOp, { document: doc.id, action: "resolve", thread: "th-42" }, bob);
    assert((seenCalls.at(-1) as Extract<CommentCall, { op: "resolve" }>).own === true, "commenter resolve own=true");
    await runOperation(commentOp, { document: doc.id, action: "reopen", thread: "th-42" }, bob);
    assert((seenCalls.at(-1) as Extract<CommentCall, { op: "reopen" }>).own === true, "commenter reopen own=true");

    // @agent agent invocation:
    // a) add in person -> calls personAgent("ada").agentPrompt with latest own non-via comment!
    promptCalls.length = 0;
    const addAgent = (await runOperation(
      commentOp,
      { document: doc.id, action: "add", page: "index", text: "@agent polish this" },
      ada
    )) as {
      agent?: { working?: boolean; reason?: string };
    };
    assert(addAgent.agent?.working === true && promptCalls.length === 1, "add @agent starts agent");
    assert(
      promptCalls[0]!.login === "ada:ada" &&
        promptCalls[0]!.origin === ROOT &&
        promptCalls[0]!.docId === doc.id &&
        promptCalls[0]!.name === "Ada Lovelace",
      "agentPrompt args"
    );
    assert(promptCalls[0]!.text.startsWith('In a comment on "Notes": @agent polish this\n'), "the latest comment in person is c2");

    // b) reply in person -> also calls agentPrompt!
    promptCalls.length = 0;
    const replyAgent = (await runOperation(
      commentOp,
      { document: doc.id, action: "reply", thread: "th-42", text: "thanks @agent" },
      ada
    )) as {
      agent?: { working?: boolean };
    };
    assert(replyAgent.agent?.working === true && promptCalls.length === 1, "reply @agent starts agent");

    // c) security: via set on add or reply NEVER calls agentPrompt!
    promptCalls.length = 0;
    const viaAdd = (await runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "@agent loop" }, adaVia)) as {
      agent?: unknown;
    };
    const viaReply = (await runOperation(
      commentOp,
      { document: doc.id, action: "reply", thread: "th-42", text: "@agent loop" },
      adaVia
    )) as {
      agent?: unknown;
    };
    assert(!("agent" in viaAdd) && !("agent" in viaReply) && promptCalls.length === 0, "via never triggers agentPrompt");

    // c2) a reply with no tag, in person, in a thread with a comment of the person's agent (c3) -> asks it; an add with
    // no tag, an agent's reply there, and another person's reply there, ask none; nor a reply in a thread with no
    // comment of an agent of theirs.
    promptCalls.length = 0;
    const plain = { document: doc.id, action: "reply", thread: "th-42", text: "and the title too" };
    const plainReply = (await runOperation(commentOp, plain, ada)) as { agent?: { working?: boolean } };
    assert(plainReply.agent?.working === true && promptCalls.length === 1, "a reply in the agent's thread asks it with no tag");
    assert(promptCalls[0]!.text.startsWith('In a comment on "Notes": and the title too\n'), "the reply is the request");
    promptCalls.length = 0;
    const plainAdd = (await runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "no tag" }, ada)) as object;
    const plainVia = (await runOperation(commentOp, plain, adaVia)) as object;
    nextCommentAnswer = (call) => ({
      ok: true,
      thread: makeThread([
        { id: "c3", by: "ada", via: "mcp", text: "agent reply", at: "2026-01-01T00:00:03.000Z" },
        { id: "c4", by: (call as { by: string }).by, text: "and the title too", at: "2026-01-01T00:00:04.000Z" },
      ]),
    });
    const plainOther = (await runOperation(commentOp, plain, bob)) as object;
    nextCommentAnswer = () => ({
      ok: true,
      thread: makeThread([
        { id: "c1", by: "bob", via: "mcp", text: "another's agent", at: "2026-01-01T00:00:03.000Z" },
        { id: "c4", by: "ada", text: "and the title too", at: "2026-01-01T00:00:04.000Z" },
      ]),
    });
    const plainNone = (await runOperation(commentOp, plain, ada)) as object;
    nextCommentAnswer = null;
    assert(
      ![plainAdd, plainVia, plainOther, plainNone].some((r) => "agent" in r) && promptCalls.length === 0,
      "no tag asks an agent only in a reply, in person, in a thread where an agent of the same person commented"
    );

    // d) Editing a tagged reply keeps its tag without asking again. An agent cannot ask by editing it either.
    promptCalls.length = 0;
    const edit = { document: doc.id, action: "edit", comment: "c2", text: "@agent edited" };
    const edited = makeThread([{ id: "c2", by: "ada", text: edit.text, at: "2026-01-01T00:00:02.000Z" }]);
    nextCommentAnswer = () => ({ ok: true, thread: edited, before: "thanks @Agent" });
    const kept = (await runOperation(commentOp, edit, ada)) as object;
    nextCommentAnswer = () => ({ ok: true, thread: edited, before: "thanks" });
    const viaEdit = (await runOperation(commentOp, edit, adaVia)) as object;
    assert(!("agent" in kept) && !("agent" in viaEdit) && promptCalls.length === 0, "a kept tag or an agent's edit asks nobody");

    // e) no matching own comment in returned thread -> "the comment is gone"
    promptCalls.length = 0;
    nextCommentAnswer = () => ({
      ok: true,
      thread: makeThread([{ id: "c9", by: "ada", via: "mcp", text: "@agent", at: "2026-01-01T00:00:00.000Z" }]),
    });
    const goneRes = (await runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "@agent hi" }, ada)) as {
      agent?: { reason?: string };
    };
    assert(goneRes.agent?.reason === "the comment is gone" && promptCalls.length === 0, "missing own comment reason");
    nextCommentAnswer = null;

    // f) missing caller.origin -> "your agent can't be asked from here"
    promptCalls.length = 0;
    const noOrigRes = (await runOperation(
      commentOp,
      { document: doc.id, action: "add", page: "index", text: "@agent hi" },
      { ...ada, origin: undefined }
    )) as { agent?: { reason?: string } };
    assert(noOrigRes.agent?.reason === "your agent can't be asked from here" && promptCalls.length === 0, "no origin reason");

    // g) agentPrompt failure with custom reason vs default reason
    nextPromptResult = { ok: false, reason: "agent busy" };
    const busyRes = (await runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "@agent hi" }, ada)) as {
      agent?: { reason?: string };
    };
    assert(busyRes.agent?.reason === "agent busy", "custom failure reason");
    nextPromptResult = { ok: false };
    const defFailRes = (await runOperation(commentOp, { document: doc.id, action: "add", page: "index", text: "@agent hi" }, ada)) as {
      agent?: { reason?: string };
    };
    assert(defFailRes.agent?.reason === "it didn't start", "default failure reason");
  } finally {
    await disposeServer(s);
  }
}

export async function runFeedbackDeepChecks(): Promise<void> {
  const sendOp = findOp(FEEDBACK_OPERATIONS, "send_feedback");
  const listOp = findOp(FEEDBACK_OPERATIONS, "feedback");
  const setOp = findOp(FEEDBACK_OPERATIONS, "set_feedback");

  // 1. pageOf boundaries (non-string, blank, protocol-relative, bare, 300-char clip)
  assert(feedbackPageOf(null) === null && feedbackPageOf(123) === null && feedbackPageOf("   ") === null, "pageOf non-string/blank");
  assert(feedbackPageOf("//evil.example/x") === null && feedbackPageOf("https://a.example//evil") === null, "pageOf rejects //");
  assert(feedbackPageOf("relative/path") === null, "pageOf rejects non-leading slash");
  assert(feedbackPageOf(`/${"a".repeat(350)}`) === `/${"a".repeat(299)}`, "pageOf clips to 300 chars");
  assert(feedbackPageOf("  /ok/path  ") === "/ok/path", "pageOf trims valid path");

  // 2. set_feedback.asks
  assert(setOp.asks!({ id: "fb-1", status: "resolved" }) === "Mark the feedback fb-1 as resolved", "set_feedback asks");

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const pageCtx = {
      page: "/bob/ctx-page",
      file: "index.html",
      line: 1,
      column: 2,
      html: "<p>hi</p>",
      htmlFrom: 0,
      keys: "Enter",
      view: "edit",
      problems: ["minor"],
    };

    // off() when feedback on vs off
    assert((await sendOp.off!(ada)) === null, "send_feedback off is null when enabled");
    await Effect.runPromise(s.dir.config.set(ada.who, "feedback", false));
    assert((await sendOp.off!(ada)) === "Feedback is off on this server.", "send_feedback off message");
    await Effect.runPromise(s.dir.config.set(ada.who, "feedback", true));

    // Auth guard: empty login & ANYONE -> 401
    const noLogin = await safe(() => runOperation(sendOp, { text: "hi" }, { ...ada, who: { login: "" } }));
    assert(!noLogin.ok && noLogin.status === 401 && noLogin.message === "Sign in to send feedback.", "empty login 401");
    const anyoneLogin = await safe(() => runOperation(sendOp, { text: "hi" }, { ...ada, who: { login: ANYONE } }));
    assert(!anyoneLogin.ok && anyoneLogin.status === 401, "ANYONE login 401");

    // Text validation: omitted / blank exact message, exact FEEDBACK_MAX succeeds, +1 fails
    const noText = await safe(() => runOperation(sendOp, {}, ada));
    assert(!noText.ok && noText.status === 400 && noText.message === "Write the feedback first.", "omitted text exact 400");
    const exactMax = (await runOperation(sendOp, { text: "z".repeat(FEEDBACK_MAX) }, ada)) as {
      sent: boolean;
      id: string;
      message: string;
    };
    assert(
      exactMax.sent === true && exactMax.id.startsWith("fb-") && !exactMax.message.includes(WITH_CONTEXT),
      "exact FEEDBACK_MAX succeeds"
    );

    // feedback_context on vs off + page precedence (args.page ?? context.page ?? caller.here)
    await Effect.runPromise(s.dir.config.set(ada.who, "feedback_context", true));
    const bobWithCtx: Caller = {
      dir: s.dir,
      who: { login: "bob", via: "mcp" },
      name: "Bob",
      origin: ROOT,
      here: "/bob/here-page",
      page: pageCtx,
    };
    const rCtx = (await runOperation(sendOp, { text: "from ctx" }, bobWithCtx)) as { id: string; message: string; sent: boolean };
    assert(rCtx.sent === true && rCtx.message.includes(WITH_CONTEXT), "feedback_context on appends WITH_CONTEXT");

    const rExplicitPage = (await runOperation(sendOp, { text: "explicit page", page: "/bob/explicit" }, bobWithCtx)) as { id: string };

    // Disable feedback_context -> context null, no WITH_CONTEXT, falls back to caller.here
    await Effect.runPromise(s.dir.config.set(ada.who, "feedback_context", false));
    const rNoCtx = (await runOperation(sendOp, { text: "no ctx" }, bobWithCtx)) as { id: string; message: string };
    assert(!rNoCtx.message.includes(WITH_CONTEXT), "feedback_context off omits WITH_CONTEXT");

    // Verify stored rows via feedback list + answerOf formatting
    const listed = (await runOperation(listOp, {}, ada)) as {
      feedback: { id: string; page: string | null; from: { login: string; name: string; via?: string } | null; context?: unknown }[];
    };
    const rowCtx = listed.feedback.find((f) => f.id === rCtx.id)!;
    const rowExp = listed.feedback.find((f) => f.id === rExplicitPage.id)!;
    const rowNoCtx = listed.feedback.find((f) => f.id === rNoCtx.id)!;
    assert(
      rowCtx.page === "/bob/ctx-page" && rowCtx.from?.via === "mcp" && rowCtx.from.name === "Bob" && Boolean(rowCtx.context),
      "context page precedence & via & context"
    );
    assert(rowExp.page === "/bob/explicit", "args.page beats context.page");
    assert(rowNoCtx.page === "/bob/here-page" && !("context" in rowNoCtx), "caller.here fallback & omits context");

    // statusOf exact error message
    const badSt = await safe(() => runOperation(listOp, { status: "bogus" }, ada));
    assert(!badSt.ok && badSt.status === 400 && badSt.message === "status: unresolved or resolved.", "statusOf exact 400");

    // answerOf with anonymous row (login="") and missing name (name=null -> login fallback) and missing via
    const mockFbDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      feedback: {
        list: () =>
          Effect.succeed<FeedbackRow[]>([
            {
              id: "fb-anon",
              text: "old",
              login: "",
              name: null,
              avatar: null,
              via: null,
              page: null,
              at: 1000,
              status: "unresolved",
              context: null,
            },
            {
              id: "fb-noname",
              text: "hi",
              login: "ghost",
              name: null,
              avatar: null,
              via: null,
              page: "/p",
              at: 2000,
              status: "unresolved",
              context: null,
            },
          ]),
        setStatus: (_w: unknown, id: string, status: "unresolved" | "resolved") =>
          Effect.succeed<FeedbackRow>({
            id,
            text: "t",
            login: "ada",
            name: "Ada",
            avatar: null,
            via: null,
            page: null,
            at: 3000,
            status,
            context: null,
          }),
      },
    });
    const mockList = (await runOperation(listOp, { status: "unresolved" }, { ...ada, dir: mockFbDir })) as {
      feedback: { id: string; from: { login: string; name: string; via?: string } | null; context?: unknown }[];
    };
    assert(mockList.feedback[0]!.from === null && !("context" in mockList.feedback[0]!), "answerOf anonymous from: null");
    assert(
      mockList.feedback[1]!.from?.login === "ghost" &&
        mockList.feedback[1]!.from.name === "ghost" &&
        !("via" in mockList.feedback[1]!.from),
      "answerOf name fallback to login & omits via"
    );

    // set_feedback missing id passes "" cleanly
    const setEmptyId = (await runOperation(setOp, { status: "resolved" }, { ...ada, dir: mockFbDir })) as { id: string; status: string };
    assert(setEmptyId.id === "" && setEmptyId.status === "resolved", "set_feedback missing id passes empty string");
  } finally {
    await disposeServer(s);
  }
}
