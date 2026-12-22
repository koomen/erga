// Effect 4 Oracle Suite for `dev/demos/verify-demo-core.ts` (parallel branch isolation,
// live codebase indexing, gate openPaths & route table truthfulness, all 8 machine checks,
// bridge wire frame validation, and gate oracle modes).
// Kept, outside the product's systems: these laws are the only check that the architecture diagrams stay true to the
// code. They check documents, not product code, so the 80% strength target for oracles does not apply here.

import { gate, HEALTH, SIGN_IN_DAYS, SIGNED_OUT_AT, type Req as GateReq } from "../../../gate/core.ts";
import { GRANT_DAYS } from "../../../server/identity/grants.ts";
import { defineDemo } from "../../demos/demo-spec.ts";
import ARCH_MASTER_SPEC from "../../demos/erga-architecture-master.spec.ts";
import { GATE_ALL_ROUTES, GATE_OPEN_PATHS, loadCodebaseIndex, routeExists, verifyDemoSpec } from "../../demos/verify-demo-core.ts";
import { toyGate } from "../gate/toy.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { makeGateCfg } from "./diagram-helpers.ts";

type VerifierProbe =
  | { readonly kind: "parallel-isolation" }
  | { readonly kind: "fresh-codebase-index" }
  | { readonly kind: "gate-open-and-routes" }
  | { readonly kind: "static-grounding-fail-closed" }
  | { readonly kind: "all-machines-and-frames" }
  | { readonly kind: "gate-oracle-modes-and-mismatches" }
  | { readonly kind: "agent-bearer-sagent-and-sbridge" };

