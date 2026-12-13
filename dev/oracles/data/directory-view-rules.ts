// The access-rule oracles of dev/oracles/data/directory-laws.ts, which imports this file:
//   1. Document viewing, over generated multi-step histories of shares, share revocations, a share with everyone on the
//      server (and link sharing on and off, which says nothing of it), the one sign-in rule (anyone, the group, the
//      listed people), the group set, replaced and taken away, and a user taken off and put on the people's list.
//      The share with everyone is the independent access model's rule (../auth-model.ts, specCanViewDocument): read by
//      someone signed in whom the rule that is set admits, only while not everyone may sign in; never read signed out.
//      Here: it is refused while anyone may sign in.
//   2. Only the rule that is set admits: every (rule × group × single sign-on) world, for accounts and first sign-ins.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { groupOf } from "../../../server/directory/access.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { APP_HOST, makeHttpsApp, PLAN_NOW_MS, withCaller } from "../https-app.ts";
import {
  type SpecAccessWorld,
  type SpecSignInRule,
  type SpecUserState,
  specCanViewDocument,
  specSignInAdmits,
  specUserAllowed,
} from "../auth-model.ts";
import { checkViewDocumentBoundaries } from "./directory-view-checks.ts";
import { makeToyDir, toyMayJoin, toyMaySignIn } from "./toy.ts";

const AccessStepSchema = Schema.Literals([
  "share-bob-viewer",
  "share-bob-editor",
  "unshare-bob",
  "share-everyone",
  "unshare-everyone",
  "public-sharing-on",
  "public-sharing-off",
  "sign-in-anyone",
  "sign-in-group",
  "sign-in-people",
  // The one group: cy's Workspace, or a GitHub organization nobody here is in (it takes the Workspace's place).
  "set-domain-group",
  "set-other-group",
  "clear-group",
  "unlist-bob",
  "list-bob",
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
  /** eve: in cy's Workspace and not listed, with no share of her own: she views only by the share with everyone. */
  readonly eveEveryone: boolean;
  readonly anon: boolean;
}

function makeInitialSpecWorld(): {
  signIn: SpecSignInRule;
  group: string | null;
  /** The document's share with everyone on the server: made or not, whatever it counts now. */
  everyone: boolean;
  users: Map<string, SpecUserState>;
  shares: Map<string, "viewer" | "commenter" | "editor">;
} {
  return {
    signIn: "people",
    group: null,
    everyone: false,
    users: new Map<string, SpecUserState>([
      ["ada", { login: "ada", isAdmin: true, ownAccess: true, groups: [] }],
      ["bob", { login: "bob", isAdmin: false, ownAccess: true, groups: [] }],
      ["cy", { login: "cy", isAdmin: false, ownAccess: false, groups: ["workspace:example.com"] }],
      ["dan", { login: "dan", isAdmin: false, ownAccess: false, groups: [] }],
      ["eve", { login: "eve", isAdmin: false, ownAccess: false, groups: ["workspace:example.com"] }],
    ]),
    // cy and dan (neither is listed) have document shares from the start, so the sign-in rule alone decides whether they view.
    shares: new Map([
      ["cy", "viewer"],
      ["dan", "viewer"],
    ]),
  };
}

function evalSpecMatrix(history: AccessHistory): AccessMatrix[] {
  const s = makeInitialSpecWorld();
  const world = (): SpecAccessWorld => ({
    signIn: s.signIn,
    group: s.group,
    sso: false,
    users: s.users,
    doc: { id: "docacc01", owner: "ada", shares: s.everyone ? new Map([...s.shares, ["*", "viewer" as const]]) : s.shares },
  });
  const out: AccessMatrix[] = [];
  for (const step of history.steps) {
    switch (step) {
      // A share goes only to someone who may sign in.
      case "share-bob-viewer":
        if (specUserAllowed(world(), "bob")) s.shares.set("bob", "viewer");
        break;
      case "share-bob-editor":
        if (specUserAllowed(world(), "bob")) s.shares.set("bob", "editor");
        break;
      case "unshare-bob":
        s.shares.delete("bob");
        break;
      // "Everyone on this server" is someone only while not everyone may sign in: else the share is refused. Link
      // sharing says nothing of it. Taking it away is never refused.
      case "share-everyone":
        if (s.signIn !== "anyone") s.everyone = true;
        break;
      case "unshare-everyone":
        s.everyone = false;
        break;
      // (Link sharing says nothing of who views at the address.)
      case "public-sharing-on":
      case "public-sharing-off":
        break;
      case "sign-in-anyone":
        s.signIn = "anyone";
        break;
      case "sign-in-group":
        s.signIn = "group";
        break;
      case "sign-in-people":
        s.signIn = "people";
        break;
      case "set-domain-group":
        s.group = "workspace:example.com";
        break;
      case "set-other-group":
        s.group = "github_org:acme";
        break;
      case "clear-group":
        s.group = null;
        break;
      case "unlist-bob":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: false });
        break;
      case "list-bob":
        s.users.set("bob", { ...s.users.get("bob")!, ownAccess: true });
        break;
    }
    // A user whom the rule keeps out has no session: they view as someone who isn't signed in does, and nobody signed
    // out views a person's document here (it has no share link).
    const views = (login: string) => specCanViewDocument(world(), login);
    out.push({
      owner: views("ada"),
      bob: views("bob"),
      cyDomain: views("cy"),
      danAnyone: views("dan"),
      eveEveryone: views("eve"),
      anon: specCanViewDocument(world(), null),
    });
  }
  return out;
}

