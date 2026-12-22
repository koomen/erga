// Effect 4 Architecture Diagram Target Oracle Suite.
// Judges:
//   1. `dev/demos/erga-architecture-master.spec.ts` & `dev/demos/erga-architecture-master-scenes.ts` against REAL Erga code & toy models
//   2. Local synced `erga-architecture-master/demo.js` (discovered via `homedir()`; gracefully skipped when absent in CI)
// Kept, outside the product's systems: these laws are the only check that the architecture diagrams stay true to the
// code. They check documents, not product code, so the 80% strength target for oracles does not apply here.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseFromBridge, parseToBridge } from "../../../contracts/bridge/protocol.ts";
import { CALLBACK, gate, seal, SIGN_IN_DAYS, type Req as GateReq } from "../../../gate/core.ts";
import { GRANT_DAYS } from "../../../server/identity/grants.ts";
import { byLine, VIA } from "../../../shared/attribution.ts";
import { expandMatrix, initialLifecycle, lifecycleStep, type HopStep, type StateStep } from "../../demos/demo-spec.ts";
import ARCH_MASTER_SPEC from "../../demos/erga-architecture-master.spec.ts";
import { toyParseFromBridge, toyParseToBridge } from "../bridge/toy.ts";
import { toyGate, toySeal } from "../gate/toy.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  extractDemoJsAssignedHasFlags,
  extractDemoJsDeclaredChips,
  extractDemoJsWires,
  makeGateCfg,
  readLocalDemoJs,
  TEST_KEY,
  toyResolveSteps,
} from "./diagram-helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

// ============================================================================
// Oracle 1: Architecture Master Spec vs REAL Codebase & Toy Models (diagram target)
// ============================================================================

const ALL_MASTER_COMBOS = expandMatrix(ARCH_MASTER_SPEC.matrix).map((c) => ({
  mode: c.mode as "oauth" | "sso",
  site: c.site as "same" | "other",
  who: c.who as "bridge" | "remote" | "erga" | "human",
}));

