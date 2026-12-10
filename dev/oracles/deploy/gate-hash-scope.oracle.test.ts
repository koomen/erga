// Oracle: `gateHash()` and `gateInputPaths()` cover exactly the sources that build AWS `GatePages` —
// every edge edit moves `gateHash()`, every server-only `gate/` edit leaves it unchanged.
//
// Below the standard: 23% of the faults planted in deploy/release.ts are caught (49 of 205).

import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { gateHash, gateInputPaths } from "../../../deploy/release.ts";
import { ROOT } from "../../../deploy/root.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";
import PAGES_INLINE from "../../../gate/inputs.json";
import { defineOracle, differs, pass } from "../index.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

/** Computes the exact set of repo files actually loaded by `gate/build.ts` (once per process) via `Bun.build({ metafile: true })`. */
let loadedCache: Promise<Set<string>> | null = null;
function actualEdgeLoaded(): Promise<Set<string>> {
  if (!loadedCache) {
    loadedCache = (async () => {
      const loaded = new Set<string>();
      const origBuild = Bun.build;
      (Bun as unknown as { build: typeof Bun.build }).build = (async (opts: Parameters<typeof Bun.build>[0]) => {
        const res = await origBuild({ ...opts, metafile: true } as Parameters<typeof Bun.build>[0]);
        const meta = (res as { metafile?: { inputs?: Record<string, unknown> } }).metafile;
        for (const p of Object.keys(meta?.inputs ?? {})) {
          const rel = relative(ROOT, resolve(process.cwd(), p)).split("\\").join("/");
          if (!rel.startsWith("..") && !rel.startsWith("/") && !rel.includes("node_modules/")) loaded.add(rel);
        }
        return res;
      }) as typeof Bun.build;
      try {
        await buildPagesFunctions({ shell: "erga.example.com", https: true }, false, () => {});
      } finally {
        (Bun as unknown as { build: typeof Bun.build }).build = origBuild;
      }
      loaded.add("gate/build.ts");
      loaded.add("gate/inputs.json");
      return loaded;
    })();
  }
  return loadedCache;
}

const SERVER_ONLY_FILES = [
  "gate/core.ts",
  "gate/agents.ts",
  "gate/http.ts",
  "gate/oidc.ts",
  "gate/mounts/web.ts",
  "gate/alb.ts",
  "gate/port.ts",
  "gate/access.ts",
  "gate/sso.ts",
] as const;

const EDGE_FILES = ["gate/build.ts", "gate/inputs.json", PAGES_INLINE.loader, PAGES_INLINE.sw, "shared/offline.ts"] as const;

const GateHashPlan = Schema.Struct({
  target: Schema.Literals([
    ...SERVER_ONLY_FILES,
    ...EDGE_FILES,
    "new-server-file",
    "new-transitive-ts",
    "new-transitive-js-spec",
    "new-transitive-dir-index",
    "missing-build-file",
    "missing-manifest-target",
  ]),
  edit: Schema.Boolean,
});
type GateHashPlan = typeof GateHashPlan.Type;

interface GateHashOutcome {
  exactMetaMatch: boolean;
  threw: boolean;
  inPaths: boolean;
  moved: boolean;
}

const SERVER_SET = new Set<string>([...SERVER_ONLY_FILES, "new-server-file"]);
const ERROR_SET = new Set<string>(["missing-build-file", "missing-manifest-target"]);

function toyGateHash(p: GateHashPlan): GateHashOutcome {
  if (ERROR_SET.has(p.target)) {
    return p.edit
      ? { exactMetaMatch: true, threw: true, inPaths: false, moved: false }
      : { exactMetaMatch: true, threw: false, inPaths: false, moved: false };
  }
  if (SERVER_SET.has(p.target)) {
    return { exactMetaMatch: true, threw: false, inPaths: false, moved: false };
  }
  return { exactMetaMatch: true, threw: false, inPaths: true, moved: p.edit };
}