let drives = 0;

/** A trace whose matrix at `step` says this instead. */
const corruptStep = (step: number, wrong: Partial<AccessMatrix>) => (trace: readonly Observation[]) =>
  trace.map((o) => {
    if (o.checkpoint !== "matrices") return o;
    const arr = [...(o.value as AccessMatrix[])];
    arr[step] = { ...arr[step]!, ...wrong };
    return { ...o, value: arr };
  });

defineOracle<AccessHistory, AccessHistory, AccessMatrix[]>({
  id: "data.directory.document-view-rules",
  owns: ["server/directory/directory.ts", "server/directory/users.ts", "server/directory/access.ts", "server/documents/view.ts"],
  law: {
    id: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
    statement:
      "Document viewing enforces ownership, explicit shares and unshares, a share with everyone on the server (read only signed in, by whom the rule admits, only while not everyone may sign in: refused while anyone may, kept and counting again after, whatever link sharing says, and never signed out), and the one sign-in rule that is set (anyone; the one group's members only, a listed user outside it not; the listed people only, a member of the group who is not listed not), through the group being replaced and taken away and a user taken off and put on the list, identically to the independent access model.",
    authority: "server/directory/; server/documents/view.ts",
  },
  arbitrary: Arbitrary.schema(AccessHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "share-unshare-and-unlist-bob",
        enters: ["share-bob-viewer", "unshare-bob", "unlist-bob"],
        build: () => ({ steps: ["share-bob-viewer", "share-bob-editor", "unshare-bob", "share-bob-viewer", "unlist-bob"] }),
      },
      {
        // Bob (listed, with no share of his own) views by the share with everyone, link sharing off, on and off again;
        // not while anyone may sign in; again under the list. Nobody signed out views at any step.
        name: "everyone-share-through-link-sharing-and-sign-in-anyone",
        enters: ["share-everyone", "public-sharing-on", "public-sharing-off", "sign-in-anyone", "sign-in-people"],
        build: () => ({
          steps: ["share-everyone", "public-sharing-on", "public-sharing-off", "sign-in-anyone", "sign-in-people"],
        }),
      },
      {
        // Under the group eve (its member, not listed, no share of her own) views by the share with everyone and bob
        // (listed, outside it) does not; while anyone may sign in neither does; under the group again she does, until
        // the share is taken away.
        name: "everyone-share-under-the-group",
        enters: ["set-domain-group", "sign-in-group", "share-everyone", "sign-in-anyone", "unshare-everyone"],
        build: () => ({
          steps: ["set-domain-group", "sign-in-group", "share-everyone", "sign-in-anyone", "sign-in-group", "unshare-everyone"],
        }),
      },
      {
        // Only the rule that is set lets a user in: cy's group says nothing while the listed people sign in; under the
        // group, bob (listed, outside it) is out and cy is in; another group puts cy out too; anyone lets dan in.
        name: "only-the-rule-that-is-set-admits",
        enters: ["share-bob-viewer", "set-domain-group", "sign-in-group", "set-other-group", "sign-in-people", "sign-in-anyone"],
        build: () => ({
          steps: ["share-bob-viewer", "set-domain-group", "sign-in-group", "set-other-group", "sign-in-people", "sign-in-anyone"],
        }),
      },
      {
        // With the group taken away while only its members sign in, cy is out again.
        name: "group-taken-away",
        enters: ["set-domain-group", "sign-in-group", "clear-group"],
        build: () => ({ steps: ["set-domain-group", "sign-in-group", "clear-group"] }),
      },
      {
        // While anyone may sign in a share with everyone is refused, link sharing on: under the list after, bob views nothing.
        name: "everyone-share-refused-while-anyone-signs-in",
        enters: ["public-sharing-on", "sign-in-anyone", "share-everyone", "sign-in-people"],
        build: () => ({ steps: ["public-sharing-on", "sign-in-anyone", "share-everyone", "sign-in-people"] }),
      },
    ],
  },
  states: [
    "share-bob-viewer",
    "unshare-bob",
    "unlist-bob",
    "public-sharing-on",
    "share-everyone",
    "unshare-everyone",
    "public-sharing-off",
    "sign-in-anyone",
    "sign-in-group",
    "sign-in-people",
    "set-domain-group",
    "set-other-group",
    "clear-group",
  ],
  measured: ["share-bob-editor", "list-bob"],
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
        const eve = await h.seedUser("eve", { role: "user", groups: ["workspace:example.com"] });
        // Trap: the server keeps who may view an address in memory for the whole process (server/documents/view.ts), and
        // each drive is a server of its own at the same host: a drive that bun's timeout left running beside the next one
        // answered from the other's memory ("bob true" on a history that never shared, under a load of 80, 2026-12-10).
        // Each drive's document has an address of its own.
        const slug = `notes${++drives}`;
        await h.seedDoc("ada", "docacc01", slug);

        const whoAda = { login: "ada", admin: true };
        // cy and dan get their document shares first, and then come off the people's list: from there the sign-in rule decides.
        let clockMs = PLAN_NOW_MS;
        await Effect.runPromise(h.dir.share(whoAda, "docacc01", "cy", "viewer"));
        await Effect.runPromise(h.dir.share(whoAda, "docacc01", "dan", "viewer"));
        await Effect.runPromise(h.dir.users.unlist(root, "cy"));
        await Effect.runPromise(h.dir.users.unlist(root, "dan"));
        // eve has no share: off the list too, she views only by the share with everyone.
        await Effect.runPromise(h.dir.users.unlist(root, "eve"));
        const viewAs = async (who: { provider: string; sub: string; login: string } | null): Promise<boolean> => {
          const headers: Record<string, string> = {
            accept: "text/html",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
          };
          const req = new Request(`https://${APP_HOST}/ada/${slug}`, { method: "GET", headers });
          if (who) {
            // Each view asks the rule that is set now, with a fresh sign-in after the preceding step.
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
              await Effect.runPromise(h.dir.share(whoAda, "docacc01", "bob", "viewer")).catch(() => {});
              break;
            case "share-bob-editor":
              await Effect.runPromise(h.dir.share(whoAda, "docacc01", "bob", "editor")).catch(() => {});
              break;
            case "unshare-bob":
              await Effect.runPromise(h.dir.share(whoAda, "docacc01", "bob", null));
              break;
            case "share-everyone":
              await Effect.runPromise(h.dir.share(whoAda, "docacc01", "*", "viewer")).catch(() => {});
              break;
            case "unshare-everyone":
              await Effect.runPromise(h.dir.share(whoAda, "docacc01", "*", null));
              break;
            case "public-sharing-on":
              await Effect.runPromise(h.dir.config.set(root, "public_sharing", true)).catch(() => {});
              break;
            case "public-sharing-off":
              await Effect.runPromise(h.dir.config.set(root, "public_sharing", false));
              break;
            case "sign-in-anyone":
              await Effect.runPromise(h.dir.setSignIn(root, "anyone"));
              break;
            case "sign-in-group":
              await Effect.runPromise(h.dir.setSignIn(root, "group"));
              break;
            case "sign-in-people":
              await Effect.runPromise(h.dir.setSignIn(root, "people"));
              break;
            case "set-domain-group":
              await Effect.runPromise(h.dir.rules.set(root, { kind: "workspace", value: "example.com" }));
              break;
            case "set-other-group":
              await Effect.runPromise(h.dir.rules.set(root, { kind: "github_org", value: "acme" }));
              break;
            case "clear-group":
              await Effect.runPromise(h.dir.rules.clear(root));
              break;
            case "unlist-bob":
              await Effect.runPromise(h.dir.users.unlist(root, "bob"));
              break;
            case "list-bob":
              await Effect.runPromise(h.dir.users.add(root, "bob", { role: "user" }));
              break;
          }
          matrices.push({
            owner: await viewAs({ ...ada, login: "ada" }),
            bob: await viewAs({ ...bob, login: "bob" }),
            cyDomain: await viewAs({ ...cy, login: "cy" }),
            danAnyone: await viewAs({ ...dan, login: "dan" }),
            eveEveryone: await viewAs({ ...eve, login: "eve" }),
            anon: await viewAs(null),
          });
        }
        observe("matrices", matrices);
        if (
          plan.steps.length === 4 &&
          plan.steps[0] === "public-sharing-on" &&
          plan.steps[1] === "sign-in-anyone" &&
          plan.steps[2] === "share-everyone" &&
          plan.steps[3] === "sign-in-people"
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
      history: "share-unshare-and-unlist-bob",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[2] = { ...arr[2]!, bob: true };
          return { ...o, value: arr };
        }),
    },
    {
      name: "catches-everyone-share-visible-signed-out-with-link-sharing-on",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-through-link-sharing-and-sign-in-anyone",
      corrupt: corruptStep(1, { anon: true }),
    },
    {
      name: "catches-everyone-share-lost-when-link-sharing-goes-off",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-through-link-sharing-and-sign-in-anyone",
      corrupt: corruptStep(2, { bob: false }),
    },
    {
      name: "catches-everyone-share-counting-while-anyone-signs-in",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-through-link-sharing-and-sign-in-anyone",
      corrupt: corruptStep(3, { bob: true }),
    },
    {
      name: "catches-everyone-share-lost-while-anyone-signed-in",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-through-link-sharing-and-sign-in-anyone",
      corrupt: corruptStep(4, { bob: false }),
    },
    {
      name: "catches-everyone-share-made-while-anyone-signs-in",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-refused-while-anyone-signs-in",
      corrupt: corruptStep(3, { bob: true }),
    },
    {
      name: "catches-everyone-share-read-by-a-listed-user-outside-the-group",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-under-the-group",
      corrupt: corruptStep(2, { bob: true }),
    },
    {
      name: "catches-everyone-share-not-read-by-a-member-of-the-group",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "everyone-share-under-the-group",
      corrupt: corruptStep(4, { eveEveryone: false }),
    },
    {
      name: "catches-listed-bob-viewing-while-only-the-group-signs-in",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "only-the-rule-that-is-set-admits",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[2] = { ...arr[2]!, bob: true };
          return { ...o, value: arr };
        }),
    },
    {
      name: "catches-unlisted-group-member-viewing-while-only-the-listed-sign-in",
      law: "DATA.DIRECTORY.DOCUMENT_VIEW_RULES",
      history: "only-the-rule-that-is-set-admits",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "matrices") return o;
          const arr = [...(o.value as AccessMatrix[])];
          arr[1] = { ...arr[1]!, cyDomain: true };
          return { ...o, value: arr };
        }),
    },
  ],
});

