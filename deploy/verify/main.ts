// Verifies the gate (gate/) end to end, on Cloudflare:
// `bun deploy/verify/main.ts <setting> [step...] [--browsers a,b]`.
// Every setting deploys a complete Erga of this checkout (with people and documents, deploy/verify/erga.ts), runs
// requests and real-browser editor journeys against it (deploy/verify/journeys.ts, deploy/verify/oauth.ts), and removes
// what it made. For SSO and Access settings, a scripted test issuer (deploy/verify/idp.ts) stands in for the
// organization's identity provider.
//
//   <setting>   the plan's number or name: 1 cf-oauth, 2 cf-sso, 3 cf-sso-same, 4 cf-access
//   step        deploy, check, remove; none: all three, in that order (remove also when a check fails).
//               update: on a setting that a run kept (`bun erga verify <n> --keep`), deploys again only the code and
//               the settings that changed, on the infrastructure that is there (verify/update.ts); then check
//   --browsers  chromium,firefox,webkit (the default: all three)
//
// `bun erga verify <setting>` runs the three steps as one run of the verify suite, with its prerequisites checked
// first and its result recorded (deploy/verify/cli.ts); the ops page shows it. With --keep it runs no remove, and
// `bun erga verify update <setting>` runs update and check. This command stays for one step alone.
//
// Every deploy runs the code that a real instance's deploy runs: the repository's pipeline (deploy/pipeline/).
//
// A run uses only the suite's own infrastructure, which this machine's settings name (deploy/verify/config.ts:
// .erga/verify.json, and the Cloudflare token): a Cloudflare account with two test zones and a Zero Trust team.
// The step `deploy` refuses a zone that holds something the suite did not make, and an account that does, unless the
// settings say that the account is shared (deploy/verify/dedicated.ts). A run makes, changes and deletes only
// resources named erga-verify-..., on hosts under the test zones: each call of Cloudflare's API is asked of that rule
// before it is sent (deploy/verify/safe.ts).
// A deployed setting's values (its edge key and Erga's secrets too) are in .erga/verify/verify-<n>.json of the main
// clone between the steps, and its results in verify-<n>-results.json there.
//
// It is not a part of the suite (`bun run test`): it needs the account, and takes minutes.

import { writeFileSync } from "node:fs";
import { deployCloudflare, removeCloudflare, updateCloudflare } from "./cloudflare.ts";
import { useDedicated } from "./dedicated.ts";
import { ergaChecks, GITHUB_CLIENT_CF } from "./erga.ts";
import { journeys } from "./journeys.ts";
import { gateInsideChecks, oauthJourney, oauthSignOutChecks } from "./oauth.ts";
import { dropRun, loadRun, Report, resultsFile, saveRun, settings } from "./run.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? null : args.splice(at, 2)[1];
};
const browsers = (flag("--browsers") ?? "chromium,firefox,webkit").split(",").filter(Boolean);
// The suite's account, for this process and the commands it starts.
await useDedicated();
const SETTINGS = settings();
const setting = SETTINGS.find((s) => String(s.n) == args[0] || s.name == args[0]);
if (!setting) {
  console.error(`Which setting? ${SETTINGS.map((s) => `${s.n} ${s.name}`).join(", ")}`);
  process.exit(2);
}
const steps = args.length > 1 ? args.slice(1) : ["deploy", "check", "remove"];
const results = (rows: Report["rows"]) => writeFileSync(resultsFile(String(setting.n)), JSON.stringify(rows, null, 2));

let failed = 0;
try {
  for (const step of steps) {
    if (step == "deploy") {
      saveRun(await deployCloudflare(setting));
      console.log(`Deployed setting ${setting.n} (${setting.name}).`);
    } else if (step == "update") {
      const did = await updateCloudflare(setting);
      console.log(`Updated setting ${setting.n} (${setting.name}): ${did.join(", ") || "nothing changed"}.`);
    } else if (step == "check") {
      const run = loadRun(setting.n);
      if (!run) throw new Error(`Setting ${setting.n} is not deployed: run the step "deploy" first.`);
      const report = new Report();
      await ergaChecks(run, report);
      if (run.who == "oauth") {
        const root = `https://${run.shell}`;
        await gateInsideChecks(report, {
          root,
          session: run.erga.session,
          githubClient: GITHUB_CLIENT_CF,
          seedDocs: false,
        });
        const address = run.erga.docs[0] ? `${root}${run.erga.docs[0].address}` : null;
        for (const name of browsers)
          await oauthJourney(report, name, name, { root, pages: run.content, session: run.erga.session, address });
        await oauthSignOutChecks(report, { root, session: run.erga.session });
      } else {
        await journeys(run, report, browsers);
      }
      results(report.rows);
      failed = report.failed;
      console.log(
        `\nSetting ${run.n} (${run.name}): ${report.rows.length - failed} of ${report.rows.length} rows pass or did not run; ${failed} fail.`
      );
    } else if (step != "remove") throw new Error(`No step "${step}": deploy, update, check or remove.`);
  }
} finally {
  if (steps.includes("remove")) {
    await removeCloudflare(setting);
    dropRun(setting.n);
  }
}
process.exit(failed ? 1 : 0);