/** Copies the gate directory and all current edge inputs into an isolated temp workspace. */
function makeSnapshot(): string {
  const tmp = mkdtempSync(join(tmpdir(), "erga-gate-hash-oracle-"));
  cpSync(join(ROOT, "gate"), join(tmp, "gate"), { recursive: true });
  for (const rel of gateInputPaths()) {
    if (rel.startsWith("gate/")) continue;
    const dst = join(tmp, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(ROOT, rel), dst);
  }
  return tmp;
}

defineOracle<GateHashPlan, GateHashPlan, GateHashOutcome>({
  id: "deploy.gate-hash-edge-scope",
  owns: ["deploy/release.ts"],
  law: {
    id: "deploy.gate-hash-edge-scope",
    statement:
      "gateInputPaths() equals the exact set of AWS GatePages edge build inputs (loaded by Bun.build plus gate/build.ts and gate/inputs.json): every server-only gate/ edit (including core.ts, agents.ts, alb.ts, web.ts) leaves gateHash() unchanged, every edge or transitive-import edit moves gateHash(), and missing edge roots fail closed.",
    authority: "deploy/release.ts, gate/build.ts, gate/inputs.json",
  },
  arbitrary: Arbitrary.schema(GateHashPlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    constructed: [
      con("server-edit-core-ts-unchanged", ["server-only"], () => ({ target: "gate/core.ts", edit: true })),
      con("server-edit-agents-ts-unchanged", ["server-only"], () => ({ target: "gate/agents.ts", edit: true })),
      con("server-edit-web-ts-unchanged", ["server-only"], () => ({ target: "gate/mounts/web.ts", edit: true })),
      con("server-edit-alb-ts-unchanged", ["server-only"], () => ({ target: "gate/alb.ts", edit: true })),
      con("server-edit-port-ts-unchanged", ["server-only"], () => ({ target: "gate/port.ts", edit: true })),
      con("server-edit-access-ts-unchanged", ["server-only"], () => ({ target: "gate/access.ts", edit: true })),
      con("server-edit-sso-ts-unchanged", ["server-only"], () => ({ target: "gate/sso.ts", edit: true })),
      con("new-server-file-unchanged", ["server-only"], () => ({ target: "new-server-file", edit: true })),
      con("edge-edit-build-ts-moves", ["edge"], () => ({ target: "gate/build.ts", edit: true })),
      con("edge-edit-inputs-json-moves", ["edge"], () => ({ target: "gate/inputs.json", edit: true })),
      con("edge-edit-loader-moves", ["edge"], () => ({ target: PAGES_INLINE.loader, edit: true })),
      con("edge-edit-sw-moves", ["edge"], () => ({ target: PAGES_INLINE.sw, edit: true })),
      con("edge-edit-offline-shared-moves", ["edge"], () => ({ target: "shared/offline.ts", edit: true })),
      con("new-transitive-ts-moves", ["edge"], () => ({ target: "new-transitive-ts", edit: true })),
      con("new-transitive-js-spec-moves", ["edge"], () => ({ target: "new-transitive-js-spec", edit: true })),
      con("new-transitive-dir-index-moves", ["edge"], () => ({ target: "new-transitive-dir-index", edit: true })),
      con("missing-build-file-throws", ["fail-closed"], () => ({ target: "missing-build-file", edit: true })),
      con("missing-manifest-target-throws", ["fail-closed"], () => ({ target: "missing-manifest-target", edit: true })),
    ],
  },
  states: ["server-only", "edge", "fail-closed"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const expectedLoaded = await actualEdgeLoaded();
        const realHashed = new Set(gateInputPaths());
        const exactMetaMatch =
          [...expectedLoaded].every((f) => realHashed.has(f)) &&
          [...realHashed].every((f) => expectedLoaded.has(f)) &&
          (readdirSync(join(ROOT, "gate"), { recursive: true }) as string[])
            .filter((f) => /\.(ts|jsonc?)$/.test(f))
            .map((f) => `gate/${f.split("\\").join("/")}`)
            .filter((f) => !expectedLoaded.has(f))
            .every((f) => !realHashed.has(f));

        const tmp = makeSnapshot();
        try {
          const gateDir = join(tmp, "gate");
          const base = gateHash(gateDir, tmp);
          let checkRel = p.target as string;

          if (p.edit) {
            if (p.target == "new-server-file") {
              checkRel = "gate/private-probe.ts";
              writeFileSync(join(tmp, checkRel), "export const privateOnly = 1;\n");
            } else if (p.target == "new-transitive-ts") {
              checkRel = "shared/probe-edge-ts.ts";
              writeFileSync(join(tmp, checkRel), "export const X = 1;\n");
              const loader = join(tmp, PAGES_INLINE.loader);
              writeFileSync(loader, `import { X } from "../../shared/probe-edge-ts";\nvoid X;\n${readFileSync(loader, "utf8")}`);
            } else if (p.target == "new-transitive-js-spec") {
              checkRel = "shared/probe-edge-js.ts";
              writeFileSync(join(tmp, checkRel), "export const Y = 1;\n");
              const loader = join(tmp, PAGES_INLINE.loader);
              writeFileSync(loader, `import { Y } from "../../shared/probe-edge-js.js";\nvoid Y;\n${readFileSync(loader, "utf8")}`);
            } else if (p.target == "new-transitive-dir-index") {
              checkRel = "shared/probe-dir/index.ts";
              mkdirSync(join(tmp, "shared/probe-dir"), { recursive: true });
              writeFileSync(join(tmp, checkRel), "export const Z = 1;\n");
              const loader = join(tmp, PAGES_INLINE.loader);
              writeFileSync(loader, `import { Z } from "../../shared/probe-dir";\nvoid Z;\n${readFileSync(loader, "utf8")}`);
            } else if (p.target == "missing-build-file") {
              rmSync(join(gateDir, "build.ts"));
            } else if (p.target == "missing-manifest-target") {
              writeFileSync(join(gateDir, "inputs.json"), JSON.stringify({ loader: "client/inline/does-not-exist.ts" }));
            } else if (p.target == "gate/inputs.json") {
              const raw = JSON.parse(readFileSync(join(tmp, p.target), "utf8")) as Record<string, string>;
              writeFileSync(join(tmp, p.target), `${JSON.stringify(raw, null, 4)}\n`);
            } else {
              const abs = join(tmp, p.target);
              writeFileSync(abs, `${readFileSync(abs, "utf8")}\n// probe-edit\n`);
            }
          }

          let threw = false;
          let inPaths = false;
          let moved = false;
          try {
            const paths = gateInputPaths(gateDir, tmp);
            const after = gateHash(gateDir, tmp);
            inPaths = paths.includes(checkRel) || (!p.edit && p.target.startsWith("new-") && !SERVER_SET.has(p.target));
            moved = after != base;
          } catch {
            threw = true;
          }

          const state = ERROR_SET.has(p.target) ? "fail-closed" : SERVER_SET.has(p.target) ? "server-only" : "edge";
          observe("reach", state);
          observe("outcome", { exactMetaMatch, threw, inPaths, moved } satisfies GateHashOutcome);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    },
  ],
  model: toyGateHash,
  check: (plan, trace, expected) =>
    differs(
      "deploy.gate-hash-edge-scope",
      `${plan.target}:edit=${plan.edit}`,
      trace.find((o) => o.checkpoint == "outcome")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "catches server-only gate/core.ts edit moving gateHash",
      law: "deploy.gate-hash-edge-scope",
      history: "server-edit-core-ts-unchanged",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as GateHashOutcome), moved: true } } : o
        ),
    },
    {
      name: "catches edge gate/build.ts edit failing to move gateHash",
      law: "deploy.gate-hash-edge-scope",
      history: "edge-edit-build-ts-moves",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as GateHashOutcome), moved: false } } : o
        ),
    },
    {
      name: "catches inline parent-fetch-sw.ts edit failing to move gateHash",
      law: "deploy.gate-hash-edge-scope",
      history: "edge-edit-sw-moves",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as GateHashOutcome), moved: false } } : o
        ),
    },
  ],
  determinism: true,
});
