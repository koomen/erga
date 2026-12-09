// Unified Auth Plan Oracle (Active — Phase 0): Document viewing access rules.
// Encodes the exact document access law over generated multi-step histories of shares, share revocations,
// public-link sharing, Anyone levels, domain/group rules, and a user's own role cleared. Phase 2's `/d/<id>/files/*`
// oracle builds directly on this same independent access model (`specCanViewDocument`).

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, callerHeader, makeHttpsApp, PLAN_NOW_MS, PLAN_PHASE_LABEL } from "./phases.ts";
import { type SpecAccessWorld, type SpecAnyone, type SpecUserState, specCanViewDocument, specUserAllowed } from "./spec-model.ts";

const AccessStepSchema = Schema.Literals([
  "share-bob-viewer",
  "share-bob-editor",
  "unshare-bob",
  "share-public",
  "unshare-public",
  "public-sharing-on",
  "public-sharing-off",
  "anyone-none",
  "anyone-public",
  "anyone-read",
  "add-domain-rule",
  "remove-domain-rule",
  "clear-bob-role",
  "restore-bob",
]);

const AccessHistorySchema = Schema.Struct({
  steps: Schema.Array(AccessStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type AccessHistory = typeof AccessHistorySchema.Type;

interface AccessMatrix {
  readonly owner: boolean;
  readonly bob: boolean;
  readonly cyDomain: boolean;
  readonly danAnyone: boolean;
  readonly anon: boolean;
}

function makeInitialSpecWorld(): {
  anyone: SpecAnyone;
  publicSharing: boolean;
  rules: { group: string; access: "read" | "write" }[];
  users: Map<string, SpecUserState>;
  shares: Map<string, "viewer" | "commenter" | "editor">;
} {
  return {
    anyone: "none",
    publicSharing: false,
    rules: [],
    users: new Map<string, SpecUserState>([
      ["ada", { login: "ada", isAdmin: true, ownAccess: "write", groups: [] }],
      ["bob", { login: "bob", isAdmin: false, ownAccess: "write", groups: [] }],
      ["cy", { login: "cy", isAdmin: false, ownAccess: null, groups: ["workspace:example.com"] }],
      ["dan", { login: "dan", isAdmin: false, ownAccess: null, groups: [] }],
    ]),
    // cy and dan have pre-existing document shares so domain-rule & Anyone transitions directly gate their view access!
    shares: new Map([
      ["cy", "viewer"],
      ["dan", "viewer"],
    ]),
  };
}

function evalSpecMatrix(history: AccessHistory): AccessMatrix[] {
  const s = makeInitialSpecWorld();
  const out: AccessMatrix[] = [];
  for (const step of history.steps) {
    switch (step) {
      case "share-bob-viewer":
        if (
          specUserAllowed(
            {
              anyone: s.anyone,
              publicSharing: s.publicSharing,
              rules: s.rules,
              users: s.users,
              doc: { id: "docacc01", owner: "ada", shares: s.shares },
            },
            "bob"
          )
        ) {
          s.shares.set("bob", "viewer");
        }
        break;
      case "share-bob-editor":
        if (
          specUserAllowed(
            {
              anyone: s.anyone,
              publicSharing: s.publicSharing,
              rules: s.rules,
              users: s.users,
              doc: { id: "docacc01", owner: "ada", shares: s.shares },
            },
            "bob"
          )
        ) {
          s.shares.set("bob", "editor");
        }
        break;
      case "unshare-bob":
        s.shares.delete("bob");
        break;
      case "share-public":
        if (s.publicSharing && s.anyone !== "none") s.shares.set("*", "viewer");
        break;
      case "unshare-public":
        s.shares.delete("*");
        break;
      case "public-sharing-on":
        s.publicSharing = true;
        break;
      case "public-sharing-off":
        s.publicSharing = false;
        break;
      case "anyone-none":
        s.anyone = "none";
        s.publicSharing = false;
        break;
      case "anyone-public":
        s.anyone = "public";
        break;
      case "anyone-read":
        s.anyone = "read";
        break;
      case "add-domain-rule":
        if (!s.rules.some((r) => r.group === "workspace:example.com")) {
          s.rules.push({ group: "workspace:example.com", access: "read" });
        }
        break;
      case "remove-domain-rule":
        s.rules = s.rules.filter((r) => r.group !== "workspace:example.com");
        break;
      case "clear-bob-role":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: null });
        break;
      case "restore-bob":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: "write" });
        break;
    }
    const world: SpecAccessWorld = {
      anyone: s.anyone,
      publicSharing: s.publicSharing,
      rules: s.rules,
      users: s.users,
      doc: { id: "docacc01", owner: "ada", shares: s.shares },
    };
    // On an open-sign-in app, a user with no role and no rule, whose session is null, falls back to unauthenticated view
    // if and only if the document is public; Directory.access / signed-in viewing itself rejects them.
    const anonCan = specCanViewDocument(world, null);
    out.push({
      owner: specCanViewDocument(world, "ada"),
      bob: specCanViewDocument(world, "bob") || anonCan,
      cyDomain: specCanViewDocument(world, "cy") || anonCan,
      danAnyone: specCanViewDocument(world, "dan") || anonCan,
      anon: anonCan,
    });
  }
  return out;
}

