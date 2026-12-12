// The Deploy oracle: setting up an instance (the plan, the flow, the store), the command line and its config, the
// deployer and its control table, releases and the registry, Cloudflare and AWS hosts with their deployers, the
// account-safety check, and `bun erga audit` on both hosts. One oracle; each group of laws is a module beside it, with
// its own `Survivors:` at its top.
//
// Trap: plant faults in deploy code (gaps.ts, or by hand) only inside dev/oracles/deploy-sandbox.ts. A fault there can
// ask the real network or read a real login: the tool's workers run without tests/helpers/no-network.ts.

import "./own-facts-laws.ts";
import "./own-flow-laws.ts";
import "./cli-flow-laws.ts";
import "./control-laws.ts";
import "./deployer-laws.ts";
import "./instance-look-laws.ts";
import "./release-laws.ts";
import "./verify-safe-laws.ts";
import "./cloudflare-laws.ts";
import "./cloudflare-audit-posture-laws.ts";
import "./aws-cli-laws.ts";
import "./aws-deployer-laws.ts";
import "./aws-audit-bundle-laws.ts";
import "./aws-audit-posture-laws.ts";
import "./aws-audit-units-laws.ts";
import "./gate-hash-scope-laws.ts";
