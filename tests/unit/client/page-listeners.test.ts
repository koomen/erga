/// <reference path="../../../client/inline/globals.d.ts" />
// Deterministic unit tests for listener teardown in client/shell/page-frame.ts and client/shell/page-tools.ts.
import { describe, expect, test } from "bun:test";
import { mountPageFrame, type PageFrameConfig } from "../../../client/shell/page-frame";
import { PageTools } from "../../../client/shell/page-tools";

const ORIGIN = "https://doc1.pages.example.net";

interface TrackedTarget extends EventTarget {
  readonly activeCount: () => number;
  readonly activeTypes: () => string[];
}

function makeTrackedTarget(): TrackedTarget {
  const target = new EventTarget();
  const active = new Map<string, number>();
  const origAdd = target.addEventListener.bind(target);
  const origRemove = target.removeEventListener.bind(target);

  const dec = (type: string) => {
    const n = (active.get(type) ?? 1) - 1;
    if (n <= 0) active.delete(type);
    else active.set(type, n);
  };

  target.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    origAdd(type, listener, options);
    const signal = typeof options == "object" ? options?.signal : undefined;
    if (signal?.aborted) return;
    active.set(type, (active.get(type) ?? 0) + 1);
    signal?.addEventListener("abort", () => dec(type), { once: true });
  }) as typeof target.addEventListener;

  target.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) => {
    origRemove(type, listener, options);
    dec(type);
  }) as typeof target.removeEventListener;

  return Object.assign(target, {
    activeCount: () => [...active.values()].reduce((a, b) => a + b, 0),
    activeTypes: () => [...active.keys()].sort(),
  });
}

function makeFrame() {
  const posted: { msg: unknown; origin: string }[] = [];
  const contentWindow = {
    get location() {
      return {
        get href(): string {
          throw new Error("cross-origin");
        },
        replace() {},
      };
    },
    postMessage(msg: unknown, origin: string) {
      posted.push({ msg, origin });
    },
  };
  const frame = {
    contentWindow,
    getAttribute: () => null,
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  } as unknown as HTMLIFrameElement;
  return { frame, contentWindow, posted };
}

