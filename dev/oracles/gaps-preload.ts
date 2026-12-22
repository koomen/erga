// Bun preload hook for `dev/oracles/gaps.ts`: swaps only the exact instrumented target file path(s)
// in memory via `Bun.plugin` `onLoad`, with zero working-tree modifications.
// Also loads tests/helpers/no-real-erga.ts so mutated code can never write into the main clone's real .erga/.

import "../../tests/helpers/no-real-erga.ts";
import "../../tests/helpers/shared-modules.ts";
import { readFileSync } from "node:fs";

interface PlanFile {
  targets: Record<string, string>;
}

declare global {
  var __ergaMutantId: number | undefined;
  var __ergaMutantHits: Set<number> | undefined;
}

const planPath = process.env.ERGA_GAPS_PLAN;
if (planPath) {
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as PlanFile;
  const targets = plan.targets;
  const escaped = Object.keys(targets).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  globalThis.__ergaGapsSilent = true;
  // (A load-time worker of gaps.ts starts with its fault in place, before the first import.)
  const preset = Number(process.env.ERGA_GAPS_MUTANT ?? -1);
  globalThis.__ergaMutantId = Number.isInteger(preset) ? preset : -1;
  globalThis.__ergaMutantHits = new Set<number>();

  if (escaped.length > 0) {
    // An oracle may load a target a second time with a query (`settings.ts?fresh=1`): that copy gets the faults too.
    const filter = new RegExp(`^(?:${escaped.join("|")})(?:\\?.*)?$`);
    Bun.plugin({
      name: "erga-oracle-gaps",
      setup(build) {
        build.onLoad({ filter }, (args) => {
          const contents = targets[args.path.replace(/\?.*$/, "")];
          if (contents === undefined) return;
          return { contents, loader: "js" };
        });
      },
    });
  }
}
