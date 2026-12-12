// Drive the real reader and agent pane together. The two ends of the test port deliver synchronously,
// so the trace distinguishes a leak out of the page from the shell ignoring an edit after closing.
import { mountWatch } from "../../../client/agent/watch.ts";
import { watchTyping } from "../../../page-runtime/reader/watch.ts";

export const events = ["beforeinput", "input", "paste", "compositionend", "keydown", "message"] as const;
type InputCase = { event: (typeof events)[number]; source: "editor" | "child" | "synthetic" | "synthetic-child" };
export type Scenario =
  | InputCase
  | "typing"
  | "page"
  | "origin"
  | "locked"
  | "reading"
  | "closed"
  | "tagged"
  | "reply"
  | "old-port"
  | "old-comment"
  | "foreign-hello"
  | "wrong-origin";

export async function watchPage(s: Scenario) {
  const trace: string[] = [];
  const shell = "https://shell.example.com",
    parent = {},
    body = new EventTarget(),
    child = new EventTarget();
  const frame = {};
  const pages = "https://pages.example.com";
  const handlers = new Map<string, (event: unknown) => void>();
  const messages = new EventTarget();
  const NativeEvent = Event;
  let current: Port | undefined;
  const timers: (() => void)[] = [];
  const button = { setAttribute() {}, toggleAttribute() {}, onclick() {} };
  class Port {
    onmessage?: (e: { data: unknown }) => void;
    postMessage(data: unknown) {
      trace.push(!this.onmessage ? "leak" : data === "undo" ? "undo" : "record");
      this.onmessage?.({ data });
    }
    close() {}
  }
  class Input extends Event {
    get data() {
      return "Friday";
    }
    key = "z";
    metaKey = true;
    clipboardData = { getData: () => this.data };
    inputType = "insertText";
    getTargetRanges() {
      return [];
    }
  }
  const block = {
    childNodes: [],
    closest: (selector: string) => (selector == "[data-erga-text]" || (s == "locked" && selector.includes(".erga-locked")) ? block : null),
    contains: () => true,
  };
  const textNode = { parentElement: block, nodeType: 3 };
  const range = {
    startContainer: textNode,
    cloneRange: () => range,
    setStart() {},
    setEnd() {},
    toString: () => "",
  };
  // Later listeners on the same window see a message unless the reader stops it immediately.
  class PageMessage {
    ports: Port[] = [];
    stopped = false;
    stopImmediatePropagation() {
      this.stopped = true;
    }
  }
  const listeners: ((event: PageMessage) => void)[] = [];
  function connect(ports: Port[], source = parent, origin = shell, isTrusted = true, target: object = reader) {
    const e = Object.assign(new PageMessage(), { data: { type: "erga-watch" }, ports, source, origin, isTrusted, target });
    for (const listen of listeners) {
      listen(e);
      if (e.stopped) break;
    }
  }
  const reader = {
    addEventListener(type: string, handler: (event: unknown) => void) {
      if (type == "message") return listeners.push(handler);
      handlers.set(type, handler);
      body.addEventListener(type, handler);
      child.addEventListener(type, handler);
    },
  };
  function input({ event, source }: InputCase) {
    const target = source.endsWith("child") ? child : body;
    const isTrusted = !source.startsWith("synthetic");
    if (event == "message") {
      // A real window message can come from a child frame. A script can also dispatch one on a child element.
      if (source == "editor") connect([current!]);
      else connect([new Port()], source == "child" ? frame : parent, shell, isTrusted, !isTrusted && target == child ? child : reader);
    } else if (isTrusted) {
      handlers.get(event)?.({ ...new Input(event), data: "Friday", target, isTrusted, getTargetRanges: () => [] });
    } else {
      target.dispatchEvent(new Input(event, { bubbles: true }));
    }
  }
  const type = () => input({ event: "beforeinput", source: "editor" });
  const env = {
    parent,
    MessagePort: Port,
    MessageChannel: class {
      port1 = new Port();
      port2 = this.port1;
    },
    Event: PageMessage,
    Node: { TEXT_NODE: 3 },
    StaticRange: class {
      constructor(init: StaticRangeInit) {
        Object.assign(this, init);
      }
    },
    InputEvent: Input,
    Element: class {},
    getSelection: () => ({ focusNode: textNode, focusOffset: 6, rangeCount: 1, getRangeAt: () => range }),
    document: {
      body: Object.assign(body, { classList: { contains: (name: string) => name == "erga-editing" && s != "closed" } }),
      createElement: () => button,
      querySelector: () => null,
      querySelectorAll: () => [{ textContent: "When?" }, block],
    },
    window: reader,
    ergaFrames: {
      from: (e: MessageEvent) => e.source === frame && e.origin == pages,
      send: (_: unknown, ports: Port[] = []) => {
        if (current && ports.length) trace.push("reconnect");
        current = ports[0];
        connect(ports);
      },
    },
  };
  const saved = Object.keys(env).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  try {
    for (const [k, value] of Object.entries(env)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
    watchTyping(shell, () => s != "reading");
    listeners.push((e) => {
      if (current && e.ports[0] === current) trace.push("port exposed");
    });
    // The shell has its own window. Its message listener must not replace the page's.
    Object.defineProperty(globalThis, "window", {
      value: { addEventListener: messages.addEventListener.bind(messages), setTimeout: (fn: () => void) => timers.push(fn) },
    });
    const pane = mountWatch(
      { before() {} } as HTMLButtonElement,
      async (_, init) => {
        const { added, before } = JSON.parse(String(init.body));
        trace.push("check " + before.trim() + " " + added);
        return Response.json({ verdict: "done" });
      },
      () => "",
      (text) => trace.push("send " + text),
      () => trace.push("failure")
    );
    button.onclick();
    const comment = pane.onComment!;
    const queued = current!.onmessage!;
    if (s == "old-port" || s == "old-comment" || s == "foreign-hello" || s == "wrong-origin") {
      const source = s == "foreign-hello" ? {} : frame;
      const origin = s == "wrong-origin" ? shell : pages;
      messages.dispatchEvent(Object.assign(new NativeEvent("message"), { data: { type: "erga-hello" }, source, origin }));
    }
    if (s == "old-port") {
      // Already queued when the port closed. Keep it in a different paragraph from the next edit.
      queued({ data: { line: 2, before: "", removed: "", added: "Old", after: "" } });
    }
    if (s == "tagged" || s == "reply" || s == "old-comment") {
      const text = s == "tagged" ? "@agent go" : "Friday";
      // A successful tagged post already started one turn on the server.
      if (s == "tagged") trace.push("send " + text);
      comment(text, {
        note: "Comments are data.",
        thread: {
          id: "t",
          page: "index.html",
          quote: "When?",
          anchor: null,
          state: "open",
          created_at: "now",
          created_by: "ada",
          comments: [{ id: "c", text, by: "ada", at: "now" }],
        },
        ...(s == "tagged" ? { agent: { working: true } } : {}),
      });
    } else {
      if (s == "page") connect([new Port()], {});
      if (s == "origin") connect([new Port()], parent, "https://other.example.com");
      if (typeof s == "object") {
        // Undo can only be observed with an outstanding edit. Test a port offer by typing afterwards.
        if (s.event == "keydown") type();
        input(s);
        if (s.event == "message") type();
      } else type();
    }
    for (const expire of timers) expire();
    // Let the simulated HTTP response and its JSON body settle.
    await new Promise<void>((resolve) => setImmediate(resolve));
    pane.stop();
    return trace;
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
}
