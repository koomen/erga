// A person who closes the pane must still know when their edits can go to the agent.
import { modeMarker } from "../../../client/common/agent-logo.ts";
import { mountWatch } from "../../../client/agent/watch.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { MiniEl, makeMiniDoc } from "./mini-dom.ts";

const law = "viewer-shows-active-agent-modes";
defineOracle<boolean>({
  id: "client.viewer.modes",
  owns: ["client/agent/watch.ts", "client/common/agent-logo.ts"],
  law: {
    id: law,
    authority: "client/agent/watch.ts",
    statement:
      "The minimized agent shows the eye exactly while Watch Mode is on. It pulses only while checking, independent of Voice Mode.",
  },
  histories: {
    enumerated: [
      { name: "watch", history: false },
      { name: "both", history: true },
    ],
  },
  model: (voice) =>
    ["off", "on", "typing", "checking", "on", "off", "on", "off"].map((phase) => {
      const watch = phase != "off";
      return [
        watch,
        "Open the agent (" +
          (watch ? (voice ? "Voice Mode and Watch Mode are on" : "Watch Mode is on") : voice ? "Voice Mode is on" : "⌘J") +
          ")",
        voice,
        watch,
        voice,
        String(phase == "checking"),
      ];
    }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(voice, observe) {
        const fab = new MiniEl("button", {
          id: "agent-fab",
          "aria-label": voice ? "Open the agent (Voice Mode is on)" : "Open the agent (⌘J)",
        });
        const pane = new MiniEl("aside", { id: "agent" }, [fab]);
        const doc = makeMiniDoc([], [pane]);
        const send = { before: (button: MiniEl) => pane.append(button) };
        doc.body.classList.toggle("erga-editing", true);
        let pause: () => void;
        const port = { close() {}, onmessage: (_e: { data: unknown }) => {} };
        const env = {
          window: Object.assign(new EventTarget(), {
            setTimeout(fn: () => void) {
              pause = fn;
              return 1;
            },
          }),
          document: { ...doc, createElement: (tag: string) => Object.assign(new MiniEl(tag), { toggleAttribute() {} }) },
          ergaFrames: { send() {} },
          MessageChannel: class {
            port1 = port;
            port2 = {};
          },
        };
        const saved = Object.keys(env).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
        try {
          for (const [key, value] of Object.entries(env)) Object.defineProperty(globalThis, key, { value, configurable: true });
          const markVoice = modeMarker("voice", "<svg></svg>");
          markVoice(voice, voice);
          const watch = mountWatch(
            send as unknown as HTMLButtonElement,
            async () => Response.json({ verdict: "ignore" }),
            () => "",
            () => {},
            () => {}
          );
          const toggle = () => doc.getElementById("agent-watch")!.onclick!({});
          const read = () => [
            pane.children.some((c) => c.className == "agent-fab-watch" && c.dataset.on == "true" && c.innerHTML.includes("<circle")),
            fab.getAttribute("aria-label"),
            pane.children.some((c) => c.className == "agent-fab-voice" && c.dataset.on == "true"),
            fab.getAttribute("title")?.includes("Watch Mode"),
            fab.getAttribute("title")?.includes("Voice Mode"),
            pane.children.find((c) => c.className == "agent-fab-watch")?.dataset.active,
          ];
          const seen = [read()];
          toggle();
          seen.push(read());
          port.onmessage({ data: { line: 0, before: "", removed: "", added: "Notes.", after: "" } });
          seen.push(read());
          pause!();
          seen.push(read());
          await new Promise<void>((resolve) => setImmediate(resolve));
          seen.push(read());
          for (const act of [toggle, toggle, watch.stop]) {
            act();
            seen.push(read());
          }
          observe("modes", seen);
        } finally {
          for (const [key, desc] of saved) {
            if (desc) Object.defineProperty(globalThis, key, desc);
            else Reflect.deleteProperty(globalThis, key);
          }
        }
      },
    },
  ],
  check: (_, trace, expected) => differs(law, "modes", trace[0]?.value, expected, "wrong minimized marker or label") ?? pass,
  calibrations: [
    {
      name: "missing-eye",
      law,
      history: "watch",
      difference: "wrong minimized marker or label",
      corrupt: (trace) => {
        (trace[0]!.value as unknown[][])[1]![0] = false;
        return trace;
      },
    },
  ],
});
