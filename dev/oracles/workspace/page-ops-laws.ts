// Oracles for Page operations (view_page, eval_in_page, page_log, page_input, describeView).
// Owned module: document/api/page-operations.ts.

import { Arbitrary, Schema } from "effect";
import type { Reach } from "../../../document/api/operations.ts";
import { describeView, PAGE_OPERATIONS } from "../../../document/api/page-operations.ts";
import { FRAMES, type ViewRequest, type ViewResult } from "../../../shared/view-page.ts";
import type { LiveRequest } from "../../../shared/live-page.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";

const PageOpsSchema = Schema.Struct({
  scenario: Schema.Literals([
    "view-page-guards-limits-and-req-shape",
    "eval-in-page-fresh-and-all-live-guards",
    "page-log-all-kinds-and-errors",
    "page-input-click-and-key-modifiers",
    "live-tab-malformed-payload",
    "describe-view-variants",
  ]),
});
type PageOpsCase = typeof PageOpsSchema.Type;

const opByName = (name: string) => PAGE_OPERATIONS.find((o) => o.name === name)!;

const realPageOpsTarget: OracleTarget<PageOpsCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const viewReqs: ViewRequest[] = [];
    const liveReqs: LiveRequest[] = [];
    let nextView: ViewResult = {
      shots: [{ data: "AA==", type: "image/png", width: 800, height: 600, at: 600 }],
      errors: [],
    };
    let nextLive: string | null = null;
    const reach = {
      view: async (req: ViewRequest) => {
        viewReqs.push(req);
        return nextView;
      },
      live: async (req: LiveRequest) => {
        liveReqs.push(req);
        return { value: nextLive };
      },
    } as unknown as Reach;
    const tab = { page: "index.html", width: 1200, height: 800, focused: true };

    switch (c.scenario) {
      case "view-page-guards-limits-and-req-shape": {
        const vp = opByName("view_page");
        const bothErr = await vp.run(reach, { selector: ["h1", "p"], step: [1, 2] }).catch((e) => String(e));
        const timeErr = await vp.run(reach, { at_ms: 100, frames: [0, 100] }).catch((e) => String(e));
        const capErr = await vp.run(reach, { selector: ["a", "b", "c"], frames: [0, 100, 200, 300] }).catch((e) => String(e));
        const okSingle = await vp.run(reach, {
          selector: "h1",
          step: [1, 2],
          full_page: true,
          width: 900,
          height: 700,
          color_scheme: "dark",
          editor: true,
          at_ms: 250,
          path: "notes.html",
          edits: [{ oldText: "a", newText: "b" }],
        });
        const req1 = viewReqs.at(-1)!;
        const okTwoSelOneStep = await vp.run(reach, { selector: ["h1", "p"], step: 1 });
        const okPlain = await vp.run(reach, {});
        const reqPlain = viewReqs.at(-1)!;
        const okCap = await vp.run(reach, { frames: Array.from({ length: FRAMES.count }, (_, i) => i * 50) });
        nextView = {
          shots: [
            { data: "AA==", type: "image/png", width: 400, height: 300, at: 0, selector: "h1" },
            { data: "BB==", type: "image/png", width: 400, height: 300, at: 300, selector: "p" },
          ],
          errors: [],
          page: "index.html",
        };
        const multi = await vp.run(reach, { selector: ["h1", "p"], frames: [0, 300] });
        nextView = { errors: [], shots: [] };
        const emptyShots = await vp.run(reach, {}).catch((e) => String(e));
        nextView = { errors: [], error: "render boom" };
        const errOut = await vp.run(reach, {}).catch((e) => String(e));
        observe("out", {
          ok:
            String(bothErr).includes("not both") &&
            String(timeErr).includes("not both") &&
            String(capErr).includes("at most") &&
            okSingle.length === 2 &&
            okSingle[1]!.type === "text" &&
            okTwoSelOneStep.length === 2 &&
            okPlain.length === 2 &&
            reqPlain.selectors === undefined &&
            reqPlain.steps === undefined &&
            req1.selectors?.[0] === "h1" &&
            req1.steps?.length === 2 &&
            req1.editor === true &&
            req1.preview?.edits.length === 1 &&
            okCap.length === 2 &&
            multi.filter((x) => x.type === "image").length === 2 &&
            multi[0]!.type === "text" &&
            (multi[0] as { text: string }).text.endsWith(":") &&
            String(emptyShots).includes("couldn't be captured") &&
            String(errOut).includes("render boom"),
        });
        return;
      }
      case "eval-in-page-fresh-and-all-live-guards": {
        const ev = opByName("eval_in_page");
        const emptyExpr = await ev.run(reach, { expression: "   " }).catch((e) => String(e));
        const frameNoLive = await ev.run(reach, { expression: "1", frame: "f1" }).catch((e) => String(e));
        const freshKeys = ["width", "height", "color_scheme", "editor", "shell", "step", "at_ms", "frames", "edits", "path"] as const;
        const allFreshRejected = (
          await Promise.all(
            freshKeys.map(async (k) => {
              const e = await ev
                .run(reach, { expression: "1", live: true, [k]: k === "frames" ? [0] : k === "edits" ? [] : 1 })
                .catch((x) => String(x));
              return String(e).includes(k) && String(e).includes("fresh copy only");
            })
          )
        ).every(Boolean);
        const twoFreshErr = await ev.run(reach, { expression: "1", live: true, width: 100, height: 200 }).catch((e) => String(e));
        nextView = {
          value: "42",
          note: "truncated",
          page: "index.html",
          step: { number: "2", index: 1, count: 3, label: "Intro" },
          preview: { path: "index.html", edits: 1 },
          errors: ["err1"],
        };
        const freshRes = (await ev.run(reach, { expression: "42", shell: true, step: "2" }))[0] as { type: string; text: string };
        const freshReq1 = viewReqs.at(-1)!;
        nextView = { value: "7", errors: [] };
        const freshMin = (await ev.run(reach, { expression: "7" }))[0] as { type: string; text: string };
        const freshReqMin = viewReqs.at(-1)!;
        nextView = { errors: [], error: "eval boom" };
        const evalBoom = await ev.run(reach, { expression: "1" }).catch((e) => String(e));
        nextView = { errors: [] };
        const noValErr = await ev.run(reach, { expression: "1" }).catch((e) => String(e));
        nextLive = JSON.stringify({ tab, inspect: { value: '"live-ok"', note: "ok" } });
        const liveRes = (await ev.run(reach, { expression: "'live-ok'", live: true }))[0] as { type: string; text: string };
        nextLive = JSON.stringify({ tab, inspect: { value: '"plain"' } });
        const livePlain = (await ev.run(reach, { expression: "'plain'", live: true }))[0] as { type: string; text: string };
        nextLive = JSON.stringify({ tab, inspect: { error: "ref err" } });
        const liveErr = await ev.run(reach, { expression: "x", live: true }).catch((e) => String(e));
        observe("out", {
          ok:
            String(emptyExpr).includes("Give an expression") &&
            String(frameNoLive).includes("live: true") &&
            allFreshRejected &&
            String(twoFreshErr).includes("width, height") &&
            freshRes.type === "text" &&
            freshReq1.shell === true &&
            freshReq1.steps?.[0] === "2" &&
            freshRes.text.includes("42") &&
            freshRes.text.includes("[truncated]") &&
            freshRes.text.includes("Rendered index.html") &&
            freshRes.text.includes("A preview: 1 edit") &&
            freshRes.text.includes("err1") &&
            freshMin.text === "7" &&
            freshReqMin.shell === undefined &&
            freshReqMin.steps === undefined &&
            String(evalBoom).includes("eval boom") &&
            String(noValErr).includes("couldn't be inspected") &&
            liveRes.type === "text" &&
            liveRes.text.includes("live-ok") &&
            liveRes.text.includes("[ok]") &&
            livePlain.text.includes("plain") &&
            !livePlain.text.includes("[") &&
            String(liveErr).includes("ref err"),
        });
        return;
      }
      case "page-log-all-kinds-and-errors": {
        const pl = opByName("page_log");
        nextLive = JSON.stringify({ tab, console: { entries: [], total: 0 } });
        const c1 = (await pl.run(reach, { kind: "console", since: "5m", level: ["error"], pattern: "x", limit: 5 }))[0] as { text: string };
        nextLive = JSON.stringify({ tab, network: { entries: [], total: 0 } });
        const c2 = (await pl.run(reach, { kind: "network", failed: true, pattern: "/api", limit: 10 }))[0] as { text: string };
        nextLive = JSON.stringify({ tab, events: { entries: [], total: 0 } });
        const c3 = (await pl.run(reach, { kind: "events", limit: 10 }))[0] as { text: string };
        nextLive = JSON.stringify({ tab, inspect: { facts: { frames: [] } } });
        const c4 = (await pl.run(reach, { kind: "frames", frame: "f1" }))[0] as { text: string };
        nextLive = JSON.stringify({ tab, inspect: { error: "no frame" } });
        const fErr = await pl.run(reach, { kind: "frames", frame: "bad" }).catch((e) => String(e));
        const badKind = await pl.run(reach, { kind: "bad" }).catch((e) => String(e));
        observe("out", {
          ok:
            c1.text.length > 0 &&
            c2.text.length > 0 &&
            c3.text.length > 0 &&
            c4.text.includes("frames") &&
            String(fErr).includes("no frame") &&
            String(badKind).includes('"console"'),
        });
        return;
      }
      case "page-input-click-and-key-modifiers": {
        const pi = opByName("page_input");
        const modNoKey = await pi.run(reach, { modifiers: ["shift"] }).catch((e) => String(e));
        const emptyKey = await pi.run(reach, { key: "" }).catch((e) => String(e));
        const keyWithXY = await pi.run(reach, { key: "Enter", x: 10 }).catch((e) => String(e));
        const keyWithY = await pi.run(reach, { key: "Enter", y: 20 }).catch((e) => String(e));
        nextLive = JSON.stringify({
          tab,
          act: {
            target: "button",
            events: ["click"],
            trusted: false,
            activation: { before: { isActive: false, hasBeenActive: false }, after: { isActive: false, hasBeenActive: false } },
            consumed: [],
            defaultPrevented: false,
          },
        });
        const clickRes = (await pi.run(reach, { selector: "button", x: 10, y: 20, frame: "f1" }))[0] as { text: string };
        const keyRes = (await pi.run(reach, { key: "Enter", modifiers: ["shift", "alt", "ctrl", "meta"] }))[0] as { text: string };
        const lastKeyReq = liveReqs.at(-1) as { shift?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean };
        observe("out", {
          ok:
            String(modNoKey).includes("modifiers apply to a key") &&
            String(emptyKey).includes("Give the key") &&
            String(keyWithXY).includes("x and y apply to a click") &&
            String(keyWithY).includes("x and y apply to a click") &&
            clickRes.text.includes("Clicked") &&
            keyRes.text.includes("Pressed a key") &&
            lastKeyReq.shift === true &&
            lastKeyReq.alt === true &&
            lastKeyReq.ctrl === true &&
            lastKeyReq.meta === true,
        });
        return;
      }
      case "live-tab-malformed-payload": {
        const pl = opByName("page_log");
        const pi = opByName("page_input");
        const ev = opByName("eval_in_page");
        nextLive = null;
        const noAns = await pl.run(reach, { kind: "console" }).catch((e) => String(e));
        nextLive = "{bad-json";
        const badJson = await pl.run(reach, { kind: "console" }).catch((e) => String(e));
        nextLive = JSON.stringify({ tab, error: "tab failed" });
        const tabErr = await pl.run(reach, { kind: "console" }).catch((e) => String(e));
        nextLive = JSON.stringify({ tab });
        const missingInspect = await ev.run(reach, { expression: "1", live: true }).catch((e) => e);
        const missingConsole = await pl.run(reach, { kind: "console" }).catch((e) => e);
        const missingNet = await pl.run(reach, { kind: "network" }).catch((e) => e);
        const missingEv = await pl.run(reach, { kind: "events" }).catch((e) => e);
        const missingFrames = await pl.run(reach, { kind: "frames" }).catch((e) => e);
        const missingAct = await pi.run(reach, { selector: "button" }).catch((e) => e);
        const missingKeyAct = await pi.run(reach, { key: "a" }).catch((e) => e);
        observe("out", {
          ok:
            String(noAns).includes("didn't answer") &&
            String(badJson).includes("didn't parse") &&
            String(tabErr).includes("tab failed") &&
            [missingInspect, missingConsole, missingNet, missingEv, missingFrames, missingAct, missingKeyAct].every(
              (e) => e instanceof Error && !(e instanceof TypeError) && e.message.includes("incomplete")
            ),
        });
        return;
      }
      case "describe-view-variants": {
        const txt1 = describeView(
          {
            shots: [
              {
                data: "x",
                type: "image/png",
                width: 800,
                height: 1000,
                at: 0,
                selector: "h1",
                step: { number: "1", index: 0, count: 2 },
                part: { index: 1, count: 2, top: 0 },
                note: "shot-note",
              },
              {
                data: "y",
                type: "image/png",
                width: 800,
                height: 600,
                at: 300,
                selector: "h1",
                step: { number: "2", index: 1, count: 2 },
                part: { index: 2, count: 2, top: 1000 },
              },
            ],
            errors: [],
            shown: "viewer",
            bars: false,
            viewport: { width: 1200, height: 800 },
            colorScheme: "dark",
            fonts: [
              { family: "Inter", elements: 1, tags: ["h1"] },
              { family: "Arial", wanted: "Custom", elements: 3, tags: ["p", "li"] },
            ],
            pending: ["img.png"],
            note: "view-note",
            preview: { path: "index.html", edits: 2 },
          },
          true
        );
        const txt2 = describeView(
          {
            shots: [{ data: "x", type: "image/png", width: 800, height: 600, at: 600, step: { number: "1", index: 0, count: 2 } }],
            errors: ["e1", "e2"],
            shown: "editor",
            bars: true,
            colorScheme: "light",
          },
          true
        );
        observe("out", {
          ok:
            txt1.includes("of h1") &&
            txt1.includes("step 2 (index 1 of 2)") &&
            txt1.includes("bars are off for readers") &&
            txt1.includes("1200×800px window, in dark mode") &&
            txt1.includes("1 element (h1)") &&
            txt1.includes("3 elements (p, li)") &&
            txt1.includes("Still loading") &&
            txt1.includes("comes in parts") &&
            txt1.includes("shot-note") &&
            txt1.includes("view-note") &&
            txt1.includes("2 edits") &&
            txt2.includes("whole page") &&
            txt2.includes("Rendered in light mode.") &&
            txt2.includes("threw 2 error(s)"),
        });
        return;
      }
    }
  },
};

