// Helpers and independent toy lifecycle model for the Architecture Diagram oracle suite.
// Discovers an optional local synced architecture-diagram `demo.js` under `~/.erga/docs`
// without hardcoding any username or hostname (AGENTS.md Rule 9).

import { createHash, createHmac } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { accessCaller } from "../../../gate/access.ts";
import { HEALTH, type Config as GateConfig, type Port as GatePort } from "../../../gate/core.ts";
import type {
  DemoMatrix,
  DemoNode,
  DemoStep,
  DemoWire,
  HopStep,
  LifecycleEvent,
  LifecycleState,
  Proto,
  StateStep,
} from "../../demos/demo-spec.ts";

/** Discovers the local synced architecture-diagram `demo.js` when present on disk; returns null in CI. */
export function findLocalDemoJs(): string | null {
  const fromEnv = process.env.ERGA_ARCH_DEMO_JS;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const docsRoot = join(homedir(), ".erga", "docs");
  if (!existsSync(docsRoot)) return null;
  let hosts: string[];
  try {
    hosts = readdirSync(docsRoot);
  } catch {
    return null;
  }
  for (const host of hosts) {
    const hostDir = join(docsRoot, host);
    let owners: string[];
    try {
      owners = readdirSync(hostDir);
    } catch {
      continue;
    }
    for (const owner of owners) {
      const candidate = join(hostDir, owner, "erga-architecture-master", "demo.js");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function readLocalDemoJs(): string | null {
  const p = findLocalDemoJs();
  return p ? readFileSync(p, "utf8") : null;
}

// ---------------------------------------------------------------- pure toy spec engine (independent reference)

export function toyExpandMatrix(matrix: DemoMatrix): Record<string, string>[] {
  const entries = Object.entries(matrix.axes);
  const out: Record<string, string>[] = [];
  const walk = (idx: number, acc: Record<string, string>) => {
    if (idx === entries.length) {
      if (!matrix.valid || matrix.valid(acc)) out.push({ ...acc });
      return;
    }
    const [k, vals] = entries[idx]!;
    for (const v of vals) walk(idx + 1, { ...acc, [k]: v });
  };
  walk(0, {});
  return out;
}

export function toyResolveSteps(steps: readonly DemoStep[], combo: Readonly<Record<string, string>>): (HopStep | StateStep)[] {
  const out: (HopStep | StateStep)[] = [];
  const walk = (list: readonly DemoStep[]) => {
    for (const s of list) {
      if (s.kind === "branch") {
        walk(s.when(combo) ? s.steps : (s.otherwise ?? []));
      } else if (s.kind === "parallel") {
        for (const b of s.branches) walk(b);
      } else {
        out.push(s);
      }
    }
  };
  walk(steps);
  return out;
}

export function toyInitialLifecycle(nodes: Readonly<Record<string, DemoNode>>): {
  nodeStates: Record<string, string>;
  holds: string[];
} {
  const nodeStates: Record<string, string> = {};
  for (const [id, node] of Object.entries(nodes)) {
    if (node.lifecycle) nodeStates[id] = node.lifecycle.initial;
  }
  return { nodeStates, holds: [] };
}

export function toyLifecycleStep(
  state: LifecycleState,
  ev: LifecycleEvent,
  nodes: Readonly<Record<string, DemoNode>>,
  wires: Readonly<Record<string, DemoWire>>
): { nodeStates: Record<string, string>; holds: string[]; errorTags: string[] } {
  const errorTags: string[] = [];
  const nextStates = { ...state.nodeStates };
  const nextHolds = new Set(state.holds);

  const apply = (eff?: { setState?: Readonly<Record<string, string>>; gain?: readonly string[]; lose?: readonly string[] }) => {
    if (!eff) return;
    for (const [id, st] of Object.entries(eff.setState ?? {})) {
      if (nodes[id]?.lifecycle) nextStates[id] = st;
    }
    for (const g of eff.gain ?? []) nextHolds.add(g);
    for (const l of eff.lose ?? []) nextHolds.delete(l);
  };

  if (ev.on === "state") {
    for (const [id, st] of Object.entries(ev.step.effects.setState ?? {})) {
      const node = nodes[id];
      if (!node) errorTags.push(`unknown-setState:${id}`);
      else if (!node.lifecycle) errorTags.push(`stateless-setState:${id}`);
      else if (!node.lifecycle.states.includes(st)) errorTags.push(`bad-state:${id}:${st}`);
    }
    apply(ev.step.effects);
    return { nodeStates: nextStates, holds: [...nextHolds].sort(), errorTags };
  }

  const h = ev.hop;
  const fromNode = nodes[h.from];
  const toNode = nodes[h.to];
  if (!fromNode) errorTags.push(`unknown-from:${h.from}`);
  if (!toNode) errorTags.push(`unknown-to:${h.to}`);
  if (h.via && !nodes[h.via]) errorTags.push(`unknown-via:${h.via}`);

  const wire = wires[h.wire];
  if (!wire) {
    errorTags.push(`unknown-wire:${h.wire}`);
  } else {
    const eps = new Set([wire.from, wire.to]);
    const connected = h.via ? eps.has(h.via) && (eps.has(h.from) || eps.has(h.to)) : eps.has(h.from) && eps.has(h.to);
    if (!connected) errorTags.push(`wire-mismatch:${h.wire}`);
    const allowed: readonly Proto[] = wire.protos ?? [wire.proto];
    if (!allowed.includes(h.proto)) errorTags.push(`proto-mismatch:${h.proto}`);
  }

  if (fromNode?.lifecycle) {
    const cur = state.nodeStates[h.from] ?? fromNode.lifecycle.initial;
    const canEmit = fromNode.lifecycle.canEmit ?? fromNode.lifecycle.states.filter((s) => s !== "absent");
    if (!canEmit.includes(cur)) errorTags.push(`sender-state:${h.from}:${cur}`);
    if (h.requires?.fromState && cur !== h.requires.fromState) errorTags.push(`req-fromState:${h.from}`);
  } else if (fromNode && h.requires?.fromState) {
    errorTags.push(`stateless-fromState:${h.from}`);
  }

  if (toNode?.lifecycle) {
    const cur = state.nodeStates[h.to] ?? toNode.lifecycle.initial;
    const eff = h.effects?.setState?.[h.to] ?? cur;
    const canReceive = toNode.lifecycle.canReceive ?? toNode.lifecycle.states.filter((s) => s !== "absent");
    if (!canReceive.includes(eff)) errorTags.push(`target-state:${h.to}:${cur}`);
    if (h.requires?.toState && cur !== h.requires.toState) errorTags.push(`req-toState:${h.to}`);
  } else if (toNode && h.requires?.toState) {
    errorTags.push(`stateless-toState:${h.to}`);
  }

  for (const req of h.requires?.holds ?? []) {
    if (!state.holds.has(req)) errorTags.push(`missing-hold:${req}`);
  }

  for (const [id, st] of Object.entries(h.effects?.setState ?? {})) {
    const node = nodes[id];
    if (!node) errorTags.push(`unknown-setState:${id}`);
    else if (!node.lifecycle) errorTags.push(`stateless-setState:${id}`);
    else if (!node.lifecycle.states.includes(st)) errorTags.push(`bad-state:${id}:${st}`);
  }

  apply(h.effects);
  return { nodeStates: nextStates, holds: [...nextHolds].sort(), errorTags };
}

/** Classifies a `lifecycleStep` error string into the same canonical tag used by `toyLifecycleStep`. */
export function classifyLifecycleError(msg: string): string {
  const m = (re: RegExp) => re.exec(msg);
  let r: RegExpExecArray | null;
  if ((r = m(/setState names unknown node "([^"]+)"/))) return `unknown-setState:${r[1]}`;
  if ((r = m(/node "([^"]+)" has no lifecycle \(cannot setState/))) return `stateless-setState:${r[1]}`;
  if ((r = m(/node "([^"]+)" has no lifecycle state "([^"]+)"/))) return `bad-state:${r[1]}:${r[2]}`;
  if ((r = m(/unknown sender node "([^"]+)"/))) return `unknown-from:${r[1]}`;
  if ((r = m(/unknown target node "([^"]+)"/))) return `unknown-to:${r[1]}`;
  if ((r = m(/unknown via node "([^"]+)"/))) return `unknown-via:${r[1]}`;
  if ((r = m(/unknown wire "([^"]+)"/))) return `unknown-wire:${r[1]}`;
  if ((r = m(/wire "([^"]+)" \([^)]+\) does not connect/))) return `wire-mismatch:${r[1]}`;
  if ((r = m(/hop protocol "([^"]+)" is incompatible/))) return `proto-mismatch:${r[1]}`;
  if ((r = m(/sender "([^"]+)" is in state "([^"]+)"/))) return `sender-state:${r[1]}:${r[2]}`;
  if ((r = m(/sender "([^"]+)" is "[^"]+", expected/))) return `req-fromState:${r[1]}`;
  if ((r = m(/sender "([^"]+)" has no lifecycle/))) return `stateless-fromState:${r[1]}`;
  if ((r = m(/target "([^"]+)" is in state "([^"]+)"/))) return `target-state:${r[1]}:${r[2]}`;
  if ((r = m(/target "([^"]+)" is "[^"]+", expected/))) return `req-toState:${r[1]}`;
  if ((r = m(/target "([^"]+)" has no lifecycle/))) return `stateless-toState:${r[1]}`;
  if ((r = m(/missing required credential\/chip "([^"]+)"/))) return `missing-hold:${r[1]}`;
  return `other:${msg}`;
}

/** Extracts wire IDs declared in `const WIRES = { ... };` inside `demo.js`. */
export function extractDemoJsWires(demoJs: string): string[] {
  const block = /const WIRES = \{([\s\S]*?)\};/.exec(demoJs)?.[1] ?? "";
  return [...block.matchAll(/^\s*([a-z]+):/gm)].map((m) => m[1]!).sort();
}

/** Extracts all `chip("id", ...)` IDs declared in `demo.js`. */
export function extractDemoJsDeclaredChips(demoJs: string): Set<string> {
  return new Set([...demoJs.matchAll(/chip\("([^"]+)"/g)].map((m) => m[1]!));
}

/** Extracts all `st.has["id"]` and `st.has.id` flags assigned in `demo.js`. */
export function extractDemoJsAssignedHasFlags(demoJs: string): Set<string> {
  const out = new Set<string>();
  for (const m of demoJs.matchAll(/st\.has\["([^"]+)"\]/g)) out.add(m[1]!);
  for (const m of demoJs.matchAll(/st\.has\.([a-zA-Z0-9_]+)\s*=/g)) out.add(m[1]!);
  return out;
}

const b64u = (buf: Buffer | Uint8Array) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const GATE_PORT: GatePort = {
  hmac: (key, text) => b64u(createHmac("sha256", key).update(text).digest()),
  sha256: (text) => b64u(createHash("sha256").update(text).digest()),
  enc: (text) => b64u(Buffer.from(text, "utf8")),
  dec: (text) => {
    try {
      return Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    } catch {
      return null;
    }
  },
  access: accessCaller,
};

export const TEST_KEY = "diagram-oracle-key-0123456789abcdef";

export function makeGateCfg(mode: "oauth" | "sso" | "access", sameSite: boolean): GateConfig {
  return {
    key: TEST_KEY,
    shell: "example.com",
    content: sameSite ? "pages.example.com" : "example-pages.com",
    https: true,
    open: mode === "oauth",
    idp: mode === "access" ? "access" : { github: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email" } },
    agents: "oauth",
    health: HEALTH,
  };
}
