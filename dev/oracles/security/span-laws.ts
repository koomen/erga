// Trace data can leave the server. Check the call sites, including deployment and rarely taken paths,
// so the law doesn't depend on which paths a sample conversation happened to take.
import { readFileSync } from "node:fs";
import { sourceFiles } from "../../graph.ts";
import { defineOracle, differs, pass } from "../index.ts";

const expected = ["Agent.request", "Agent.tool", "Agent.turn", "Deploy.run", "History.cutVersion", "Room.flush"];
const tracing =
  /\b(?:withSpanScoped|withSpan|makeSpanScoped|makeSpan|useSpan|annotateSpans|annotateCurrentSpan|currentSpan|currentParentSpan|Tracer|Effect\.fn)\b/g;

function spanNames() {
  const names: string[] = [];
  const ts = new Bun.Transpiler({ loader: "ts" });
  for (const file of sourceFiles()) {
    if (file.startsWith("tests/") || file.startsWith("dev/oracles/")) continue;
    const source = readFileSync(file, "utf8");
    if (source.search(tracing) < 0) continue;
    const code = ts.transformSync(source);
    for (const match of code.matchAll(tracing)) {
      // Only a literal name, no options (including attributes), no later annotation.
      const literal = /^withSpan\("([A-Za-z.]+)"\)/.exec(code.slice(match.index));
      names.push(literal?.[1] ?? file + ": check " + match[0]);
    }
  }
  return names.sort();
}

defineOracle({
  id: "security.span-privacy",
  owns: ["agents/run.ts", "agents/model-turn.ts", "document/history/history.ts", "document/room/room.ts", "deploy/deployer/deploy.ts"],
  law: {
    id: "names-only",
    statement: "No document or conversation content in spans. Each has only a fixed operation name.",
    authority: "agents/run.ts, agents/model-turn.ts, document/history/history.ts, document/room/room.ts, deploy/deployer/deploy.ts",
  },
  histories: { fixed: [{ name: "all spans carry names only", history: null }] },
  model: () => expected,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (_, observe) => {
        observe("spans", spanNames());
      },
    },
  ],
  check: (_, trace, names) => differs("names-only", "spans", trace[0]?.value, names) ?? pass,
});