defineOracle<PageOpsCase, PageOpsCase, { ok: boolean }>({
  id: "workspace.page-operations",
  owns: ["document/api/page-operations.ts"],
  law: {
    id: "workspace.page-operations",
    statement:
      "view_page, eval_in_page, page_log, page_input, and describeView validate arguments, frame/modifier/picture limits, live-tab payloads, and formatting cleanly.",
    authority: "document/api/page-operations.ts",
  },
  arbitrary: Arbitrary.schema(PageOpsSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    fixed: [
      { name: "view-page-guards-limits-and-req-shape", history: { scenario: "view-page-guards-limits-and-req-shape" } },
      { name: "eval-in-page-fresh-and-all-live-guards", history: { scenario: "eval-in-page-fresh-and-all-live-guards" } },
      { name: "page-log-all-kinds-and-errors", history: { scenario: "page-log-all-kinds-and-errors" } },
      { name: "page-input-click-and-key-modifiers", history: { scenario: "page-input-click-and-key-modifiers" } },
      { name: "live-tab-malformed-payload", history: { scenario: "live-tab-malformed-payload" } },
      { name: "describe-view-variants", history: { scenario: "describe-view-variants" } },
    ],
  },
  targets: [realPageOpsTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) =>
    differs("workspace.page-operations", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