defineOracle<AccessHistory, AccessHistory, AccessMatrix[]>({
  id: "plan.access.document-view-rules",
  owns: ["server/directory/directory.ts", "server/directory/users.ts", "server/directory/access.ts", "server/documents/view.ts"],
  law: {
    id: "PLAN.PHASE0.ACCESS_DOCUMENT_VIEW",
    statement:
      "[Phase 0] Document viewing enforces ownership, explicit shares and unshares, public-link sharing + Anyone levels, Workspace domain rules, and a user's own role cleared identically to the independent access model.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Access); server/directory/; server/documents/view.ts`,
  },
  arbitrary: Arbitrary.schema(AccessHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "share-unshare-and-clear-bob-role",
        enters: ["share-bob-viewer", "unshare-bob", "clear-bob-role"],
        build: () => ({ steps: ["share-bob-viewer", "share-bob-editor", "unshare-bob", "share-bob-viewer", "clear-bob-role"] }),
      },
      {
        name: "public-doc-toggle-and-anyone-none",
        enters: ["anyone-public", "public-sharing-on", "share-public", "public-sharing-off", "anyone-none"],
        build: () => ({
          steps: ["anyone-public", "public-sharing-on", "share-public", "public-sharing-off", "public-sharing-on", "anyone-none"],
        }),
      },
      {
        name: "domain-rule-add-and-remove",
        enters: ["add-domain-rule", "remove-domain-rule", "anyone-read"],
        build: () => ({ steps: ["add-domain-rule", "remove-domain-rule", "anyone-read", "anyone-none"] }),
      },
      {
        name: "public-sharing-before-anyone-read",
        enters: ["public-sharing-on", "anyone-read", "share-public"],
        build: () => ({ steps: ["public-sharing-on", "anyone-read", "share-public"] }),
      },
    ],
  },
  states: [
    "share-bob-viewer",
    "unshare-bob",
    "clear-bob-role",
    "anyone-public",
    "public-sharing-on",
    "share-public",
    "public-sharing-off",
    "anyone-none",
    "add-domain-rule",
    "remove-domain-rule",
    "anyone-read",
  ],
  measured: ["share-bob-editor", "unshare-public", "restore-bob"],
  reached: (plan) => plan.steps,
  determinism: true,
  model: (plan) => evalSpecMatrix(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const h = makeHttpsApp({ signInMode: "oauth" });
        const root = { login: "root", admin: true };
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        const bob = await h.seedUser("bob", { role: "user", access: "write" });
        const cy = await h.seedUser("cy", { role: "user", access: "read", groups: ["workspace:example.com"] });
        const dan = await h.seedUser("dan", { role: "user", access: "read", groups: [] });
        await h.seedDoc("ada", "docacc01", "notes");

        const whoAda = { login: "ada", admin: true };
        // Grant cy and dan document shares first, then clear their individual server access so domain rules & Anyone decide!
        let clockMs = PLAN_NOW_MS;
        await h.dir.share(whoAda, "docacc01", "cy", "viewer");
        await h.dir.share(whoAda, "docacc01", "dan", "viewer");
        await h.dir.users.add(root, "cy", { access: null });
        await h.dir.users.add(root, "dan", { access: null });
        let ruleId: number | null = null;
        const viewAs = async (who: { provider: string; sub: string; login: string } | null): Promise<boolean> => {
          const headers: Record<string, string> = {
            accept: "text/html",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
          };
          if (who) {
            // Each view probes current access rules with a fresh sign-in after the preceding step.
            const signInMs = ++clockMs;
            Object.assign(
              headers,
              callerHeader({
                kind: "person",
                p: who.provider,
                sub: who.sub,
                email: `${who.login}@example.com`,
                name: who.login,
                i: signInMs,
                e: Math.floor(signInMs / 1000) + 3600,
              })
            );
          }
          const res = await h.callApp(new Request(`https://${APP_HOST}/ada/notes`, { method: "GET", headers }));
          return res.status === 200;
        };

        const matrices: AccessMatrix[] = [];
        for (const step of plan.steps) {
          switch (step) {
            case "share-bob-viewer":
              await h.dir.share(whoAda, "docacc01", "bob", "viewer").catch(() => {});
              break;
            case "share-bob-editor":
              await h.dir.share(whoAda, "docacc01", "bob", "editor").catch(() => {});
              break;
            case "unshare-bob":
              await h.dir.share(whoAda, "docacc01", "bob", null);
              break;
            case "share-public":
              await h.dir.share(whoAda, "docacc01", "*", "viewer").catch(() => {});
              break;
            case "unshare-public":
              await h.dir.share(whoAda, "docacc01", "*", null);
              break;
            case "public-sharing-on":
              await h.dir.config.set(root, "public_sharing", true).catch(() => {});
              break;
            case "public-sharing-off":
              await h.dir.config.set(root, "public_sharing", false);
              break;
            case "anyone-none":
              await h.dir.config.set(root, "anyone_access", "none");
              break;
            case "anyone-public":
              await h.dir.config.set(root, "anyone_access", "public");
              break;
            case "anyone-read":
              await h.dir.config.set(root, "anyone_access", "read");
              break;
            case "add-domain-rule": {
              const r = await h.dir.rules.add(root, { kind: "workspace", value: "example.com", access: "read" });
              ruleId = r.id;
              break;
            }
            case "remove-domain-rule":
              if (ruleId != null) {
                await h.dir.rules.remove(root, ruleId);
                ruleId = null;
              }
              break;
            case "clear-bob-role":
              await h.dir.users.add(root, "bob", { access: null });
              break;
            case "restore-bob":
              await h.dir.users.add(root, "bob", { role: "user", access: "write" });
              break;
          }
          matrices.push({
            owner: await viewAs({ ...ada, login: "ada" }),
            bob: await viewAs({ ...bob, login: "bob" }),
            cyDomain: await viewAs({ ...cy, login: "cy" }),
            danAnyone: await viewAs({ ...dan, login: "dan" }),
            anon: await viewAs(null),
          });
        }
        observe("matrices", matrices);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("matrices", evalSpecMatrix(plan));
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "matrices")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.ACCESS_DOCUMENT_VIEW", "matrices", trace.find((o) => o.checkpoint === "matrices")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-unshared-bob-still-viewing",
      law: "PLAN.PHASE0.ACCESS_DOCUMENT_VIEW",
      history: "share-unshare-and-clear-bob-role",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[2] = { ...arr[2]!, bob: true };
          return { ...o, value: arr };
        }),
    },
    {
      name: "catches-public-doc-visible-when-public-sharing-off",
      law: "PLAN.PHASE0.ACCESS_DOCUMENT_VIEW",
      history: "public-doc-toggle-and-anyone-none",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[3] = { ...arr[3]!, anon: true };
          return { ...o, value: arr };
        }),
    },
  ],
});