// ============================================================================
// Only the rule that is set admits
// ============================================================================

/** A server: the rule that is set, the one group (the Workspace of the members below, another group, or none), and its sign-in. */
interface SignInWorld {
  readonly rule: SpecSignInRule;
  readonly group: "theirs" | "other" | "none";
  readonly sso: boolean;
}

const THEIRS = groupOf("workspace", "example.com");
const OTHER = groupOf("github_org", "acme");
const groupIn = (w: SignInWorld) => (w.group === "theirs" ? THEIRS : w.group === "other" ? OTHER : null);

/** Everyone asked in each world: the accounts, and the people at their first sign-in (`invited`: as what an admin added them). */
const PEOPLE = [
  { name: "adminOutside", account: true, isAdmin: true, listed: false, member: false },
  { name: "adminMember", account: true, isAdmin: true, listed: false, member: true },
  { name: "listedMember", account: true, isAdmin: false, listed: true, member: true },
  { name: "listedOutside", account: true, isAdmin: false, listed: true, member: false },
  { name: "unlistedMember", account: true, isAdmin: false, listed: false, member: true },
  { name: "unlistedOutside", account: true, isAdmin: false, listed: false, member: false },
  { name: "newInvitedAdmin", account: false, isAdmin: true, listed: false, member: false },
  { name: "newInvitedMember", account: false, isAdmin: false, listed: true, member: true },
  { name: "newInvitedOutside", account: false, isAdmin: false, listed: true, member: false },
  { name: "newMember", account: false, isAdmin: false, listed: false, member: true },
  { name: "newOutside", account: false, isAdmin: false, listed: false, member: false },
] as const;
type Admitted = Record<(typeof PEOPLE)[number]["name"], boolean>;
const groupsOf = (p: (typeof PEOPLE)[number]) => (p.member ? [THEIRS] : []);
const table = (may: (p: (typeof PEOPLE)[number]) => boolean) => Object.fromEntries(PEOPLE.map((p) => [p.name, may(p)])) as Admitted;

