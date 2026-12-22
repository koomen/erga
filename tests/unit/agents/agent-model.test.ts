// The agent loop on the real model's path (agents/run.ts, agents/model-turn.ts, agents/models.ts: Effect AI's Anthropic provider), with
// fetch answering in the API's place: what the request carries (fast mode's speed, adaptive thinking, the
// effort, the tools' JSON Schema, a picture in a tool's result, the prompt cache's marks), and the
// streamed answer in the transcript and the messages.

import { afterAll, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { ChatMessage, ChatStore, StoredChat } from "../../../agents/checkpoint";
import { toolMessage, type AgentTool } from "../../../agents/agent-tool";
import { startLoop } from "../../../agents/run";
import type { LogEvent } from "../../../contracts/http/agent-log";
import { fromBase64 } from "../../../shared/bytes";
import { pictureSize } from "../../../shared/picture";
import { pngOf } from "../../helpers/png";
import type { Clock } from "effect/Clock";
import { withTestTime } from "../../helpers/test-time";
import { until } from "../../helpers/until";

// One stub for the file: Effect's fetch client keeps the fetch it first sees, so each test sets `answer`.
const real = globalThis.fetch;
const requests: { headers: Headers; body: Record<string, unknown> }[] = [];
let answer: () => Response | Promise<Response> = () => {
  throw new Error("no answer set");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  requests.push({ headers: req.headers, body: (await req.json()) as Record<string, unknown> });
  return answer();
}) as typeof fetch;
afterAll(() => {
  globalThis.fetch = real;
});