defineOracle<VerifierProbe>({
  id: "diagram.verify-core-invariants-and-routes",
  owns: ["dev/demos/verify-demo-core.ts"],
  law: {
    id: "diagram.verify-core",
    statement:
      "verifyDemoSpec isolates ParallelStep branches, indexes all live routes/bindings/tables/machines/refs, matches real gate() & toyGate() on open paths & route tables (no phantom POST /_edge/sign-out or GET /d/<id>/api/key or bogus wildcard matches), fails closed on missing bindings/constants/frames/machines, and verifies all gate modes & master spec.",
    authority: "dev/demos/verify-demo-core.ts + gate/core.ts + contracts/http/routes.ts",
  },
  histories: {
    enumerated: [
      { name: "parallel-isolation", history: { kind: "parallel-isolation" } },
      { name: "fresh-codebase-index", history: { kind: "fresh-codebase-index" } },
      { name: "gate-open-and-routes", history: { kind: "gate-open-and-routes" } },
      { name: "static-grounding-fail-closed", history: { kind: "static-grounding-fail-closed" } },
      { name: "all-machines-and-frames", history: { kind: "all-machines-and-frames" } },
      { name: "gate-oracle-modes-and-mismatches", history: { kind: "gate-oracle-modes-and-mismatches" } },
      { name: "agent-bearer-sagent-and-sbridge", history: { kind: "agent-bearer-sagent-and-sbridge" } },
    ],
  },
  states: [
    "parallel-isolation",
    "fresh-codebase-index",
    "gate-open-and-routes",
    "static-grounding-fail-closed",
    "all-machines-and-frames",
    "gate-oracle-modes-and-mismatches",
    "agent-bearer-sagent-and-sbridge",
  ],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(probe, observe) {
        observe("reach", probe.kind);
        if (probe.kind === "parallel-isolation") {
          const spec = defineDemo({
            id: "par-probe",
            title: "Parallel probe",
            status: "proposal",
            matrix: { axes: { m: ["a"] } },
            nodes: { a: { title: "A" }, b: { title: "B" } },
            wires: { w: { from: "a", to: "b", proto: "http" } },
            scenes: [
              {
                id: "par",
                label: "par",
                steps: [
                  {
                    kind: "parallel",
                    branches: [
                      [{ kind: "state", label: "gain-tok", effects: { gain: ["tok"] } }],
                      [{ kind: "hop", from: "a", to: "b", wire: "w", proto: "http", label: "needs-tok", requires: { holds: ["tok"] } }],
                    ],
                  },
                  { kind: "hop", from: "a", to: "b", wire: "w", proto: "http", label: "after-par", requires: { holds: ["tok"] } },
                ],
              },
            ],
          });
          const ledger = await verifyDemoSpec(spec, { trace: false });
          const caughtLeak = !ledger.ok && ledger.issues.some((i) => i.layer === "L3" && i.message.includes('"tok"'));
          const mergedAfter = !ledger.issues.some((i) => i.message.includes("after-par"));
          observe("res", { ok: caughtLeak && mergedAfter, detail: ledger.issues.map((i) => i.message) });
          return;
        }

        if (probe.kind === "fresh-codebase-index") {
          const idx = await loadCodebaseIndex(true);
          const hasRoutes =
            routeExists(idx.routes, "GET", "/_edge/sign-in") &&
            routeExists(idx.routes, "POST", "/api/tools/whoami") &&
            routeExists(idx.routes, "POST", "/api/operations/edit") &&
            routeExists(idx.routes, "POST", "/d/doc1/api/operations/edit") &&
            routeExists(idx.routes, "POST", "/mcp") &&
            routeExists(idx.routes, "WS", "/api/agent/bridge") &&
            routeExists(idx.routes, "WS", "/documents") &&
            routeExists(idx.routes, "GET", "/documents/archived") &&
            routeExists(idx.routes, "POST", "/api/agent") &&
            !routeExists(idx.routes, "POST", "/documents") &&
            !routeExists(idx.routes, "WS", "/mcp");
          const hasBindings = ["DB", "DOCUMENTS", "AGENTS", "FILES", "PersonAgent", "DocumentObject"].every((b) => idx.bindings.has(b));
          const hasTables = ["users", "identities", "documents", "agent_grants", "device_codes", "oauth_handoffs"].every((t) =>
            idx.tables.has(t)
          );
          const hasMachines = ["bridgeStep", "updateStep", "blockedStep", "threadEventStep", "idleStep", "replicaStep"].every((m) =>
            idx.machines.has(m)
          );
          const openPathsRef = idx.refs["gate.openPaths"];
          const accessOpenRef = idx.refs["gate.accessOpen"];
          const cookiesRef = idx.refs["gate.cookies"];
          const hasRefs =
            idx.refs["gate.SIGN_IN_DAYS"] === SIGN_IN_DAYS &&
            idx.refs["gate.GRANT_DAYS"] === GRANT_DAYS &&
            Array.isArray(openPathsRef) &&
            openPathsRef.includes(HEALTH) &&
            Array.isArray(accessOpenRef) &&
            accessOpenRef.includes(HEALTH) &&
            Array.isArray(cookiesRef) &&
            cookiesRef.includes("__Host-erga");
          const cached = await loadCodebaseIndex(false);
          observe("res", { ok: hasRoutes && hasBindings && hasTables && hasMachines && hasRefs && cached === idx });
          return;
        }

        if (probe.kind === "gate-open-and-routes") {
          const idx = await loadCodebaseIndex();
          const hasSignedOutAndHealth = GATE_OPEN_PATHS.includes(SIGNED_OUT_AT) && GATE_OPEN_PATHS.includes(HEALTH);
          const noPhantomPostSignOut = !GATE_ALL_ROUTES.some((r) => r.path === "/_edge/sign-out");
          const noPhantomGetKey = !GATE_ALL_ROUTES.some((r) => r.path === "/d/<id>/api/key");
          const rejectsBogus4Seg = !routeExists(idx.routes, "GET", "/completely/bogus/nonexistent/route");
          const rejectsGetKey = !routeExists(idx.routes, "GET", "/d/doc1/api/key");
          const rejectsPostKey = !routeExists(idx.routes, "POST", "/d/doc1/api/key");
          const acceptsDoc2Seg = routeExists(idx.routes, "GET", "/ada/launch-notes");
          const ssoCfg = makeGateCfg("sso", false);
          const req: GateReq = {
            method: "POST",
            host: ssoCfg.shell,
            path: "/_edge/sign-out",
            query: {},
            headers: {},
            cookies: {},
            id: "r1",
            now: 1_700_000_000_000,
            body: async () => "",
            live: async () => true,
          };
          const realAns = await gate(req, ssoCfg);
          const toyAns = await toyGate(req, ssoCfg);
          const postSignOut404 = realAns.do === "respond" && realAns.status === 404 && toyAns.do === "respond" && toyAns.status === 404;
          observe("res", {
            ok:
              hasSignedOutAndHealth &&
              noPhantomPostSignOut &&
              noPhantomGetKey &&
              rejectsBogus4Seg &&
              rejectsGetKey &&
              rejectsPostKey &&
              acceptsDoc2Seg &&
              postSignOut404,
          });
          return;
        }

        if (probe.kind === "static-grounding-fail-closed") {
          const broken = defineDemo({
            id: "broken-static",
            title: "Broken static",
            status: "verified",
            matrix: { axes: { mode: ["sso"] } },
            nodes: {
              n1: {
                title: "N1",
                planned: true,
                bindsTo: {
                  files: ["does/not/exist.ts"],
                  exports: [{ file: "gate/core.ts", symbol: "nonExistentExport99" }],
                  bindings: ["NO_SUCH_BINDING"],
                  tables: ["no_such_table"],
                  machines: ["noSuchStep"],
                },
                openPaths: ["/oauth/token", "/bogus/*", "/not-open"],
                constants: { shellCookieDays: 999, grantDays: 999, refDays: { $ref: "gate.SIGN_IN_DAYS" } },
              },
              n2: {
                title: "N2",
                bindsTo: {
                  files: ["does/not/exist.ts"],
                  exports: [
                    { file: "does/not/exist.ts", symbol: "x" },
                    { file: "gate/core.ts", symbol: "nonExistentExport99" },
                  ],
                  bindings: ["NO_SUCH_BINDING"],
                  tables: ["no_such_table"],
                  machines: ["noSuchStep"],
                },
                openPaths: { $ref: "gate.openPaths" },
              },
            },
            wires: { bad: { from: "missingA", to: "missingB", proto: "http" } },
            scenes: [],
          });
          const ledger = await verifyDemoSpec(broken, { trace: false });
          const codes = new Set(ledger.issues.map((i) => i.code));
          const expectedCodes = [
            "PLANNED_IN_VERIFIED",
            "MISSING_FILE",
            "MISSING_EXPORT",
            "MISSING_BINDING",
            "MISSING_TABLE",
            "MISSING_MACHINE",
            "OVERBROAD_OPEN_PATH",
            "INVALID_OPEN_PATH",
            "MISSING_OPEN_PATH",
            "CONSTANT_DRIFT",
            "UNKNOWN_WIRE_NODE",
          ];
          const allCaught =
            !ledger.ok && expectedCodes.every((c) => codes.has(c)) && ledger.resolvedConstants["n1.refDays"] === SIGN_IN_DAYS;
          observe("res", { ok: allCaught, missingCodes: expectedCodes.filter((c) => !codes.has(c)) });
          return;
        }

        if (probe.kind === "all-machines-and-frames") {
          const spec = defineDemo({
            id: "machines-probe",
            title: "All machines probe",
            status: "proposal",
            matrix: { axes: { mode: ["sso"] } },
            nodes: { a: { title: "A" }, b: { title: "B" } },
            wires: { w: { from: "a", to: "b", proto: "ws" } },
            scenes: [
              {
                id: "m",
                label: "m",
                steps: [
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "updateStep",
                      state: { at: "downloading", version: "v1", target: { version: "v2", sha256: "abc" } },
                      event: { on: "swapped", nextVersion: "v2", bundlePath: "/tmp/b.js", busy: true },
                      expectAt: "ready",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: { machine: "bridgeStep", state: {}, event: { on: "disconnect", id: "missing", now: 1 }, expectOk: true },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "blockedStep",
                      state: { at: "idle" },
                      event: { t: "sync", asking: ["p1"], open: false },
                      expectAt: "idle",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "blockedStep",
                      state: { at: "idle" },
                      event: { t: "sync", asking: ["p1"], open: false },
                      expectExpand: false,
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "threadEventStep",
                      state: { thread: "embedded" },
                      event: { t: "sync", thread: "local:b1:s1" },
                      expectAt: "apply",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "threadEventStep",
                      state: { thread: "embedded" },
                      event: { t: "sync", thread: "local:b1:s1" },
                      expectThread: "embedded",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "idleStep",
                      state: { at: "flushing", busy: 0, last: 0 },
                      event: { on: "flushed", now: 60_000, same: true, quiet: true, saved: true },
                      ms: 60_000,
                      expectAt: "resting",
                      expectDo: "flush",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "phaseNext",
                      state: { is: "closed" },
                      event: { on: "use" },
                      expectAt: "closed",
                      expectDo: "use",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "nextWrites",
                      state: { paths: { "a.html": "edited" }, since: 10, failures: 0 },
                      event: { on: "committed" },
                      expectAt: "empty",
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: {
                      machine: "nextCut",
                      state: { is: "dirty", burst: ["ada"] },
                      event: { on: "cut" },
                      expectAt: "cutting",
                      expectEffects: ["idle"],
                    },
                  },
                  {
                    kind: "state",
                    effects: {},
                    machineCheck: { machine: "unknownMachine" as "updateStep", state: {}, event: {} },
                  },
                  {
                    kind: "hop",
                    wire: "w",
                    from: "a",
                    to: "b",
                    proto: "ws",
                    label: "bad toBridge",
                    bridgeFrame: { direction: "toBridge", frame: { type: "bogus" } },
                  },
                ],
              },
            ],
          });
          const ledger = await verifyDemoSpec(spec, { trace: false });
          const machineErrs = ledger.issues.filter((i) => i.code === "MACHINE_ORACLE").length;
          const frameErrs = ledger.issues.filter((i) => i.code === "BRIDGE_SCHEMA").length;
          observe("res", { ok: !ledger.ok && machineErrs === 11 && frameErrs === 1, machineErrs, frameErrs });
          return;
        }

        if (probe.kind === "gate-oracle-modes-and-mismatches") {
          const masterLedger = await verifyDemoSpec(ARCH_MASTER_SPEC, { trace: false });
          const probeSpec = defineDemo({
            id: "gate-mismatch-probe",
            title: "Gate mismatch probe",
            status: "proposal",
            matrix: { axes: { mode: ["access", "sso"], site: ["same", "other"] } },
            nodes: { sshell: { title: "Shell" }, sbridge: { title: "Bridge" }, edge: { title: "Edge" }, worker: { title: "Worker" } },
            wires: { shell: { from: "sshell", to: "edge", proto: "http" }, link: { from: "sbridge", to: "edge", proto: "http" } },
            scenes: [
              {
                id: "g",
                label: "g",
                steps: [
                  { kind: "state", effects: { gain: ["sshell0", "sshell2", "smcp0"] } },
                  {
                    kind: "hop",
                    wire: "shell",
                    from: "sshell",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/documents",
                    secFetchDest: "document",
                    label: "browser docs",
                    gateExpect: { do: "forward", caller: "person" },
                  },
                  {
                    kind: "hop",
                    wire: "link",
                    from: "sbridge",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    method: "POST",
                    path: "/mcp",
                    label: "agent mcp",
                    gateExpect: { do: "forward", caller: "agent" },
                  },
                  {
                    kind: "hop",
                    wire: "shell",
                    from: "sshell",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/documents",
                    label: "wrong caller",
                    gateExpect: { do: "forward", caller: "agent" },
                  },
                  {
                    kind: "hop",
                    wire: "shell",
                    from: "sshell",
                    to: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/_edge/accept",
                    host: "accept",
                    label: "wrong status",
                    gateExpect: { do: "respond", status: 200 },
                  },
                ],
              },
            ],
          });
          const res = await verifyDemoSpec(probeSpec, { trace: false });
          const callerMismatch = res.issues.some((i) => i.code === "GATE_ORACLE" && i.message.includes('forwarded caller "person"'));
          const statusMismatch = res.issues.some((i) => i.code === "GATE_ORACLE" && i.message.includes("returned HTTP"));
          const siteSpec = defineDemo({
            id: "site-probe",
            title: "Site probe",
            status: "proposal",
            matrix: { axes: { site: ["same", "other"] } },
            nodes: { sframe: { title: "Frame" }, edge: { title: "Edge" }, doc: { title: "Doc" } },
            wires: { frame: { from: "sframe", to: "edge", proto: "http" } },
            scenes: [
              {
                id: "s",
                label: "s",
                steps: [
                  { kind: "state", effects: { gain: ["sshell2"] } },
                  {
                    kind: "branch",
                    when: (c) => c.site === "same",
                    steps: [
                      {
                        kind: "hop",
                        wire: "frame",
                        from: "sframe",
                        to: "doc",
                        via: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/d/:id/api/start",
                        host: "content",
                        secFetchDest: "empty",
                        label: "same-site content",
                        gateExpect: { do: "forward", caller: "none" },
                      },
                    ],
                    otherwise: [
                      {
                        kind: "hop",
                        wire: "frame",
                        from: "sframe",
                        to: "doc",
                        via: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/d/:id/api/start",
                        host: "content",
                        secFetchDest: "empty",
                        label: "other-site content",
                        gateExpect: { do: "forward", caller: "none" },
                      },
                    ],
                  },
                ],
              },
            ],
          });
          const siteRes = await verifyDemoSpec(siteSpec, { trace: false });
          observe("res", {
            ok:
              masterLedger.ok &&
              masterLedger.gateChecks > 0 &&
              masterLedger.machineChecks > 0 &&
              masterLedger.frameChecks > 0 &&
              callerMismatch &&
              statusMismatch &&
              siteRes.ok,
          });
          return;
        }

        const bearerSpec = defineDemo({
          id: "bearer-probe",
          title: "Bearer probe",
          status: "proposal",
          matrix: { axes: { mode: ["oauth", "sso"], site: ["same"] } },
          nodes: { sagent: { title: "Agent" }, sbridge: { title: "Bridge" }, edge: { title: "Edge" }, worker: { title: "Worker" } },
          wires: { curl: { from: "sagent", to: "edge", proto: "http" }, link: { from: "sbridge", to: "edge", proto: "http" } },
          scenes: [
            {
              id: "s",
              label: "s",
              steps: [
                { kind: "state", effects: { gain: ["c-tok", "smcp0"] } },
                {
                  kind: "hop",
                  wire: "curl",
                  from: "sagent",
                  to: "worker",
                  via: "edge",
                  proto: "http",
                  method: "POST",
                  path: "/mcp",
                  label: "sagent mcp",
                  gateExpect: { do: "forward", caller: "agent" },
                },
                {
                  kind: "hop",
                  wire: "link",
                  from: "sbridge",
                  to: "worker",
                  via: "edge",
                  proto: "http",
                  method: "POST",
                  path: "/mcp",
                  label: "sbridge mcp",
                  gateExpect: { do: "forward", caller: "agent" },
                },
              ],
            },
          ],
        });
        const ledger = await verifyDemoSpec(bearerSpec, { trace: false });
        observe("res", { ok: ledger.ok && ledger.gateChecks === 4 });
      },
    },
  ],
  check(_p, trace, expected) {
    const got = trace.find((o) => o.checkpoint === "res")?.value as { ok?: boolean } | undefined;
    if (!got) return violation("diagram.verify-core", "res", "missing res observation");
    return differs("diagram.verify-core", "res", { ok: got.ok }, expected) ?? pass;
  },
  calibrations: [
    {
      name: "parallel-leak-fails",
      law: "diagram.verify-core",
      history: "parallel-isolation",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