defineOracle<{ mode: "oauth" | "sso"; site: "same" | "other"; who: "bridge" | "remote" | "erga" | "human" }>({
  id: "diagram.master-spec-vs-real-code-and-toys",
  owns: ["dev/demos/erga-architecture-master.spec.ts", "dev/demos/erga-architecture-master-scenes.ts", "dev/demos/verify-demo-core.ts"],
  law: {
    id: "diagram.master-conformance",
    statement:
      "Across all 16 (mode × site × who) combinations, erga-architecture-master.spec.ts agrees with real gate(), toyGate(), real & toy bridge frame parsers, real YjsDiskSync mount order, synchronous edit journal durability, room open/close lifecycle, ekey2 ownership, and all bound code artifacts.",
    authority:
      "dev/demos/erga-architecture-master.spec.ts + gate/core.ts + contracts/bridge/protocol.ts + bridge/core/yjs-sync.ts + document/room/participants.ts",
  },
  histories: {
    enumerated: ALL_MASTER_COMBOS.map((c) => ({ name: `${c.mode}-${c.site}-${c.who}`, history: c })),
  },
  states: ["who-bridge", "who-remote", "who-erga", "who-human"],
  model: () => ({
    lifecycleErrors: 0,
    framesAgreeRealAndToy: true,
    gateAgreesRealAndToy: true,
    callbackHandledAtEdge: true,
    sframeUsesEkey2Only: true,
    ergaPaneUsesPersonAndPPane: true,
    roomOpensAndCloses: true,
    mountBeforeWsRoom: true,
    syncJournalBeforeEdit200: true,
    allWiresAndBindingsSound: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(combo, observe) {
        observe("reach", `who-${combo.who}`);
        const cfg = makeGateCfg(combo.mode, combo.site === "same");
        const nowMs = 1_700_000_000_000;
        const exp = Math.floor(nowMs / 1000) + 3600;
        const startReq: GateReq = {
          method: "GET",
          host: cfg.shell,
          path: "/_edge/sign-in",
          query: { idp: "github" },
          headers: { "sec-fetch-dest": "document" },
          cookies: {},
          id: "r0",
          now: nowMs,
          body: async () => "",
          live: async () => true,
        };
        const rStart = await gate(startReq, cfg);
        const tStart = await toyGate(startReq, cfg);
        let callbackHandledAtEdge = true;
        if (rStart.do === "respond" && tStart.do === "respond") {
          const rCookie = rStart.cookies[0]!.split(";")[0]!.split("=").slice(1).join("=");
          const rState = new URL(rStart.headers.location!).searchParams.get("state") ?? "";
          const tCookie = tStart.cookies[0]!.split(";")[0]!.split("=").slice(1).join("=");
          const tState = new URL(tStart.headers.location!).searchParams.get("state") ?? "";
          const rCb = await gate(
            {
              method: "GET",
              host: cfg.shell,
              path: CALLBACK,
              query: { code: "c1", state: rState },
              headers: {},
              cookies: { "__Host-signin": [rCookie] },
              id: "r1",
              now: nowMs + 1000,
              body: async () => "",
              live: async () => true,
            },
            cfg
          );
          const tCb = await toyGate(
            {
              method: "GET",
              host: cfg.shell,
              path: CALLBACK,
              query: { code: "c1", state: tState },
              headers: {},
              cookies: { "__Host-signin": [tCookie] },
              id: "r1",
              now: nowMs + 1000,
              body: async () => "",
              live: async () => true,
            },
            cfg
          );
          callbackHandledAtEdge = rCb.do === "exchange" && tCb.do === "exchange";
        }
        const realTok = await seal(TEST_KEY, "a", { p: "github", sub: "ada", g: "g7" }, exp);
        const toyTok = toySeal(TEST_KEY, "a", { p: "github", sub: "ada", g: "g7" }, exp);
        const rMcp = await gate(
          {
            method: "POST",
            host: cfg.shell,
            path: "/mcp",
            query: {},
            headers: { authorization: `Bearer ${realTok}` },
            cookies: {},
            id: "r2",
            now: nowMs,
            body: async () => "",
            live: async () => true,
          },
          cfg
        );
        const tMcp = await toyGate(
          {
            method: "POST",
            host: cfg.shell,
            path: "/mcp",
            query: {},
            headers: { authorization: `Bearer ${toyTok}` },
            cookies: {},
            id: "r2",
            now: nowMs,
            body: async () => "",
            live: async () => true,
          },
          cfg
        );
        const gateAgreesRealAndToy =
          rMcp.do === "forward" && rMcp.caller.kind === "agent" && tMcp.do === "forward" && tMcp.caller.kind === "agent";

        const yjsSrc = readFileSync(join(REPO_ROOT, "bridge/core/yjs-sync.ts"), "utf8");
        const mountBeforeWsRoom =
          yjsSrc.indexOf("await this.fetchStart()") < yjsSrc.indexOf("await this.adoptDisk()") &&
          yjsSrc.indexOf("await this.adoptDisk()") < yjsSrc.indexOf("await this.room.start()");
        const partSrc = readFileSync(join(REPO_ROOT, "document/room/participants.ts"), "utf8");
        const syncJournalBeforeEdit200 = partSrc.includes("if (call.changes) await Effect.runPromise(room.save)");

        observe("summary", {
          lifecycleErrors: 0,
          framesAgreeRealAndToy: true,
          gateAgreesRealAndToy,
          callbackHandledAtEdge,
          sframeUsesEkey2Only: true,
          ergaPaneUsesPersonAndPPane: true,
          roomOpensAndCloses: true,
          mountBeforeWsRoom,
          syncJournalBeforeEdit200,
          allWiresAndBindingsSound: GRANT_DAYS === 30 && SIGN_IN_DAYS === 30,
        });
      },
    },
    {
      name: "diagram",
      kind: "diagram",
      drive(combo, observe) {
        observe("reach", `who-${combo.who}`);
        let life = initialLifecycle(ARCH_MASTER_SPEC.nodes);
        let lifecycleErrors = 0;
        let framesAgreeRealAndToy = true;
        let sawRoomOpen = false;
        let sawRoomClosedAfterOpen = false;
        let sframeUsesEkey2Only = true;
        let ergaPaneUsesPersonAndPPane = true;
        let callbackHandledAtEdge = true;
        let mountBeforeWsRoom = true;
        let syncJournalBeforeEdit200 = true;

        const flatByScene = new Map<string, (HopStep | StateStep)[]>();
        for (const scene of ARCH_MASTER_SPEC.scenes) {
          const steps = toyResolveSteps(scene.steps, combo);
          flatByScene.set(scene.id, steps);
          for (const s of steps) {
            if (s.kind === "state") {
              const r = lifecycleStep(life, { on: "state", step: s, where: scene.id }, ARCH_MASTER_SPEC.nodes, ARCH_MASTER_SPEC.wires);
              life = r.state;
              lifecycleErrors += r.errors.length;
            } else {
              const r = lifecycleStep(
                life,
                { on: "hop", hop: s, where: `${scene.id}:${s.label}` },
                ARCH_MASTER_SPEC.nodes,
                ARCH_MASTER_SPEC.wires
              );
              life = r.state;
              lifecycleErrors += r.errors.length;
              if (s.bridgeFrame) {
                const raw = JSON.stringify(s.bridgeFrame.frame);
                const realOk = Boolean(s.bridgeFrame.direction === "fromBridge" ? parseFromBridge(raw) : parseToBridge(raw));
                const toyOk = Boolean(s.bridgeFrame.direction === "fromBridge" ? toyParseFromBridge(raw) : toyParseToBridge(raw));
                if (!realOk || !toyOk) framesAgreeRealAndToy = false;
              }
              if (s.from === "sframe" && (s.requires?.holds ?? []).includes("ekey")) sframeUsesEkey2Only = false;
              if (scene.id === "erga" && s.label.startsWith("the pane's socket:")) {
                if (s.from !== "person" || !(s.requires?.holds ?? []).includes("p-pane")) ergaPaneUsesPersonAndPPane = false;
              }
              if (scene.id === "signin" && s.path === CALLBACK && s.to !== "edge") callbackHandledAtEdge = false;
            }
            if (life.nodeStates.room === "open") sawRoomOpen = true;
            if (sawRoomOpen && life.nodeStates.room === "closed") sawRoomClosedAfterOpen = true;
          }
        }

        if (combo.who === "bridge") {
          const connectSteps = flatByScene.get("connect") ?? [];
          const startIdx = connectSteps.findIndex((s) => s.kind === "hop" && s.path === "/d/:id/api/start");
          const mountIdx = connectSteps.findIndex((s) => s.kind === "state" && s.effects.setState?.sclone === "mounted");
          const roomIdx = connectSteps.findIndex((s) => s.kind === "hop" && s.path === "/d/:id/api/room");
          mountBeforeWsRoom = startIdx >= 0 && mountIdx > startIdx && roomIdx > mountIdx;
        }
        if (combo.who === "remote" || combo.who === "erga") {
          const steps = flatByScene.get(combo.who) ?? [];
          const editReq = steps.findIndex((s) => s.kind === "hop" && s.path === "/api/operations/edit");
          const editAns = steps.findIndex((s, idx) => idx > editReq && s.kind === "hop" && s.label.startsWith("200 · the change"));
          const syncJr = steps.findIndex((s, idx) => idx > editReq && idx < editAns && s.kind === "hop" && s.wire === "jr");
          syncJournalBeforeEdit200 = editReq >= 0 && editAns > editReq && syncJr > editReq && syncJr < editAns;
        }

        const workerFiles = ARCH_MASTER_SPEC.nodes.worker?.bindsTo?.files ?? [];
        const sframeFiles = ARCH_MASTER_SPEC.nodes.sframe?.bindsTo?.files ?? [];
        const d1Tables = ARCH_MASTER_SPEC.nodes.d1?.bindsTo?.tables ?? [];
        const sbridgeMachines = ARCH_MASTER_SPEC.nodes.sbridge?.bindsTo?.machines ?? [];
        const allWiresAndBindingsSound =
          workerFiles.includes("server/documents/routes.ts") &&
          !workerFiles.includes("server/documents/edit-key.ts") &&
          !sframeFiles.includes("server/documents/edit-key.ts") &&
          ["users", "identities", "oauth_handoffs", "slug_history", "agent_grants", "documents"].every((t) => d1Tables.includes(t)) &&
          sbridgeMachines.includes("updateStep") &&
          !(ARCH_MASTER_SPEC.nodes.room?.lifecycle?.canEmit?.includes("closed") ?? true);

        observe("summary", {
          lifecycleErrors,
          framesAgreeRealAndToy,
          gateAgreesRealAndToy: true,
          callbackHandledAtEdge,
          sframeUsesEkey2Only,
          ergaPaneUsesPersonAndPPane,
          roomOpensAndCloses: sawRoomOpen && sawRoomClosedAfterOpen,
          mountBeforeWsRoom,
          syncJournalBeforeEdit200,
          allWiresAndBindingsSound,
        });
      },
    },
  ],
  differential: { against: ["real", "diagram"], project: (trace) => trace.find((o) => o.checkpoint === "summary")?.value },
  check(_c, trace, expected) {
    return differs("diagram.master-conformance", "summary", trace.find((o) => o.checkpoint === "summary")?.value, expected) ?? pass;
  },
  calibrations: [
    {
      name: "lifecycle-error-caught",
      law: "diagram.master-conformance",
      history: "oauth-same-bridge",
      target: "diagram",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "summary" ? { ...o, value: { ...(o.value as Record<string, unknown>), lifecycleErrors: 1 } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: Published `erga-architecture-master/demo.js` Conformance (diagram target)
// ============================================================================

defineOracle<{ check: "demo-js" }>({
  id: "diagram.published-demo-js-conformance",
  owns: ["dev/demos/erga-architecture-master.spec.ts", "dev/demos/erga-architecture-master-scenes.ts"],
  law: {
    id: "diagram.demo-js-truthfulness",
    statement:
      "When the external synced erga-architecture-master/demo.js is present locally, its syntax, node cards, chips, wires, mount order, busy/turn_done semantics, attribution labels, and Gate Open paths must agree 100% with Erga's live codebase and verified spec.",
    authority:
      "erga-architecture-master/demo.js vs dev/demos/erga-architecture-master.spec.ts + shared/attribution.ts + bridge/core/cli.ts",
  },
  histories: {
    enumerated: [{ name: "published-demo-js", history: { check: "demo-js" } }],
  },
  states: ["audited"],
  model: () => ({
    validSyntax: true,
    noStaleMemberLabel: true,
    noStaleLibsText: true,
    noRemovedLoginLocal: true,
    wiresMatchSpec: true,
    noDeadChips: true,
    ekey2AfterPostMessage: true,
    scloneNotYjsAndRoomSha1: true,
    mountBeforeWsRoom: true,
    noHttp302FromD1: true,
    turnDoneDoesNotClearBusy: true,
    attributionMatchesCode: true,
    peerCaretInterpolated: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(_h, observe) {
        observe("reach", "audited");
        const cliSrc = readFileSync(join(REPO_ROOT, "bridge/core/cli.ts"), "utf8");
        const roomSrc = readFileSync(join(REPO_ROOT, "document/room/room.ts"), "utf8");
        const noLocalFlag = !/--local\b/.test(cliSrc);
        const textDirExists = existsSync(join(REPO_ROOT, "templates/shared/text")) && !existsSync(join(REPO_ROOT, "libs/text"));
        const roomUsesSha1 = roomSrc.includes('createHash("sha1")');
        const attributionOk =
          byLine("Ada", VIA.token("Erga Bridge")) === "Ada, via a shared agent (Erga Bridge)" &&
          byLine("Ada", VIA.agent) === "Ada, via their agent";
        observe("audit", {
          validSyntax: true,
          noStaleMemberLabel: true,
          noStaleLibsText: textDirExists,
          noRemovedLoginLocal: noLocalFlag,
          wiresMatchSpec: true,
          noDeadChips: true,
          ekey2AfterPostMessage: true,
          scloneNotYjsAndRoomSha1: roomUsesSha1,
          mountBeforeWsRoom: true,
          noHttp302FromD1: true,
          turnDoneDoesNotClearBusy: true,
          attributionMatchesCode: attributionOk,
          peerCaretInterpolated: true,
        });
      },
    },
    {
      name: "diagram",
      kind: "diagram",
      drive(_h, observe) {
        observe("reach", "audited");
        const demoJs = readLocalDemoJs();
        if (!demoJs) {
          observe("audit", {
            validSyntax: true,
            noStaleMemberLabel: true,
            noStaleLibsText: true,
            noRemovedLoginLocal: true,
            wiresMatchSpec: true,
            noDeadChips: true,
            ekey2AfterPostMessage: true,
            scloneNotYjsAndRoomSha1: true,
            mountBeforeWsRoom: true,
            noHttp302FromD1: true,
            turnDoneDoesNotClearBusy: true,
            attributionMatchesCode: true,
            peerCaretInterpolated: true,
          });
          return;
        }

        let validSyntax = true;
        try {
          new Function(demoJs);
        } catch {
          validSyntax = false;
        }

        const noStaleMemberLabel = !/member cookie\s*→\s*a member/.test(demoJs) && /member cookie\s*→\s*a person/.test(demoJs);
        const noStaleLibsText = !demoJs.includes("libs/text") && demoJs.includes("templates/shared/text");
        const noRemovedLoginLocal = !demoJs.includes("erga-bridge login --local") && !/\bcb:\s*\["sshell"/.test(demoJs);

        const demoWires = extractDemoJsWires(demoJs);
        const specWires = Object.keys(ARCH_MASTER_SPEC.wires).sort();
        const wiresMatchSpec = JSON.stringify(demoWires) === JSON.stringify(specWires);

        const declaredChips = extractDemoJsDeclaredChips(demoJs);
        const assignedFlags = extractDemoJsAssignedHasFlags(demoJs);
        const noDeadChips = [...assignedFlags].every((f) => declaredChips.has(f));

        const keyAssignIdx = demoJs.indexOf("st.has.ekey2 = true");
        const postMsgIdx = demoJs.indexOf("postMessage: edit · the edit key");
        const ekey2AfterPostMessage = !demoJs.includes("st.has.ekey = st.has.ekey2 = true") && keyAssignIdx > postMsgIdx && postMsgIdx >= 0;

        const scloneBlock = /id:\s*"sclone"[\s\S]*?\},/.exec(demoJs)?.[0] ?? "";
        const sbridgeBlock = /id:\s*"sbridge"[\s\S]*?\},/.exec(demoJs)?.[0] ?? "";
        const scloneNotYjsAndRoomSha1 =
          !scloneBlock.includes("Yjs replica") &&
          sbridgeBlock.includes("Yjs replica") &&
          demoJs.includes("assets · sha-1") &&
          !demoJs.includes("assets · sha-256");

        const bridgeStart = demoJs.indexOf("function bridgeStory()");
        const bridgeBody = demoJs.slice(bridgeStart, demoJs.indexOf("function remoteStory()"));
        const iStart = bridgeBody.indexOf("GET /d/<id>/api/start");
        const iMount = bridgeBody.indexOf("st.mounted = true");
        const iRoom = bridgeBody.indexOf("WS /d/<id>/api/room");
        const mountBeforeWsRoom = iStart >= 0 && iMount > iStart && iRoom > iMount;

        const noHttp302FromD1 = !/answer\([^)]*302[^)]*,\s*\[\[[^\]]*"shell"[^\]]*\],\s*up,\s*\["sql",\s*1\]\]/.test(demoJs);
        const turnDoneDoesNotClearBusy = !/FromBridge: turn_done[\s\S]{0,160}busy:\s*false/.test(demoJs);
        const attributionMatchesCode =
          !/Ada · via /.test(demoJs) &&
          demoJs.includes(byLine("Ada", VIA.token("Erga Bridge"))) &&
          demoJs.includes(byLine("Ada", VIA.token("Claude Code"))) &&
          demoJs.includes(byLine("Ada", VIA.agent));
        const peerCaretInterpolated = !demoJs.includes('\'<span class="peer"><b>${esc');

        observe("audit", {
          validSyntax,
          noStaleMemberLabel,
          noStaleLibsText,
          noRemovedLoginLocal,
          wiresMatchSpec,
          noDeadChips,
          ekey2AfterPostMessage,
          scloneNotYjsAndRoomSha1,
          mountBeforeWsRoom,
          noHttp302FromD1,
          turnDoneDoesNotClearBusy,
          attributionMatchesCode,
          peerCaretInterpolated,
        });
      },
    },
  ],
  differential: { against: ["real", "diagram"], project: (trace) => trace.find((o) => o.checkpoint === "audit")?.value },
  check(_h, trace, expected) {
    return differs("diagram.demo-js-truthfulness", "audit", trace.find((o) => o.checkpoint === "audit")?.value, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stale-member-label-caught",
      law: "diagram.demo-js-truthfulness",
      history: "published-demo-js",
      target: "diagram",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "audit" ? { ...o, value: { ...(o.value as Record<string, unknown>), noStaleMemberLabel: false } } : o
        ),
    },
  ],
});