/** An SSE answer of the Messages API: `blocks` in order, then the stop. */
function sse(
  blocks: (
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: object }
    | { type: "thinking"; thinking: string; signature: string }
  )[],
  stop: string
) {
  const ev = (data: object) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`;
  let body = ev({
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  blocks.forEach((b, index) => {
    if (b.type == "text") {
      body += ev({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      body += ev({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else if (b.type == "thinking") {
      body += ev({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      body += ev({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
      body += ev({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } });
    } else {
      body += ev({ type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      body += ev({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    body += ev({ type: "content_block_stop", index });
  });
  body += ev({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  body += ev({ type: "message_stop" });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** A picture of one pixel (PNG), in base64. */
const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("a turn on Opus in fast mode: the request, the streamed text and thinking, a tool call with a picture, and the reply", async () => {
  requests.length = 0;
  const answers = [
    sse(
      [
        { type: "thinking", thinking: "Read it.", signature: "sig-1" },
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.png" } },
      ],
      "tool_use"
    ),
    sse([{ type: "text", text: "It shows a dot." }], "end_turn"),
  ];
  answer = () => answers.shift()!;

  const read: AgentTool = {
    name: "read",
    description: "Reads a file.",
    parameters: Schema.Struct({ path: Schema.String.annotate({ description: "The file" }) }),
    execute: async (_id, p) => ({
      content: [
        { type: "text", text: `${p.path}: 1 pixel` },
        { type: "image", data: DOT, mimeType: "image/png" },
      ],
    }),
  };
  const events: LogEvent[] = [];
  const loop = startLoop({
    cfg: { own: {}, server: { anthropic: Redacted.make("sk-test") }, mode: "server", off: [], model: "opus-fast", effort: "high" },
    stored: null,
    store: null,
    meta: {},
    tag: "editor",
    hooks: { about: (_n, a) => (a as { path?: string }).path ?? null },
  });
  const whoami: AgentTool = {
    name: "whoami",
    description: "Who you are.",
    parameters: Schema.Struct({}),
    execute: async () => ({ content: [{ type: "text", text: "Ada" }] }),
  };
  loop.start(loop.cfg!, "You edit documents.", [read, whoami]);
  const done = new Promise<void>((resolve) =>
    loop.subscribe((ev) => {
      events.push(ev);
      if (ev.t == "busy" && !ev.busy) resolve();
    })
  );
  loop.prompt("What does a.png show?", null, []);
  await done;

  expect(requests.length).toBe(2);
  const [first, second] = requests;
  expect(first.headers.get("x-api-key")).toBe("sk-test");
  // Opus 5.5 takes the speed with no beta header (only Opus 5 and Opus 4.8 need fast-mode-2026-02-01).
  expect(first.headers.get("anthropic-beta") ?? "").not.toContain("fast-mode");
  expect(first.body).toMatchObject({
    model: "claude-opus-5-5",
    max_tokens: 64_000,
    stream: true,
    speed: "fast",
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
  });
  expect(first.body.system).toEqual([{ type: "text", text: "You edit documents.", cache_control: { type: "ephemeral" } }]);
  const tools = first.body.tools as { name: string; input_schema: unknown }[];
  expect(tools[0]).toMatchObject({
    name: "read",
    description: "Reads a file.",
    input_schema: { type: "object", properties: { path: { type: "string", description: "The file" } }, required: ["path"] },
  });
  // A tool with no arguments: an object with none (the API refuses any other schema).
  expect(tools[1]).toMatchObject({ name: "whoami", input_schema: { type: "object", properties: {} } });
  // The second turn: the thinking with its signature, the call, and its result with the picture.
  const msgs = second.body.messages as { role: string; content: Record<string, unknown>[] }[];
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(msgs[1].content).toEqual([
    { type: "thinking", thinking: "Read it.", signature: "sig-1" },
    { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.png" } },
  ]);
  expect(msgs[2].content[0]).toMatchObject({
    type: "tool_result",
    tool_use_id: "toolu_1",
    is_error: false,
    content: [
      { type: "text", text: "a.png: 1 pixel" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: DOT } },
    ],
    cache_control: { type: "ephemeral" },
  });
  // What the panel saw, as it streamed.
  expect(events.filter((e) => e.t != "busy").map((e) => e.t)).toEqual(["user", "thinking", "tool", "tool", "text"]);
  expect(events.find((e) => e.t == "tool" && e.status == "done")).toMatchObject({ name: "read", path: "a.png" });
  expect(loop.log.items.at(-1)).toMatchObject({ kind: "assistant", text: "It shows a dot." });
  expect(loop.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(loop.model).toBe("Opus 5.5 fast");
});

test("Opus 5.5 at normal speed has no fast mode; an API error shows in the transcript in the API's words, and the run ends", () =>
  withTestTime(async ({ clock, sleeping, advance }) => {
    requests.length = 0;
    answer = () => Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 });
    const events: LogEvent[] = [];
    const loop = startLoop({
      cfg: { own: {}, server: { anthropic: Redacted.make("sk-test") }, mode: "server", off: [], model: "opus", effort: "medium" },
      stored: null,
      store: null,
      meta: {},
      tag: "page",
      hooks: { about: () => null },
      clock,
    });
    loop.start(loop.cfg!, "You help admins.", []);
    const done = new Promise<void>((resolve) =>
      loop.subscribe((ev) => {
        events.push(ev);
        if (ev.t == "busy" && !ev.busy) resolve();
      })
    );
    loop.prompt("Hi", null, []);
    for (const [i, delay] of [500, 1000].entries()) {
      await sleeping(delay);
      await advance(delay - 1);
      expect(requests.length).toBe(i + 1);
      await advance(1);
    }
    await done;
    expect(requests[0].body.model).toBe("claude-opus-5-5");
    expect(requests[0].body.speed).toBeUndefined();
    expect(requests[0].headers.get("anthropic-beta") ?? "").not.toContain("fast-mode");
    const error = events.find((e) => e.t == "error") as { text: string } | undefined;
    // An overload may pass: the loop asked three times, then the run ended, and the panel says how to go on.
    expect(requests.length).toBe(3);
    expect(error?.text).toBe('Internal provider error: Overloaded. The agent asked 3 times. Say "go on" to try again.');
    expect(loop.log.busy).toBe(false);
  }));

/**
 * A loop on Opus with the server's key, and its events; `turn` sends a message and waits for the run's end. `side`: its
 * system prompt, tools and store, when the test is about them.
 */
function opus(stored: StoredChat | null = null, side: { clock?: Clock; prompt?: string; tools?: AgentTool[]; store?: ChatStore } = {}) {
  requests.length = 0;
  const events: LogEvent[] = [];
  const loop = startLoop({
    cfg: { own: {}, server: { anthropic: Redacted.make("sk-test") }, mode: "server", off: [], model: "opus", effort: "medium" },
    stored,
    store: side.store ?? null,
    meta: {},
    tag: "page",
    hooks: { about: () => null },
    clock: side.clock,
  });
  loop.start(loop.cfg!, side.prompt ?? "You help.", side.tools ?? []);
  loop.subscribe((ev) => void events.push(ev));
  const turn = async (text: string) => {
    const from = events.length;
    loop.prompt(text, null, []);
    await until(() => events.slice(from).some((e) => e.t == "busy" && !e.busy));
    return events.slice(from);
  };
  const errors = (evs: LogEvent[]) => evs.flatMap((e) => (e.t == "error" ? [e.text] : []));
  return { loop, turn, errors };
}

type Block = { type: string; source?: { data: string }; content?: Block[] | string };
/**
 * The API's own rule for pictures (its Vision guide, and the error of production): 8000 px a side, and 3000 px in a
 * request with more than 20 pictures, a tool's too. The refusal, in the API's words, or null.
 */
function refusedPicture(body: Record<string, unknown>): Response | null {
  const found: { at: string; side: number }[] = [];
  const see = (b: Block, at: string) => {
    const size = b.type == "image" ? pictureSize(fromBase64(b.source!.data)) : null;
    if (size) found.push({ at, side: Math.max(size.width, size.height) });
    if (b.type == "tool_result" && Array.isArray(b.content)) b.content.forEach((c, k) => see(c, `${at}.content.${k}`));
  };
  (body.messages as { content: Block[] | string }[]).forEach((m, i) => {
    if (Array.isArray(m.content)) m.content.forEach((b, j) => see(b, `messages.${i}.content.${j}`));
  });
  const many = found.length > 20;
  const bad = found.find((f) => f.side > (many ? 3000 : 8000));
  if (!bad) return null;
  const message = `${bad.at}.image.source.base64.data: At least one of the image dimensions exceed max allowed size${many ? " for many-image requests: 3000 pixels" : ": 8000 pixels"}`;
  return Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status: 400, headers: { "request-id": "req_test" } }
  );
}

/** A conversation as the store kept it: a message, then `pictures` view_page calls, each with its picture. */
function looked(pictures: string[]): StoredChat {
  const messages: ChatMessage[] = [{ role: "user", content: "Look at the page." }];
  pictures.forEach((data, i) => {
    messages.push({
      role: "assistant",
      content: [{ type: "tool-call", id: `toolu_${i}`, name: "page", params: {}, providerExecuted: false }],
    });
    messages.push(toolMessage(`toolu_${i}`, "page", { content: [{ type: "image", data, mimeType: "image/png" }] }, false));
  });
  messages.push({ role: "assistant", content: [{ type: "text", text: "I looked." }] });
  return { messages, log: [], state: { running: false, queued: [], calls: {}, model: "opus", bound: null, stable: 0, meta: {}, at: 0 } };
}

test("a long conversation with a whole page's picture from before the rule: the request stays inside the API's limits", async () => {
  // 21 pictures, one of them 1280×4200 px: the request that production refused (the report).
  const { loop, turn, errors } = opus(looked([...Array.from({ length: 20 }, () => pngOf(1280, 800)), pngOf(1280, 4200)]));
  answer = () => refusedPicture(requests.at(-1)!.body) ?? sse([{ type: "text", text: "On it." }], "end_turn");
  expect(errors(await turn("Go on."))).toEqual([]);
  expect(loop.log.items.at(-1)).toMatchObject({ kind: "assistant", text: "On it." });
  // The tall picture has words in its place, with its size; the others went as they are.
  const sent = JSON.stringify(requests[0].body.messages);
  expect(sent.split('"type":"image"').length - 1).toBe(20);
  expect(sent).toContain("[A picture was here. It is 1280×4200 px: more than the 3000 px a side that the model takes.");
});

test("a request that the API refuses ends the turn with the API's words and how to go on, and the next message is taken", async () => {
  const { loop, turn, errors } = opus();
  const refusal = { type: "invalid_request_error", message: "messages.0.content: something the API does not take" };
  answer = () => Response.json({ type: "error", error: refusal }, { status: 400 });
  const said = errors(await turn("Hi"));
  // A refused request does not pass a moment later: asked one time.
  expect(requests.length).toBe(1);
  expect(said.length).toBe(1);
  expect(said[0]).toContain("messages.0.content: something the API does not take");
  expect(said[0]).toEndWith(
    'Erga sent a request that the model\'s API does not accept. Say "go on" to try again. If the same error comes back, start a new conversation (the + above).'
  );
  expect(loop.log.busy).toBe(false);
  // The person goes on: the agent takes the message, and answers.
  answer = () => sse([{ type: "text", text: "Here." }], "end_turn");
  expect(errors(await turn("go on"))).toEqual([]);
  expect(loop.log.items.at(-1)).toMatchObject({ kind: "assistant", text: "Here." });
  expect(loop.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
});

/** An SSE answer cut after its start: `text` streamed (or none), then `end` (an error event), or nothing: the connection closed. */
function cut(text: string | null, end?: object) {
  const whole = sse(text == null ? [] : [{ type: "text", text }], "end_turn");
  return whole.text().then((body) => {
    const kept = body.slice(0, body.indexOf(text == null ? "event: message_delta" : "event: content_block_stop"));
    return new Response(kept + (end ? `event: error\ndata: ${JSON.stringify(end)}\n\n` : ""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
}
const OVERLOADED = { type: "error", error: { type: "overloaded_error", message: "Overloaded" }, request_id: "req_1" };

test("an overload that passes: the loop asks again, and the turn goes on with no error", () =>
  withTestTime(async ({ clock, sleeping, advance }) => {
    const { loop, turn, errors } = opus(null, { clock });
    // First the HTTP answer 529; then an error at the start of the stream, before any text; then the answer.
    const answers: (() => Response | Promise<Response>)[] = [
      () => Response.json(OVERLOADED, { status: 529 }),
      () => cut(null, OVERLOADED),
      () => sse([{ type: "text", text: "Here." }], "end_turn"),
    ];
    answer = () => answers.shift()!() as Response;
    const result = turn("Hi");
    for (const delay of [500, 1000]) {
      await sleeping(delay);
      await advance(delay);
    }
    expect(errors(await result)).toEqual([]);
    expect(requests.length).toBe(3);
    expect(loop.log.items.at(-1)).toMatchObject({ kind: "assistant", text: "Here." });
  }));

test("reset interrupts a pending model retry", () =>
  withTestTime(async ({ clock, sleeping, advance }) => {
    const { loop } = opus(null, { clock });
    answer = () => Response.json(OVERLOADED, { status: 529 });
    loop.prompt("Hi", null, []);
    await sleeping(500);
    await loop.reset();
    await advance(1500);
    expect(requests.length).toBe(1);
    expect(loop.log.busy).toBe(false);
  }));

test("an answer that stops in the middle ends the turn with a reason, never in silence", async () => {
  const { loop, turn, errors } = opus();
  // An error after text: the text shows already, so the loop does not ask again.
  answer = () => cut("Half an ans", OVERLOADED) as unknown as Response;
  expect(errors(await turn("Hi"))).toEqual(['Overloaded. Say "go on" to try again.']);
  expect(requests.length).toBe(1);
  // The connection closes with no end.
  answer = () => cut("Half an ans") as unknown as Response;
  expect(errors(await turn("go on"))).toEqual(['The connection to the model closed before its answer ended. Say "go on" to try again.']);
  // The model's answer reaches its length limit: what came stays, and the panel says why it stops.
  answer = () => sse([{ type: "text", text: "A long ans" }], "max_tokens");
  expect(errors(await turn("go on"))).toEqual(['The model\'s answer reached its length limit, and stops here. Say "go on" to continue.']);
  expect(loop.messages.at(-1)).toMatchObject({ role: "assistant" });
  // The model declines.
  answer = () => sse([], "refusal");
  expect(errors(await turn("go on"))).toEqual([
    "The model declined to answer this. Ask in another way, or start a new conversation (the + above).",
  ]);
  expect(loop.log.busy).toBe(false);
});

type Sent = { system: { text: string }[]; tools?: { name: string; description: string }[]; thinking?: { block_binding?: object } };
/** What the API binds a thinking block to, beside the messages before it: the system prompt and the tools. */
const sideOf = (body: Record<string, unknown>) => {
  const b = body as Sent;
  return JSON.stringify([b.system.map((s) => s.text), (b.tools ?? []).map((t) => [t.name, t.description]).sort()]);
};
/** The side each signature was made under. */
const made = new Map<string, string>();
/** The thinking blocks a request carries, by signature. */
const thinkingIn = (body: Record<string, unknown>) =>
  (body.messages as { content: { type: string; signature?: string }[] | string }[]).flatMap((m) =>
    Array.isArray(m.content) ? m.content.flatMap((b) => (b.type == "thinking" ? [b.signature!] : [])) : []
  );
/**
 * The API's check of preserved thinking, with production's own refusal (the report): a thinking block made under
 * another system prompt or tool list fails the request, unless the request asks the API to drop such a block.
 */
function refusedThinking({ headers, body }: (typeof requests)[number]): Response | null {
  const drops =
    (headers.get("anthropic-beta") ?? "").includes("thinking-binding-controls-2026-08-01") &&
    JSON.stringify((body as Sent).thinking?.block_binding) == '{"prefix_mismatch_behavior":"drop_block"}';
  if (drops || thinkingIn(body).every((sig) => made.get(sig) == sideOf(body))) return null;
  const message =
    'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block". That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header. The `system` prompt and the `tools` list both differ from when this block was created.';
  return Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status: 400, headers: { "request-id": "req_test" } }
  );
}
/** The API with that check: each answer of `answers` in turn, its thinking bound to the request's side. */
function bindingApi(answers: Parameters<typeof sse>[]) {
  answer = () => {
    const req = requests.at(-1)!;
    const refused = refusedThinking(req);
    if (refused) return refused;
    const [blocks, stop] = answers.shift()!;
    for (const b of blocks) if (b.type == "thinking") made.set(b.signature, sideOf(req.body));
    return sse(blocks, stop);
  };
}
/** A store in memory, and the conversation it holds once a run's last save is in. */
function memory() {
  let chat: StoredChat | null = null;
  const store: ChatStore = {
    load: async () => chat,
    save: async (c) => {
      chat = {
        messages: [...(chat?.messages ?? []).slice(0, c.messages.from), ...c.messages.items],
        log: [...(chat?.log ?? []).slice(0, c.log.from), ...c.log.items],
        state: c.state,
      };
    },
    clear: async () => void (chat = null),
  };
  return {
    store,
    settled: (messages: number) => until(() => (chat && !chat.state.running && chat.messages.length == messages ? chat : null)),
  };
}
const READ: AgentTool = {
  name: "read",
  description: "Reads a file.",
  parameters: Schema.Struct({ path: Schema.String }),
  execute: async () => ({ content: [{ type: "text", text: "A file." }] }),
};

test("a conversation from before a deploy that changed the prompt and the tools goes on, with no error (the report)", async () => {
  // The conversation as production's store had it: thinking made under the old prompt and tools, and a state that
  // does not say which (it is from before `bound`).
  made.set("sig-old", "the side before the deploy");
  const stored: StoredChat = {
    messages: [
      { role: "user", content: "Hi" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Greet them.", options: { anthropic: { info: { type: "thinking", signature: "sig-old" } } } },
          { type: "text", text: "Hello." },
        ],
      },
    ],
    log: [],
    state: { running: false, queued: [], calls: {}, model: "opus", stable: 0, meta: {}, at: 0 } as never,
  };
  const { loop, turn, errors } = opus(stored, { prompt: "You help, in the new way.", tools: [READ] });
  bindingApi([[[{ type: "text", text: "Here." }], "end_turn"]]);
  expect(errors(await turn("And now?"))).toEqual([]);
  expect(loop.log.items.at(-1)).toMatchObject({ kind: "assistant", text: "Here." });
  // The old thinking stayed out of the request; the words of that turn went.
  expect(thinkingIn(requests[0].body)).toEqual([]);
  expect(JSON.stringify(requests[0].body.messages)).toContain("Hello.");
});

test("thinking goes back to the model while the prompt and tools stay; after they change, only the thinking made since", async () => {
  const { store, settled } = memory();
  // The first server: a turn with thinking and a tool call. The thinking goes back with the tool's result.
  let agent = opus(null, { store, tools: [READ] });
  bindingApi([
    [
      [
        { type: "thinking", thinking: "Read it.", signature: "sig-1" },
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a" } },
      ],
      "tool_use",
    ],
    [[{ type: "text", text: "Read." }], "end_turn"],
  ]);
  expect(agent.errors(await agent.turn("Read a."))).toEqual([]);
  expect(thinkingIn(requests[1].body)).toEqual(["sig-1"]);

  // A restart with the same prompt and tools: the thinking still goes back.
  agent = opus(await settled(4), { store, tools: [READ] });
  bindingApi([
    [
      [
        { type: "thinking", thinking: "Answer.", signature: "sig-2" },
        { type: "text", text: "Yes." },
      ],
      "end_turn",
    ],
  ]);
  expect(agent.errors(await agent.turn("Sure?"))).toEqual([]);
  expect(thinkingIn(requests[0].body)).toEqual(["sig-1"]);

  // A deploy changed the prompt: the old thinking stays out, and the thinking made since goes back.
  agent = opus(await settled(6), { store, prompt: "You help, in the new way.", tools: [READ] });
  bindingApi([
    [
      [
        { type: "thinking", thinking: "Read b.", signature: "sig-3" },
        { type: "tool_use", id: "toolu_2", name: "read", input: { path: "b" } },
      ],
      "tool_use",
    ],
    [[{ type: "text", text: "Read b." }], "end_turn"],
  ]);
  expect(agent.errors(await agent.turn("Read b."))).toEqual([]);
  expect(requests.map((r) => thinkingIn(r.body))).toEqual([[], ["sig-3"]]);
  // The same after one more restart: the store knows where the new thinking starts.
  agent = opus(await settled(10), { store, prompt: "You help, in the new way.", tools: [READ] });
  bindingApi([[[{ type: "text", text: "Done." }], "end_turn"]]);
  expect(agent.errors(await agent.turn("Thanks."))).toEqual([]);
  expect(thinkingIn(requests[0].body)).toEqual(["sig-3"]);
});