function withDom<T>(
  fn: (env: { win: TrackedTarget; doc: TrackedTarget; timers: { fn: () => void; ms: number; cleared: boolean }[] }) => T | Promise<T>
): Promise<T> {
  const win = makeTrackedTarget();
  const doc = makeTrackedTarget();
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const g = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "setTimeout", "clearTimeout"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));

  g.window = win;
  g.document = doc;
  g.setTimeout = ((cb: () => void, ms = 0) => {
    const entry = { fn: cb, ms, cleared: false };
    timers.push(entry);
    return entry as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  g.clearTimeout = ((id: unknown) => {
    if (id && typeof id == "object" && "cleared" in id) (id as { cleared: boolean }).cleared = true;
  }) as typeof clearTimeout;

  return Promise.resolve()
    .then(() => fn({ win, doc, timers }))
    .finally(() => {
      for (const k of keys) g[k] = saved[k];
    });
}

function keyEvent(type: "keydown" | "keyup", mod: boolean): Event {
  return Object.assign(new Event(type), { key: mod ? "Meta" : "a", metaKey: mod, ctrlKey: mod, shiftKey: false, altKey: false });
}

function messageEvent(source: unknown, origin: string, data: unknown): Event {
  return Object.assign(new Event("message"), { source, origin, data });
}

function baseConfig(frame: HTMLIFrameElement, overrides: Partial<PageFrameConfig> = {}): PageFrameConfig {
  return {
    frame: () => frame,
    origin: ORIGIN,
    files: `${ORIGIN}/`,
    told: () => ({ mode: "edit" }),
    edit: () => ({
      doc: "https://app.example.com/d/1",
      me: { user: "u1", kind: "person", name: "Ada", color: "#000" },
      path: "index.html",
      tab: "t1",
    }),
    here: () => true,
    onKey: () => {},
    onPress: () => {},
    onPointer: () => {},
    onActivity: () => {},
    onContext: () => {},
    onPressed: () => {},
    onOpen: () => {},
    onKeys: () => {},
    onNav: () => false,
    onReloadLoop: () => {},
    onProblem: () => {},
    onSave: () => {},
    onAlert: () => {},
    onUpload: () => {},
    onUploadAct: () => {},
    onUploadsAsk: () => {},
    onLoad: () => {},
    onSteps: () => {},
    ...overrides,
  };
}

describe("global listener teardown (page-frame & page-tools)", () => {
  test("mountPageFrame removes all five window/document listeners on dispose() and stops handling events", async () => {
    await withDom(({ win, doc }) => {
      const { frame, contentWindow, posted } = makeFrame();
      let loads = 0;
      let presses = 0;
      const page = mountPageFrame(
        baseConfig(frame, {
          onLoad: () => loads++,
          onPress: () => presses++,
        })
      );

      expect(win.activeTypes()).toEqual(["blur", "keydown", "keyup", "message"]);
      expect(doc.activeTypes()).toEqual(["visibilitychange"]);
      expect(win.activeCount() + doc.activeCount()).toBe(5);

      // Before dispose: listeners respond normally.
      win.dispatchEvent(messageEvent(contentWindow, ORIGIN, { type: "erga-hello" }));
      win.dispatchEvent(messageEvent(contentWindow, ORIGIN, { type: "erga-press" }));
      win.dispatchEvent(keyEvent("keydown", true));
      win.dispatchEvent(new Event("blur"));
      win.dispatchEvent(keyEvent("keydown", true));
      doc.dispatchEvent(new Event("visibilitychange"));
      expect(loads).toBe(1);
      expect(presses).toBe(1);
      expect(posted.filter((p) => (p.msg as { type: string }).type == "erga-mod").map((p) => (p.msg as { on: boolean }).on)).toEqual([
        true,
        false,
        true,
        false,
      ]);

      // Dispose detaches every global listener and is idempotent.
      page.dispose();
      page.dispose();
      expect(win.activeCount()).toBe(0);
      expect(doc.activeCount()).toBe(0);

      // After dispose: none of the five events trigger callbacks or postMessage.
      const beforePosts = posted.length;
      win.dispatchEvent(messageEvent(contentWindow, ORIGIN, { type: "erga-hello" }));
      win.dispatchEvent(messageEvent(contentWindow, ORIGIN, { type: "erga-press" }));
      win.dispatchEvent(keyEvent("keydown", true));
      win.dispatchEvent(keyEvent("keyup", false));
      win.dispatchEvent(new Event("blur"));
      doc.dispatchEvent(new Event("visibilitychange"));
      expect(loads).toBe(1);
      expect(presses).toBe(1);
      expect(posted.length).toBe(beforePosts);

      // Remounting after dispose fires each handler only once (no duplicate leaked listeners).
      const page2 = mountPageFrame(baseConfig(frame, { onPress: () => presses++ }));
      win.dispatchEvent(messageEvent(contentWindow, ORIGIN, { type: "erga-press" }));
      expect(presses).toBe(2);
      page2.dispose();
      expect(win.activeCount() + doc.activeCount()).toBe(0);
    });
  });

  test("a row of keys of the page's own: the page in the editor says it; a new page, the pencil off and the frame's end are its end", async () => {
    await withDom(({ win }) => {
      const { frame, contentWindow } = makeFrame();
      let mode: "edit" | "view" = "edit";
      const said: boolean[] = [];
      const page = mountPageFrame(baseConfig(frame, { told: () => ({ mode }), onKeys: (on) => said.push(on) }));
      const says = (data: unknown) => win.dispatchEvent(messageEvent(contentWindow, ORIGIN, data));
      const heard = () => said.splice(0).join();
      says({ type: "erga-keys", on: true });
      says({ type: "erga-keys", on: "yes" });
      expect(heard()).toBe("true,false");
      says({ type: "erga-keys", on: true });
      says({ type: "erga-hello" });
      expect(heard()).toBe("true,false");
      // (The pencil off: the page that is no longer in the editor is not heard, so the shell ends it itself.)
      says({ type: "erga-keys", on: true });
      mode = "view";
      page.say();
      says({ type: "erga-keys", on: true });
      expect(heard()).toBe("true,false");
      page.dispose();
      expect(heard()).toBe("false");
    });
  });

  test("PageTools removes its window message listener and clears pending waits on dispose()", async () => {
    await withDom(async ({ win, timers }) => {
      const { frame, contentWindow, posted } = makeFrame();
      const tools = new PageTools(() => frame, ORIGIN);
      expect(win.activeTypes()).toEqual(["message"]);
      expect(win.activeCount()).toBe(1);

      // Normal request/reply works before dispose.
      const first = tools.live({ kind: "console" }, 5_000);
      expect(posted).toHaveLength(1);
      expect(timers).toHaveLength(1);
      const id1 = (posted[0].msg as { id: number }).id;
      win.dispatchEvent(
        messageEvent(contentWindow, ORIGIN, {
          type: "erga-lived",
          id: id1,
          result: { console: { entries: [], matched: 0, total: 0, dropped: 0 } },
        })
      );
      expect(await first).toEqual({ console: { entries: [], matched: 0, total: 0, dropped: 0 } });
      expect(timers[0].cleared).toBe(true);

      // Start a pending request, then dispose(): listener removed, timer cleared, promise settles cleanly.
      const pending = tools.live({ kind: "console" }, 5_000);
      expect(timers).toHaveLength(2);
      tools.dispose();
      expect(win.activeCount()).toBe(0);
      expect(timers[1].cleared).toBe(true);
      expect(await pending).toEqual({ error: "The page didn't answer in time." });

      // Calls after dispose() return immediately without posting or leaking timers.
      const beforePosts = posted.length;
      const beforeTimers = timers.length;
      expect(await tools.live({ kind: "console" }, 5_000)).toEqual({ error: "The page didn't answer in time." });
      expect(posted.length).toBe(beforePosts);
      expect(timers.length).toBe(beforeTimers);
    });
  });
});