const SIGN_IN_WORLDS: SignInWorld[] = (["anyone", "group", "people"] as const).flatMap((rule) =>
  (["theirs", "other", "none"] as const).flatMap((group) => [false, true].map((sso) => ({ rule, group, sso })))
);
const worldName = (w: SignInWorld) => `${w.rule}-group-${w.group}-${w.sso ? "sso" : "oauth"}`;

const LAW_ONLY_THE_RULE = "DATA.DIRECTORY.ONLY_THE_RULE_THAT_IS_SET_ADMITS";
const admittedIn = (trace: readonly Observation[]) => trace.find((o) => o.checkpoint === "admitted")?.value as Admitted | undefined;

defineOracle<SignInWorld, SignInWorld, Admitted>({
  id: "data.directory.only-the-rule-that-is-set-admits",
  owns: ["server/directory/directory.ts", "server/directory/access.ts"],
  law: {
    id: LAW_ONLY_THE_RULE,
    statement:
      "No rule but the one that is set lets a user in, as an account (maySignIn) or at a first sign-in (joining): under `group` only the one group's members (a listed user outside it is out, and with no group nobody is in); under `people` only the listed people (a member of the group who is not listed is out); under `anyone` everyone. An admin always may, an invited admin included, and with single sign-on everyone may, whatever rule is stored.",
    authority: "server/directory/directory.ts; server/directory/access.ts; server/directory/settings.ts",
  },
  histories: { enumerated: SIGN_IN_WORLDS.map((w) => ({ name: worldName(w), history: w })) },
  states: [
    "listed-user-out-under-group",
    "group-member-out-under-people",
    "no-group-admits-no-user",
    "another-group-admits-no-member",
    "admin-in-by-no-rule",
    "invited-admin-joins-by-no-rule",
    "invited-user-out-under-group",
    "sso-admits-everyone",
  ],
  reached(w, _trace, may) {
    const r: string[] = [];
    if (w.sso) return PEOPLE.every((p) => may[p.name]) ? ["sso-admits-everyone"] : [];
    if (w.rule === "group" && !may.listedOutside) r.push("listed-user-out-under-group");
    if (w.rule === "group" && !may.newInvitedOutside) r.push("invited-user-out-under-group");
    if (w.rule === "group" && w.group === "none" && !may.unlistedMember && !may.listedMember) r.push("no-group-admits-no-user");
    if (w.rule === "group" && w.group === "other" && !may.unlistedMember && !may.newMember) r.push("another-group-admits-no-member");
    if (w.rule === "people" && w.group === "theirs" && !may.unlistedMember && !may.newMember) r.push("group-member-out-under-people");
    if (w.rule !== "anyone" && w.group !== "theirs" && may.adminOutside) r.push("admin-in-by-no-rule");
    if (w.rule === "group" && may.newInvitedAdmin) r.push("invited-admin-joins-by-no-rule");
    return r;
  },
  determinism: true,
  model: (w) =>
    table((p) =>
      specSignInAdmits({ signIn: w.rule, group: groupIn(w), sso: w.sso }, { isAdmin: p.isAdmin, listed: p.listed, groups: groupsOf(p) })
    ),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(w, observe) {
        const root = { login: "root", admin: true };
        const provider = w.sso ? "sso" : "google";
        const dir = new Directory(memory(), { admins: ["root"], providers: w.sso ? ["sso"] : ["github", "google"] });
        // With single sign-on the rule can't be set on the page (setSignIn refuses): a rule stored before decides nothing.
        if (w.sso) await Effect.runPromise(dir.config.set(root, "sign_in", w.rule));
        else await Effect.runPromise(dir.setSignIn(root, w.rule));
        if (w.group === "theirs") await Effect.runPromise(dir.rules.set(root, { kind: "workspace", value: "example.com" }));
        if (w.group === "other") await Effect.runPromise(dir.rules.set(root, { kind: "github_org", value: "acme" }));
        const admitted: Record<string, boolean> = {};
        for (const p of PEOPLE) {
          const handle = `${p.name.toLowerCase()}@example.com`;
          const v = {
            provider,
            subject: `sub-${p.name}`,
            handle,
            name: p.name,
            emails: [{ email: handle, verified: true }],
            groups: groupsOf(p),
          };
          const role = p.isAdmin ? ("admin" as const) : ("user" as const);
          if (p.account) {
            const login = await Effect.runPromise(
              dir.identities.createAccount(p.name.toLowerCase(), v, p.isAdmin || p.listed ? { role } : {})
            );
            const user = (await dir.users.get(login, { fresh: true }))!;
            if (user.role !== role || user.access !== p.listed) throw new Error(`${p.name} was not made as ${role}, listed ${p.listed}`);
            const may = await dir.maySignIn(user, { fresh: true });
            // The same answer remembered, and as the sign-in's gate asks it (Users.allowed).
            if ((await dir.maySignIn(user)) !== may || (await dir.users.allowed(login)) !== may)
              throw new Error(`${p.name}: maySignIn afresh, remembered and Users.allowed disagree`);
            admitted[p.name] = may;
          } else {
            if (p.isAdmin || p.listed) await Effect.runPromise(dir.people.add(root, { provider, handle, subject: null }, role));
            const { may, person } = await dir.joining(v);
            // The person an admin added is theirs only where it lets them in: refused, the invite waits on, for any account.
            const added = p.isAdmin || p.listed;
            if ((person?.role ?? null) !== (added && may ? role : null)) throw new Error(`${p.name}: joining found the wrong person`);
            const waits = (await Effect.runPromise(dir.people.list(root))).find((w) => w.handle == handle);
            if (added && (waits?.subject ?? null) !== (may ? v.subject : null))
              throw new Error(`${p.name}: the invite is the account's only once it lets them in`);
            if ((await dir.mayJoin(v)) !== may) throw new Error(`${p.name}: mayJoin differs from joining`);
            admitted[p.name] = may;
          }
        }
        observe("admitted", admitted);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(w, observe) {
        const d = makeToyDir();
        [d.signIn, d.group, d.sso] = [w.rule, groupIn(w), w.sso];
        for (const p of PEOPLE) {
          if (p.account) d.users.set(p.name.toLowerCase(), { admin: p.isAdmin, access: p.listed, groups: groupsOf(p) });
          else if (p.isAdmin || p.listed) d.invited.set(p.name, p.isAdmin ? "admin" : "user");
        }
        observe(
          "admitted",
          table((p) => (p.account ? toyMaySignIn(d, p.name) : toyMayJoin(d, p.name, groupsOf(p), true)))
        );
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(w, trace, expected) {
    const may = admittedIn(trace);
    const wrong = differs(LAW_ONLY_THE_RULE, "admitted", may, expected);
    if (wrong || !may) return wrong ?? violation(LAW_ONLY_THE_RULE, "admitted", "nothing observed");
    const values = { actual: may, expected };
    // The law itself, said without the model: an admin always; else nobody whom the rule that is set does not name.
    const out = (name: keyof Admitted, why: string) =>
      may[name] ? violation(LAW_ONLY_THE_RULE, "admitted", `${name} came in ${why}`, values) : undefined;
    for (const name of ["adminOutside", "adminMember", "newInvitedAdmin"] as const)
      if (!may[name]) return violation(LAW_ONLY_THE_RULE, "admitted", `${name} is an admin, and was kept out`, values);
    if (w.sso) return pass;
    if (w.rule === "group") {
      const outside = (["listedOutside", "unlistedOutside", "newInvitedOutside", "newOutside"] as const)
        .map((n) => out(n, "under the group, outside it"))
        .find(Boolean);
      if (outside) return outside;
      if (w.group !== "theirs") {
        const none = (["listedMember", "unlistedMember", "newInvitedMember", "newMember"] as const)
          .map((n) => out(n, "under the group, which is not theirs"))
          .find(Boolean);
        if (none) return none;
      }
    }
    if (w.rule === "people") {
      const unlisted = (["unlistedMember", "unlistedOutside", "newMember", "newOutside"] as const)
        .map((n) => out(n, "under the list, not on it"))
        .find(Boolean);
      if (unlisted) return unlisted;
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-a-listed-user-admitted-under-the-group",
      law: LAW_ONLY_THE_RULE,
      history: "group-group-theirs-oauth",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "admitted" ? { ...o, value: { ...(o.value as Admitted), listedOutside: true } } : o)),
    },
    {
      name: "catches-a-group-member-admitted-under-the-list",
      law: LAW_ONLY_THE_RULE,
      history: "people-group-theirs-oauth",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "admitted" ? { ...o, value: { ...(o.value as Admitted), unlistedMember: true } } : o)),
    },
    {
      name: "catches-an-invited-user-outside-the-group-who-joins",
      law: LAW_ONLY_THE_RULE,
      history: "group-group-other-oauth",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "admitted" ? { ...o, value: { ...(o.value as Admitted), newInvitedOutside: true } } : o)),
    },
    {
      name: "catches-an-admin-kept-out",
      law: LAW_ONLY_THE_RULE,
      history: "group-group-none-oauth",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "admitted" ? { ...o, value: { ...(o.value as Admitted), adminOutside: false } } : o)),
    },
  ],
});
