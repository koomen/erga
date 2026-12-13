// Oracles for client/viewer/live.ts (./viewer-live-edit.ts) and its state, client/viewer/show-state.ts (./viewer-show-laws.ts).

// Survivors: dropping the storage prefix leaves each account and document distinct in localStorage.

import "./viewer-live-edit.ts";
import "./viewer-show-laws.ts";
import "./viewer-mode-laws.ts";

// A concealed toolbar must never catch a press intended for the page, or keep a person from getting back to their work.
import { Arbitrary, Schema } from "effect";
import { headerKey, start, step, view } from "../../../client/viewer/header-state";
import { defineOracle, differs, pass } from "../index";

const drags = { left: -24, right: 24, shortLeft: -23, shortRight: 23, click: 0 };
const events = Schema.Literals([
  "left",
  "right",
  "shortLeft",
  "shortRight",
  "click",
  "reload",
  "switch-document",
  "switch-person",
  "toggle",
  "hover",
  "tap",
  "near",
  "far",
  "focus",
  "blur",
  "outside",
  "timeout",
  "down",
  "top",
  "type",
  "wake",
]);
const states = ["expanded", "minimized", "revealed", "solid", "translucent"];
const law = "grip-and-quick-actions";
defineOracle({
  id: "client.viewer.header",
  owns: ["client/viewer/header-state.ts"],
  law: {
    id: law,
    authority: "client/viewer/header-state.ts",
    statement:
      "Drag the grip 24 pixels right to fold or left to expand. Enter toggles. Clicks and short drags do nothing. A peek shows quick actions while the document stays folded. Only a deliberate toggle changes the saved choice for this person and document. Scrolling and typing fade the bars until the top, proximity or focus restores them.",
  },
  arbitrary: Arbitrary.schema(Schema.Array(events).check(Schema.isMaxLength(35))),
  histories: {
    fixedSeeds: [712],
    runs: 80,
    fixed: [
      {
        name: "read-and-reveal",
        enters: states,
        history: [
          "down",
          "focus",
          "blur",
          "near",
          "far",
          "top",
          "type",
          "wake",
          "toggle",
          "reload",
          "hover",
          "far",
          "near",
          "timeout",
          "far",
          "timeout",
          "tap",
          "timeout",
          "tap",
          "tap",
          "outside",
          "toggle",
        ],
      },
      {
        name: "drag-the-grip",
        enters: ["expanded", "minimized", "revealed"],
        history: [
          "left",
          "click",
          "shortRight",
          "right",
          "reload",
          "right",
          "shortLeft",
          "hover",
          "reload",
          "tap",
          "left",
          "reload",
          "right",
          "left",
        ],
      },
      {
        name: "separate-documents",
        enters: ["expanded", "minimized", "solid"],
        history: ["toggle", "switch-document", "reload", "switch-document", "switch-person", "switch-person", "toggle", "reload"],
      },
      {
        name: "interrupt",
        enters: ["revealed", "solid"],
        history: [
          "toggle",
          "hover",
          "far",
          "focus",
          "timeout",
          "blur",
          "timeout",
          "tap",
          "down",
          "focus",
          "outside",
          "top",
          "toggle",
          "type",
          "down",
          "top",
        ],
      },
    ],
  },
  states,
  model: (history) => {
    const choices = [
      [false, false],
      [false, false],
    ];
    let person = 0,
      doc = 0;
    let folded = false,
      open = false,
      touch = false,
      near = false,
      focus = false,
      scroll = false,
      typing = false;
    return history.map((e) => {
      if (e == "switch-person") person = 1 - person;
      if (e == "switch-document") doc = 1 - doc;
      if (e == "reload" || e == "switch-person" || e == "switch-document") {
        folded = choices[person]![doc]!;
        open = touch = near = focus = scroll = typing = false;
      }
      if (e == "toggle" || (folded ? e == "left" : e == "right")) {
        choices[person]![doc] = folded = !folded;
        open = touch = false;
      }
      if (e == "near" || e == "hover") near = true;
      if (e == "hover" && folded) open = true;
      if (e == "far") near = false;
      if (e == "focus") focus = true;
      if (e == "blur") focus = false;
      if (e == "tap" && folded) touch = open = !open;
      if (e == "outside") {
        focus = near = touch = open = false;
      }
      if (e == "timeout" && !touch && !focus && !near) open = false;
      if (e == "down") scroll = true;
      if (e == "top") scroll = typing = false;
      if (e == "type") typing = true;
      if (e == "wake") typing = false;
      return [
        folded ? (open ? "revealed" : "minimized") : "expanded",
        folded || focus || near || !(scroll || typing) ? "solid" : "translucent",
        folded,
        open && !touch && !near && !focus,
        touch,
      ];
    });
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(history, observe) {
        const saved = new Set<string>();
        let user = "ann",
          page = "notes",
          s = start(false);
        const seen = history.map((e) => {
          if (e == "switch-document") page = page == "notes" ? "slides" : "notes";
          if (e == "switch-person") user = user == "ann" ? "sam" : "ann";
          const key = headerKey(user, page);
          const was = view(s).folded;
          if (e == "reload" || e == "switch-person" || e == "switch-document") s = start(saved.has(key));
          else {
            s = step(s, e == "left" || e == "right" || e == "shortLeft" || e == "shortRight" || e == "click" ? { drag: drags[e] } : e);
            if (view(s).folded != was) {
              if (view(s).mode == "expanded") saved.delete(key);
              else saved.add(key);
            }
          }
          const v = view(s);
          observe("reach", v.mode);
          observe("reach", v.tone);
          return [v.mode, v.tone, v.folded, v.wait, v.arrow];
        });
        observe("bars", seen);
      },
    },
  ],
  check: (_, trace, expected) => differs(law, "bars", trace.find((o) => o.checkpoint == "bars")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "invisible-controls",
      law,
      history: "read-and-reveal",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "bars" ? { ...o, value: [] } : o)),
    },
  ],
});
