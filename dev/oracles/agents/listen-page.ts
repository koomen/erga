// Drive the real reader and agent pane together. The two ends of the test port deliver synchronously,
// so the trace distinguishes a leak out of the page from the shell ignoring an edit after closing.
import { mountListen } from "../../../client/agent/listen.ts";
import { watchTyping } from "../../../page-runtime/reader/listen.ts";

export type Scenario = "typing" | "synthetic" | "page" | "origin" | "forged" | "locked" | "reading" | "closed" | "tagged" | "reply";

export async function listenPage(s: Scenario) {
  const trace: string[] = [];
  const shell = "https://shell.example.com",
    parent = {},
    body = new EventTarget();
  const handlers = new Map<string, (event: unknown) => void>();
  const timers: (() => void)[] = [];
  const button = { setAttribute() {}, toggleAttribute() {}, onclick() {} };
  class Port {
    onmessage?: (e: { data: unknown }) => void;
    postMessage(data: unknown) {
      trace.push(this.onmessage ? "record" : "leak");
      this.onmessage?.({ data });
    }
    close() {}
  }
  class Input extends Event {
    get data() {
      return "Friday";
    }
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
  const range = {
    startContainer: { parentElement: block },
    cloneRange: () => range,
    setStart() {},
    setEnd() {},
    toString: () => "",
  };
  function connect(ports: Port[], source = parent, origin = shell, isTrusted = true) {
    handlers.get("message")!({ data: { type: "erga-listen" }, ports, source, origin, isTrusted });
  }
  const events = {
    addEventListener(type: string, handler: (event: unknown) => void) {
      handlers.set(type, handler);
      if (type == "beforeinput") body.addEventListener(type, handler);
    },
  };
  const env = {
    parent,
    MessagePort: Port,
    MessageChannel: class {
      port1 = new Port();
      port2 = this.port1;
    },
    Event: class {
      stopImmediatePropagation() {}
    },
    InputEvent: Input,
    Element: class {},
    getSelection: () => ({ rangeCount: 1, getRangeAt: () => range }),
    document: {
      body: Object.assign(body, { classList: { contains: (name: string) => name == "erga-editing" && s != "closed" } }),
      createElement: () => button,
      querySelector: () => null,
      querySelectorAll: () => [{ textContent: "When?" }, block],
    },
    window: events,
    ergaFrames: { send: (_: unknown, ports: Port[] = []) => connect(ports) },
  };
  const saved = Object.keys(env).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  try {
    for (const [k, value] of Object.entries(env)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
    watchTyping(shell, () => s != "reading");
    // The shell has its own window. Its message listener must not replace the page's.
    Object.defineProperty(globalThis, "window", { value: { addEventListener() {}, setTimeout: (fn: () => void) => timers.push(fn) } });
    const pane = mountListen(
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
    if (s == "tagged" || s == "reply") {
      const text = s == "tagged" ? "@agent go" : "Friday";
      // A successful tagged post already started one turn on the server.
      if (s == "tagged") trace.push("send " + text);
      pane.onComment!(text, {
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
      if (s == "forged") connect([new Port()], parent, shell, false);
      if (s == "synthetic") body.dispatchEvent(new Input("beforeinput"));
      else handlers.get("beforeinput")!({ target: body, isTrusted: true, inputType: "insertText", getTargetRanges: () => [] });
      for (const expire of timers) expire();
    }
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
