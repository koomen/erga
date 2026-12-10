// Document viewing access rules oracle, imported by dev/oracles/data/data-directory.oracle.test.ts.
// Encodes the exact document access law over generated multi-step histories of shares, share revocations,
// public-link sharing, anyone_sign_in, domain/group rules, and a user's own role cleared.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, makeHttpsApp, PLAN_NOW_MS, withCaller } from "../https-app.ts";
import { type SpecAccessWorld, type SpecUserState, specCanViewDocument, specUserAllowed } from "../auth-model.ts";
import { checkViewDocumentBoundaries } from "./directory-view-checks.ts";

const AccessStepSchema = Schema.Literals([
  "share-bob-viewer",
  "share-bob-editor",
  "unshare-bob",
  "share-public",
  "unshare-public",
  "public-sharing-on",
  "public-sharing-off",
  "anyone-sign-in-off",
  "anyone-sign-in-on",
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
  anyoneSignIn: boolean;
  publicSharing: boolean;
  rules: string[];
  users: Map<string, SpecUserState>;
  shares: Map<string, "viewer" | "commenter" | "editor">;
} {
  return {
    anyoneSignIn: false,
    publicSharing: false,
    rules: [],
    users: new Map<string, SpecUserState>([
      ["ada", { login: "ada", isAdmin: true, ownAccess: true, groups: [] }],
      ["bob", { login: "bob", isAdmin: false, ownAccess: true, groups: [] }],
      ["cy", { login: "cy", isAdmin: false, ownAccess: false, groups: ["workspace:example.com"] }],
      ["dan", { login: "dan", isAdmin: false, ownAccess: false, groups: [] }],
    ]),
    // cy and dan have pre-existing document shares so domain-rule & Anyone can sign in transitions directly gate their view access!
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
              anyoneSignIn: s.anyoneSignIn,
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
              anyoneSignIn: s.anyoneSignIn,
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
        if (s.publicSharing) s.shares.set("*", "viewer");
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
      case "anyone-sign-in-off":
        s.anyoneSignIn = false;
        break;
      case "anyone-sign-in-on":
        s.anyoneSignIn = true;
        break;
      case "add-domain-rule":
        if (!s.rules.includes("workspace:example.com")) {
          s.rules.push("workspace:example.com");
        }
        break;
      case "remove-domain-rule":
        s.rules = s.rules.filter((g) => g !== "workspace:example.com");
        break;
      case "clear-bob-role":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: false });
        break;
      case "restore-bob":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: true });
        break;
    }
    const world: SpecAccessWorld = {
      anyoneSignIn: s.anyoneSignIn,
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

let drives = 0;

defineOracle<AccessHistory, AccessHistory, AccessMatrix[]>({
  id: "data.directory.document-view-rules",
  owns: ["server/directory/directory.ts", "server/directory/users.ts", "server/directory/access.ts", "server/documents/view.ts"],
  law: {
    id: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
    statement:
      "Document viewing enforces ownership, explicit shares and unshares, public-link sharing and anyone_sign_in, Workspace domain rules, and a user's own role cleared identically to the independent access model.",
    authority: "server/directory/; server/documents/view.ts",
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
        name: "public-doc-toggle-and-anyone-sign-in-off",
        enters: ["public-sharing-on", "share-public", "public-sharing-off", "anyone-sign-in-off"],
        build: () => ({
          steps: ["public-sharing-on", "share-public", "public-sharing-off", "public-sharing-on", "anyone-sign-in-off"],
        }),
      },
      {
        name: "domain-rule-add-and-remove",
        enters: ["add-domain-rule", "remove-domain-rule", "anyone-sign-in-on"],
        build: () => ({ steps: ["add-domain-rule", "remove-domain-rule", "anyone-sign-in-on", "anyone-sign-in-off"] }),
      },
      {
        name: "public-sharing-with-anyone-sign-in-on",
        enters: ["public-sharing-on", "anyone-sign-in-on", "share-public"],
        build: () => ({ steps: ["public-sharing-on", "anyone-sign-in-on", "share-public"] }),
      },
    ],
  },
  states: [
    "share-bob-viewer",
    "unshare-bob",
    "clear-bob-role",
    "public-sharing-on",
    "share-public",
    "public-sharing-off",
    "anyone-sign-in-off",
    "add-domain-rule",
    "remove-domain-rule",
    "anyone-sign-in-on",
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
        const ada = await h.seedUser("ada", { role: "admin" });
        const bob = await h.seedUser("bob", { role: "user" });
        const cy = await h.seedUser("cy", { role: "user", groups: ["workspace:example.com"] });
        const dan = await h.seedUser("dan", { role: "user", groups: [] });
        // Trap: the server keeps who may view an address in memory for the whole process (server/documents/view.ts), and
        // each drive is a server of its own at the same host: a drive that bun's timeout left running beside the next one
        // answered from the other's memory ("bob true" on a history that never shared, under a load of 80, 2026-12-10).
        // Each drive's document has an address of its own.
        const slug = `notes${++drives}`;
        await h.seedDoc("ada", "docacc01", slug);

        const whoAda = { login: "ada", admin: true };
        // Grant cy and dan document shares first, then clear their individual server access so domain rules & Anyone can sign in decide!
        let clockMs = PLAN_NOW_MS;
        await h.dir.share(whoAda, "docacc01", "cy", "viewer");
        await h.dir.share(whoAda, "docacc01", "dan", "viewer");
        await h.dir.users.add(root, "cy", { access: false });
        await h.dir.users.add(root, "dan", { access: false });
        let ruleId: number | null = null;
        const viewAs = async (who: { provider: string; sub: string; login: string } | null): Promise<boolean> => {
          const headers: Record<string, string> = {
            accept: "text/html",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
          };
          const req = new Request(`https://${APP_HOST}/ada/${slug}`, { method: "GET", headers });
          if (who) {
            // Each view probes current access rules with a fresh sign-in after the preceding step.
            const signInMs = ++clockMs;
            withCaller(req, {
              kind: "person",
              p: who.provider,
              sub: who.sub,
              email: `${who.login}@example.com`,
              name: who.login,
              i: signInMs,
              e: Math.floor(signInMs / 1000) + 3600,
            });
          }
          const res = await h.callApp(req);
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
            case "anyone-sign-in-off":
              await h.dir.config.set(root, "anyone_sign_in", false);
              break;
            case "anyone-sign-in-on":
              await h.dir.config.set(root, "anyone_sign_in", true);
              break;
            case "add-domain-rule": {
              const r = await h.dir.rules.add(root, { kind: "workspace", value: "example.com" });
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
              await h.dir.users.add(root, "bob", { access: false });
              break;
            case "restore-bob":
              await h.dir.users.add(root, "bob", { role: "user" });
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
        if (
          plan.steps.length === 3 &&
          plan.steps[0] === "public-sharing-on" &&
          plan.steps[1] === "anyone-sign-in-on" &&
          plan.steps[2] === "share-public"
        ) {
          const viewErr = await checkViewDocumentBoundaries();
          if (viewErr) throw new Error(`view.ts boundaries: ${viewErr}`);
        }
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
    differs("DATA.DIRECTORY.DOCUMENT_VIEW_RULES", "matrices", trace.find((o) => o.checkpoint === "matrices")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-unshared-bob-still-viewing",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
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
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "public-doc-toggle-and-anyone-sign-in-off",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[2] = { ...arr[2]!, anon: true };
          return { ...o, value: arr };
        }),
    },
  ],
});
