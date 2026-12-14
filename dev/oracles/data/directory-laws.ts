// Dual-target Erga Oracles for System 7 (Storage & Data): SQLite directory & access rules.
// Survivors: faults that change no answer today. Their guards stay: access and sharing code keeps a guard that only a
// later mistake elsewhere would need.
// - model.ts roleMay, `role != null &&` taken out: RANK[null] is undefined, and the comparison false, so the answer is
//   the same.
// - access.ts set, `before[0].kind == kind &&` taken out of "the same group as before": a Workspace's domain has a dot
//   and a GitHub organization's login has none (ruleValue), so the same value is the same kind.
// - sharee.ts sharee, `add = false` made true, and `add && who` made `add`: the one caller that gives no `who`
//   (whyNoShare) gives no `add`, and the one that gives `add` (share) has a `who`. Each guard covers the other's fault.
// - sharee.ts sharee, `user ? null :` taken out before the search for a sign-in that adds people by email: with an
//   account, `by` is read nowhere.
// - sharee.ts accountOf, `?? null` taken out of `logins[0] ?? null`: every reader asks `login ?? t` or `login ?`, where
//   undefined is as null. It stays: the answer's type says null for no account.
import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { groupOf, ruleValue, SIGN_IN_KEY } from "../../../server/directory/access.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { roleMay } from "../../../server/directory/model.ts";
import { NO_ORGANIZATION } from "../../../server/directory/model.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import type { Param, Sql, Statement } from "../../../server/directory/index.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkDirectoryAndAccessBoundaries } from "./directory-access-checks.ts";
import "./directory-view-rules.ts";
import "./directory-names.ts";

import {
  DIR_CONSTRUCTED,
  DirHistorySchema,
  DirHistory,
  whyOf,
  normalizeRuleVal,
  modelDirectory,
  dirReaches,
  STRANGER,
  VIA,
} from "./directory-history.ts";

// ============================================================================
// Oracle 3: Directory Slug Uniqueness, History, Sharing & Access Rules
// ============================================================================

defineOracle<DirHistory, DirHistory, { steps: unknown[] }>({
  id: "data.directory-access",
  owns: ["server/directory/directory.ts", "server/directory/access.ts", "server/directory/people.ts", "server/directory/sharee.ts"],
  law: {
    id: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
    statement:
      "Directory slug allocation/history, sharing permissions (by username, or by an email: its account's, or waiting under the address for the first sign-in that verifies it, only where it may join), admission by the one sign-in rule that is set (anyone; the one group's members only; the listed people only), the one group replaced by the next, first sign-ins by that rule (an invited admin always), a share with everyone on the server that counts only for someone signed in and only while not everyone may sign in (refused while anyone may; kept, and counting again after; whatever link sharing says), uncapped user document roles, and onlyDoc isolation match the persistence specification.",
    authority: "server/directory/access.ts & server/directory/directory.ts",
  },
  arbitrary: Arbitrary.schema(DirHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: DIR_CONSTRUCTED,
  },
  states: [
    "slug-collision",
    "slug-history-redirect",
    "reserved-rejected",
    "everyone-gated-by-sign-in",
    "everyone-counts-again",
    "everyone-refused-while-anyone-signs-in",
    "group-rule-admission",
    "user-keeps-doc-role",
    "only-doc-isolated",
    "group-replaced",
    "no-group-admits-nobody",
    "listed-out-under-group",
    "member-out-under-people",
    "unlisted-kept-out",
    "group-offers-no-list",
    "invited-user-outside-group-stays-out",
    "refused-invite-still-waits",
    "account-invite-waits-under-group",
    "invite-lists-the-account",
    "invited-admin-joins",
    "invited-admin-address-waits",
    "email-to-account",
    "email-waits",
    "email-claimed",
    "unverified-claims-nothing",
    "email-ambiguous",
    "email-invited",
    "admin-lets-in",
  ],
  reached: (plan) => dirReaches(plan),
  model: (plan) => modelDirectory(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["admin"], providers: ["github", "google"] });
        const admin = { login: "admin", admin: true };
        const pages: string[] = [];
        dir.users.pagesChanged = async (keys) => void pages.push(...keys);
        await Effect.runPromise(dir.users.add(admin, "alice", { role: "admin" }));
        await Effect.runPromise(dir.users.add(admin, "bob", { role: "user", access: true }));
        await Effect.runPromise(
          dir.identities.createAccount("carol", {
            provider: "google",
            subject: "sub-carol",
            handle: "carol@example.com",
            name: "Carol",
            emails: [{ email: "carol@example.com", verified: true }],
            groups: [groupOf("workspace", "example.com"), groupOf("github_org", "acme")],
          })
        );
        // Two accounts, each a user, whose sign-ins verified the same address.
        for (const [login, provider] of [
          ["pat1", "google"],
          ["pat2", "github"],
        ])
          await Effect.runPromise(
            dir.identities.createAccount(
              login,
              { provider, subject: `sub-${login}`, handle: login, name: null, emails: [{ email: "pat@example.com", verified: true }] },
              { role: "user" }
            )
          );

        /** Whether Carol and Bob may sign in now, as the directory answers afresh. */
        const mayNow = async () => ({
          carolMay: await dir.maySignIn((await dir.users.get("carol"))!, { fresh: true }),
          bobMay: await dir.maySignIn((await dir.users.get("bob"))!, { fresh: true }),
        });

        let ts = 1_000;
        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "add") {
            const r = await dir.add({ id: op.id, owner: op.owner, title: op.title, created: ++ts });
            observe(`step:${i}`, { added: r.added, slug: r.doc.slug, title: r.doc.title });
          } else if (op.t === "rename") {
            const patch: { title?: string | null; slug?: string | null } = {};
            if (op.title !== null) patch.title = op.title;
            if (op.slug === "reset") patch.slug = null;
            else if (op.slug !== "keep") patch.slug = op.slug;
            try {
              const r = await dir.rename(op.id, patch, null);
              observe(`step:${i}`, { ok: true, slug: r.doc.slug, title: r.doc.title });
            } catch {
              observe(`step:${i}`, { ok: false });
            }
          } else if (op.t === "remove") {
            await dir.remove(op.id);
            observe(`step:${i}`, { present: (await dir.get(op.id)) !== null });
          } else if (op.t === "locate") {
            const found = await dir.locate(op.owner, op.seg);
            observe(`step:${i}`, { found: found ? { id: found.doc.id, via: found.via } : null });
          } else if (op.t === "signIn") {
            const rule = await Effect.runPromise(dir.setSignIn(admin, op.rule));
            if (rule !== (await dir.signIn({ fresh: true }))) throw new Error("setSignIn answered another rule than signIn reads");
            observe(`step:${i}`, { signIn: rule, sharing: await dir.sharing(), ...(await mayNow()) });
          } else if (op.t === "setPublicSharing") {
            await Effect.runPromise(dir.setPublicSharing(admin, op.on));
            observe(`step:${i}`, { ok: true, sharing: await dir.sharing() });
          } else if (op.t === "group") {
            const val = normalizeRuleVal(op.kind, op.value);
            const set = await Effect.runPromise(
              dir.rules.set(admin, { kind: op.kind, value: op.kind === "workspace" ? `@${val.toUpperCase()}` : val })
            );
            if (!set || set.kind !== op.kind || set.value !== val) throw new Error("rules.set returned wrong rule");
            observe(`step:${i}`, {
              groups: (await Effect.runPromise(dir.rules.list(admin))).map((r) => `${r.kind}:${r.value}`),
              ...(await mayNow()),
            });
          } else if (op.t === "noGroup") {
            await Effect.runPromise(dir.rules.clear(admin));
            observe(`step:${i}`, {
              groups: (await Effect.runPromise(dir.rules.list(admin))).map((r) => `${r.kind}:${r.value}`),
              ...(await mayNow()),
            });
          } else if (op.t === "list") {
            const user = op.on
              ? await Effect.runPromise(dir.users.add(admin, op.who, { role: "user" }))
              : await Effect.runPromise(dir.users.unlist(admin, op.who));
            observe(`step:${i}`, { listed: !!user.access, ...(await mayNow()) });
          } else if (op.t === "share") {
            let why: string | null = null;
            try {
              await Effect.runPromise(dir.share({ login: op.caller, admin: true }, op.id, op.target, op.role, { add: op.add === true }));
            } catch (e) {
              why = whyOf(e instanceof Error ? e.message : String(e)) + (e instanceof NotAllowed && e.offer ? "-offer" : "");
            }
            const logins = (await dir.permissions(op.id)).map((p) => p.login).sort();
            // What the share with everyone gives someone signed in who has nothing of their own here.
            const shared = await dir.get(op.id);
            const everyone = shared ? await dir.access({ login: STRANGER }, shared) : null;
            observe(`step:${i}`, { ok: why === null, why, everyone, with: logins });
          } else if (op.t === "invite") {
            // (Every other one by the admin's agent: the account an invite lists keeps who added it, and how.)
            await Effect.runPromise(
              dir.people.add(i % 2 ? { ...admin, via: VIA } : admin, { provider: "google", handle: op.who, subject: null }, op.role)
            );
            observe(`step:${i}`, { ok: true });
          } else if (op.t === "join") {
            // As a sign-in makes an account (server/identity/accounts.ts): where she may join, then the shares she waited for.
            const v = {
              provider: "google",
              subject: "sub-dee",
              handle: "dee@example.com",
              name: "Dee",
              emails: op.verified
                ? [{ email: "dee@example.com", verified: true }]
                : [
                    { email: "dee@example.com", verified: false },
                    { email: "dee@users.noreply.github.com", verified: true },
                  ],
              groups: [groupOf("workspace", "example.com")],
            };
            // Her account the first time, with the role an admin added her with (accounts.ts's makeAccount); then a
            // sign-in again, as accounts.ts's resolve does. Each claims what waited.
            const was = await dir.users.get("dee");
            let joined = !!was,
              told = false;
            if (joined) {
              await dir.identities.refreshEmails("dee", v);
              pages.length = 0;
              await dir.invited("dee", v);
              told = pages.includes("user:dee");
            } else {
              const { may, person } = await dir.joining(v);
              if (may !== (await dir.mayJoin(v))) throw new Error("mayJoin differs from joining().may");
              if (may) {
                await Effect.runPromise(dir.identities.createAccount("dee", v, person ? { role: person.role, waited: person.id } : {}));
                joined = true;
              }
            }
            if (joined) await dir.claimShares("dee", v);
            const dee = await dir.users.get("dee");
            const waits = await dir.people.waits("dee@example.com", false);
            // An invite that lists the account: its admin pages hear of it, and it keeps who added it, and how.
            const by = was && !was.access && dee?.access ? { by: dee.addedBy, via: dee.addedVia ?? null } : null;
            observe(`step:${i}`, { joined, admin: dee?.role === "admin", listed: !!dee?.access, waits, told, by });
          } else if (op.t === "check") {
            const doc = await dir.get(op.id);
            const who = op.who ? { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) } : null;
            const role = doc ? await dir.access(who, doc) : null;
            observe(`step:${i}`, { role, ...(await mayNow()) });
          }
        }

        // Where no sign-in adds a person by email (GitHub's alone), an admin can't let an address in: the refusal says
        // what to do instead, with no offer, and add_user changes nothing.
        const byLogin = new Directory(memory(), { admins: ["admin"], providers: ["github"] });
        await Effect.runPromise(byLogin.rules.set(admin, { kind: "github_org", value: "acme" }));
        await byLogin.add({ id: "docgh001", owner: "admin", title: "Mine", created: 1 });
        for (const add of [false, true]) {
          let refused: unknown = null;
          await Effect.runPromise(byLogin.share(admin, "docgh001", "eve@example.net", "viewer", { add })).catch((e) => (refused = e));
          if (!(refused instanceof NotAllowed) || refused.offer || !refused.message.includes("adds people by login, not email"))
            throw new Error(`a GitHub-only server's admin must be told to add a login, got: ${String(refused)}`);
        }
        if ((await byLogin.people.waits("eve@example.net", false)) || (await byLogin.permissions("docgh001")).length != 1)
          throw new Error("a refused add_user must change nothing");

        // Exercise pure access.ts validation helpers + suggestions + SSO guard so every boundary rule is verified.
        if (SIGN_IN_KEY !== "signin:rule") throw new Error("SIGN_IN_KEY mismatch");
        if (
          Effect.runSync(ruleValue("workspace", " @Example.COM ")) !== "example.com" ||
          Effect.runSync(ruleValue("github_org", " Acme ")) !== "acme"
        ) {
          throw new Error("ruleValue normalization failed");
        }
        const assertThrows = (fn: () => unknown, match: string) => {
          let msg = "";
          try {
            fn();
          } catch (e) {
            msg = e instanceof Error ? e.message : String(e);
          }
          if (!msg.includes(match)) throw new Error(`expected error matching ${JSON.stringify(match)}, got ${JSON.stringify(msg)}`);
        };
        assertThrows(() => Effect.runSync(ruleValue("workspace", "")), "Google Workspace organization's domain");
        assertThrows(() => Effect.runSync(ruleValue("github_org", "")), "GitHub organization's login");
        assertThrows(() => Effect.runSync(ruleValue("workspace", "notadomain")), "isn't a domain");
        assertThrows(() => Effect.runSync(ruleValue("github_org", "-bad")), "isn't a GitHub");
        let badKindMsg = "";
        try {
          await Effect.runPromise(dir.rules.set(admin, { kind: "bad", value: "example.com" }));
        } catch (e) {
          badKindMsg = e instanceof Error ? e.message : String(e);
        }
        if (!badKindMsg.includes("isn't a kind of group")) throw new Error(`expected invalid kind error, got: ${badKindMsg}`);
        const sug = await Effect.runPromise(dir.rules.suggestions(admin));
        if (sug.workspaces[0] !== "example.com" || sug.orgs[0] !== "acme") {
          throw new Error("suggestions() mismatch");
        }

        // Verify the SSO guard and Directory helpers (the one group set, replaced and taken away: directory-access-checks.ts)
        if (plan.ops.length >= 14) {
          const ssoDir = new Directory(memory(), { admins: ["admin"], providers: ["sso"] });
          if ((await ssoDir.signIn()) !== "anyone") throw new Error("with SSO, signIn must be anyone");
          for (const rule of ["anyone", "group", "people"] as const) {
            let ssoRefused = "";
            try {
              await Effect.runPromise(ssoDir.setSignIn(admin, rule));
            } catch (e) {
              ssoRefused = e instanceof Error ? e.message : String(e);
            }
            if (!ssoRefused.includes("single sign-on")) throw new Error(`expected SSO refusal, got: ${ssoRefused}`);
          }
          // The refusal is ownsSignIn's (the tools ask it too), nothing was stored, and an OAuth server owns its rule
          let owns = "";
          try {
            Effect.runSync(ssoDir.ownsSignIn());
          } catch (e) {
            owns = e instanceof NotAllowed ? e.message : String(e);
          }
          if (!owns.startsWith("With single sign-on,")) throw new Error(`ownsSignIn must refuse with SSO, got: ${owns}`);
          if ((await ssoDir.config.stored("sign_in")) !== null) throw new Error("a refused setSignIn stored a rule");
          Effect.runSync(dir.ownsSignIn());

          // Verify Directory.add prevents id/slug collision, openAs is case-insensitive, and takeHome guards invalid/non-HOME_OWNER ids
          const colDir = new Directory(memory(), {
            admins: ["admin"],
            providers: ["github", "google"],
            lookup: (_p, h) => Effect.succeed(h === "ghost" ? null : { subject: `gh-${h}`, handle: h }),
          });
          const d1 = await colDir.add({ id: "doc11111", owner: "ada", title: "First", slug: "doc22222", created: 1, expires: null });
          const d2 = await colDir.add({ id: "doc22222", owner: "ada", title: "Second", created: 2, expires: null });
          if (!d1.added || d2.added || d2.doc.id !== "doc11111") {
            throw new Error("Directory.add allowed id/slug collision for same owner");
          }
          const oa1 = await colDir.openAs({ login: "ADA" }, "D", "doc11111");
          const oa2 = await colDir.openAs({ login: "ada" }, "d", "DOC11111");
          if (oa1?.doc.id !== "doc11111" || oa1.role !== "owner" || oa2?.doc.id !== "doc11111" || oa2.role !== "owner") {
            throw new Error("Directory.openAs case-insensitive /d/<id> lookup failed");
          }
          if ((await colDir.find("doc11111"))?.id !== "doc11111") throw new Error("find(id) failed");
          if ((await colDir.find("https://erga.example/d/doc11111"))?.id !== "doc11111") throw new Error("find(url) failed");
          if ((await colDir.find("/ada/doc22222"))?.id !== "doc11111") throw new Error("find(slug) failed");
          if ((await colDir.find("http://[bad")) !== null) throw new Error("find(bad url) must return null");
          await colDir.add({
            id: "home1111",
            owner: HOME_OWNER,
            title: "Erga Home",
            slug: "home1111",
            slugSet: true,
            created: 1,
            expires: null,
          });
          await colDir.add({
            id: "home2222",
            owner: HOME_OWNER,
            title: "Erga Home 2",
            slug: "home2222",
            slugSet: true,
            created: 2,
            expires: null,
          });
          const colSql = memory();
          const hDir = new Directory(colSql, { admins: ["admin"] });
          await hDir.add({ id: "ada11111", owner: "ada", title: "Ada Doc", created: 1, expires: null });
          await colSql.run("INSERT INTO slug_history (owner, slug, doc_id) VALUES (?1, ?2, 'ada11111')", HOME_OWNER, HOME_SLUG);
          if ((await hDir.takeHome("missing1")) !== false) throw new Error("takeHome(missing) must return false");
          if ((await hDir.takeHome("ada11111")) !== false) throw new Error("takeHome(non-home) must return false");
          const hHist = await colSql.all<{ n: number }>(
            "SELECT COUNT(*) AS n FROM slug_history WHERE owner = ?1 AND slug = ?2",
            HOME_OWNER,
            HOME_SLUG
          );
          if (hHist[0]!.n !== 1) throw new Error("takeHome corrupted slug_history on invalid id");
          if (!(await colDir.takeHome("home1111")) || (await colDir.takeHome("home2222"))) {
            throw new Error("takeHome race invariant failed");
          }
          if ((await colDir.find("/_home"))?.id !== "home1111") throw new Error("find(/_home) failed after takeHome");
          if ((await colDir.homeRole({ login: "admin", admin: true }, { owner: HOME_OWNER }, null)) !== "editor") {
            throw new Error("homeRole for admin session must be editor");
          }
          if ((await colDir.homeRole({ login: "admin" }, { owner: HOME_OWNER }, null)) !== "viewer") {
            throw new Error("homeRole without admin power must be viewer");
          }
          const ed = await colDir.edited("doc11111", { modified: 10, pageTitle: "Updated Heading" });
          if (!ed || ed.doc.title !== "Updated Heading" || ed.doc.modified !== 10) throw new Error("edited() failed");
          await colDir.setPages("doc11111", 3);
          await colDir.setExpires("doc11111", 999);
          await colDir.keep("doc11111");
          const kept = (await colDir.get("doc11111"))!;
          if (kept.pages !== 3 || kept.expires !== null || kept.scratch) throw new Error("setPages/keep failed");
          if ((await colDir.route("doc11111"))?.owner !== "ada") throw new Error("route() failed");
          await colDir.keepHealth({ ok: true, version: "1.0", checks: { db: true } }, 100);
          if (!roleMay("editor", "edit") || roleMay("viewer", "comment") || !roleMay("commenter", "comment")) {
            throw new Error("roleMay matrix failed");
          }
          const bootAdd = await Effect.runPromise(colDir.people.addUser(admin, { provider: "github", handle: "admin" }, "admin"));
          if (!bootAdd.note?.includes("already an admin")) throw new Error("addUser bootstrap note missing");
          // Existing linked user promoted via addUser -> roleOfUser -> users.setRole
          await Effect.runPromise(
            colDir.identities.createAccount("existinguser", {
              provider: "github",
              subject: "gh-existinguser",
              handle: "existinguser",
              name: "Existing",
              emails: [],
            })
          );
          const promotedUser = await Effect.runPromise(
            colDir.people.addUser(admin, { provider: "github", handle: "existinguser" }, "admin")
          );
          if (promotedUser.user?.role !== "admin") throw new Error("addUser did not promote existing linked user");
          // whyNoShare: the listed people by default, allows users who maySignIn, refuses a user who is not listed, open when anyone signs in
          await Effect.runPromise(
            colDir.identities.createAccount("implicituser", {
              provider: "google",
              subject: "g-implicituser",
              handle: "imp@example.com",
              name: "Implicit",
              emails: [],
            })
          );
          if ((await colDir.whyNoShare("nobody")) === null) throw new Error("whyNoShare must refuse stranger when closed");
          if ((await colDir.whyNoShare("implicituser")) === null) throw new Error("whyNoShare must refuse implicit user with no rule");
          if ((await colDir.whyNoShare("existinguser")) !== null) throw new Error("whyNoShare must allow admin/allowed user");
          await Effect.runPromise(colDir.setSignIn(admin, "anyone"));
          if ((await colDir.whyNoShare("nobody")) !== null) throw new Error("whyNoShare must allow anyone when anyone signs in");
          await Effect.runPromise(colDir.setSignIn(admin, "people"));
          // defaultRules: true iff no group is set and the listed people sign in
          const defDir = new Directory(memory(), { admins: ["admin"] });
          if ((await defDir.signIn()) !== "people" || (await defDir.defaultRules()) !== true)
            throw new Error("a fresh dir must have the listed people sign in, and defaultRules true");
          for (const rule of ["anyone", "group"] as const) {
            await Effect.runPromise(defDir.setSignIn(admin, rule));
            if ((await defDir.defaultRules()) !== false) throw new Error(`defaultRules must be false when ${rule} is the rule`);
          }
          await Effect.runPromise(defDir.setSignIn(admin, "people"));
          if ((await defDir.defaultRules()) !== true) throw new Error("defaultRules must be true again with the listed people");
          await Effect.runPromise(defDir.rules.set(admin, { kind: "github_org", value: "acme" }));
          if ((await defDir.defaultRules()) !== false) throw new Error("defaultRules must be false when a group is set");
          const waitGh = await Effect.runPromise(colDir.people.addUser(admin, { provider: "github", handle: "newdev" }, "user"));
          if (!waitGh.person || waitGh.person.subject !== "gh-newdev") throw new Error("addUser github waiting person failed");
          const joined = await colDir.joining({ provider: "github", subject: "gh-newdev", handle: "newdev", name: "New", emails: [] });
          if (!joined.may || joined.person?.id !== waitGh.person.id) throw new Error("joining() did not match waiting person");
          if (plan.ops.length === 14 && plan.ops[0]?.t === "add" && plan.ops[12]?.t === "signIn" && plan.ops[13]?.t === "check") {
            const dirErr = await checkDirectoryAndAccessBoundaries();
            if (dirErr) throw new Error(`directory-access boundaries: ${dirErr}`);
          }
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelDirectory(plan);
        for (let i = 0; i < exp.steps.length; i++) observe(`step:${i}`, exp.steps[i]);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs("DATA.DIRECTORY_ACCESS_CONSISTENCY", `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-slug-history-lookup",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "slugs-collisions-reserved-and-history",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:4" ? { ...o, value: { found: null } } : o));
      },
    },
    {
      name: "rejects-corrupted-user-doc-role",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-group-rules-and-uncapped-roles",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:2" ? { ...o, value: { role: "viewer", carolMay: false, bobMay: true } } : o));
      },
    },
    {
      // Bob is listed, and in no group: while the group's members sign in, he does not.
      name: "rejects-a-listed-user-admitted-under-the-group",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-group-rules-and-uncapped-roles",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "step:8" ? { ...o, value: { signIn: "group", sharing: true, carolMay: true, bobMay: true } } : o
        );
      },
    },
    {
      // Carol's Workspace is the group, and she is not listed: while the listed people sign in, she does not.
      name: "rejects-a-group-member-admitted-under-the-list",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-group-rules-and-uncapped-roles",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "step:7" ? { ...o, value: { groups: ["workspace:example.com"], carolMay: true, bobMay: true } } : o
        );
      },
    },
    {
      // Anyone may sign in: the share with everyone made before gives Bob nothing.
      name: "rejects-a-share-with-everyone-that-counts-while-anyone-signs-in",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-while-anyone-signs-in",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:7" ? { ...o, value: { role: "editor", carolMay: true, bobMay: true } } : o));
      },
    },
    {
      // And there the owner makes none: the refusal, and nobody reads by it.
      name: "rejects-a-share-with-everyone-made-while-anyone-signs-in",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-while-anyone-signs-in",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "step:2" ? { ...o, value: { ok: true, why: null, everyone: null, with: ["*", "alice"] } } : o
        );
      },
    },
    {
      // Under the list again the share made before counts: someone signed in reads by it.
      name: "rejects-a-share-with-everyone-lost-while-anyone-signed-in",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "everyone-share-while-anyone-signs-in",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:10" ? { ...o, value: { role: null, carolMay: false, bobMay: false } } : o));
      },
    },
    {
      name: "rejects-an-invited-user-outside-the-group-who-joins",
      law: "DATA.DIRECTORY_ACCESS_CONSISTENCY",
      history: "first-sign-in-by-the-rule-that-is-set",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:8" ? { ...o, value: { joined: true, admin: false, listed: true } } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Multi-Tenant Directory Isolation, Admin Non-Bypass & Batch Rollback
// ============================================================================

const ROOT = resolve(import.meta.dir, "../../..");
const MIGRATIONS_DIR = resolve(ROOT, "server/migrations");
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(resolve(MIGRATIONS_DIR, f), "utf8"));

const TenantScenarioSchema = Schema.Struct({
  slugA: Schema.Literals(["notes", "roadmap", "q1-plan"]),
  slugA2: Schema.Literals(["notes-v2", "plan-final", "draft"]),
  publicRole: Schema.Literals(["viewer", "commenter", "editor"]),
  failBatchOnRename: Schema.Boolean,
});
type TenantScenario = typeof TenantScenarioSchema.Type;

function tenantStates(plan: TenantScenario): Set<string> {
  return new Set([
    "cross-tenant-denied",
    "admin-non-bypass",
    "slug-history-isolated",
    "everyone-gated-by-sign-in",
    "delete-no-resurrection",
    "batch-fault-atomic",
    plan.failBatchOnRename ? "fault-injected" : "fault-clean",
  ]);
}

defineOracle<TenantScenario, TenantScenario, Record<string, boolean>>({
  id: "data.directory.multi-tenant-isolation",
  owns: ["server/directory/directory.ts", "server/directory/access.ts"],
  law: {
    id: "DATA.DIRECTORY.MULTI_TENANT_ISOLATION",
    statement:
      "Owners are strictly isolated across slugs, slug history, and permissions; server admins gain zero access to private documents by being admins; onlyDoc tokens never cross document boundaries; a share with everyone ('*') counts only while not everyone may sign in (whatever public_sharing says), is refused while anyone may, and is kept through it; deleted documents never resurrect, and the same id added again has none of their history or shares; a slug's history is found, and ended, only under its own owner; failed SQL batches roll back atomically.",
    authority: "server/directory/directory.ts; server/directory/access.ts",
  },
  arbitrary: Arbitrary.schema(TenantScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "tenant-isolation-with-batch-rollback",
        enters: [
          "cross-tenant-denied",
          "admin-non-bypass",
          "slug-history-isolated",
          "everyone-gated-by-sign-in",
          "delete-no-resurrection",
          "batch-fault-atomic",
          "fault-injected",
        ],
        build: () => ({ slugA: "notes", slugA2: "notes-v2", publicRole: "viewer", failBatchOnRename: true }),
      },
      {
        name: "tenant-isolation-clean-rename-and-delete",
        enters: [
          "cross-tenant-denied",
          "admin-non-bypass",
          "slug-history-isolated",
          "everyone-gated-by-sign-in",
          "delete-no-resurrection",
          "batch-fault-atomic",
          "fault-clean",
        ],
        build: () => ({ slugA: "roadmap", slugA2: "plan-final", publicRole: "editor", failBatchOnRename: false }),
      },
    ],
  },
  states: [
    "cross-tenant-denied",
    "admin-non-bypass",
    "slug-history-isolated",
    "everyone-gated-by-sign-in",
    "delete-no-resurrection",
    "batch-fault-atomic",
    "fault-injected",
    "fault-clean",
  ],
  reached: tenantStates,
  determinism: true,
  model: () => ({
    crossTenantDenied: true,
    adminGetsZeroPrivateAccess: true,
    onlyDocIsolated: true,
    slugsIsolatedAcrossTenants: true,
    everyoneGatedBySignIn: true,
    batchFailureRollsBackCleanly: true,
    deleteRemovesAllTraces: true,
    idAddedAgainStartsClean: true,
    historyIsItsOwners: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const db = new Database(":memory:");
        for (const sqlText of MIGRATION_SQL) db.exec(sqlText);
        let failNextBatch = false;
        const sql: Sql = {
          async all<T = Record<string, unknown>>(q: string, ...params: Param[]): Promise<T[]> {
            return db.query(q).all(...(params as [never])) as T[];
          },
          async run(q: string, ...params: Param[]): Promise<void> {
            db.query(q).run(...(params as [never]));
          },
          async batch(statements: Statement[]): Promise<void> {
            const tx = db.transaction((stmts: Statement[]) => {
              for (let i = 0; i < stmts.length; i++) {
                const [q, ...params] = stmts[i]!;
                db.query(q).run(...(params as [never]));
                if (failNextBatch && i === 0) {
                  failNextBatch = false;
                  throw new Error("injected mid-batch failure");
                }
              }
            });
            tx(statements);
          },
        };

        const dir = new Directory(sql, { admins: ["ada"] });
        const now = 1_770_000_000_000;
        await dir.users.signedIn("ada", "Ada", { create: true });
        await dir.users.signedIn("alice", "Alice", { create: true });
        await dir.users.signedIn("bob", "Bob", { create: true });

        const { doc: a1 } = await dir.add({ id: "aaaa2222", owner: "alice", title: "A1", slug: plan.slugA, slugSet: true, created: now });
        const { doc: a2 } = await dir.add({ id: "aaaa3333", owner: "alice", title: "A2", slug: "second", slugSet: true, created: now });
        // Bob creates a document with the EXACT SAME slug under bob's namespace — must not collide with alice!
        const { doc: b1 } = await dir.add({ id: "bbbb2222", owner: "bob", title: "B1", slug: plan.slugA, slugSet: true, created: now });

        // 1. Cross-tenant access denied for bob on alice's doc (by id and by /alice/<slug>)
        const bobOpenId = await dir.openAs({ login: "bob" }, "d", a1.id);
        const bobOpenSlug = await dir.openAs({ login: "bob" }, "alice", a1.slug);
        const crossTenantDenied =
          bobOpenId?.role === null && bobOpenSlug?.role === null && (await dir.access({ login: "bob" }, a1)) === null;

        // 2. Server admin `ada` gets ZERO access to alice's private document
        const adaAccess = await dir.access({ login: "ada", admin: true }, a1);
        const adaOpen = await dir.openAs({ login: "ada", admin: true }, "alice", a1.slug);
        const adminGetsZeroPrivateAccess = adaAccess === null && adaOpen?.role === null;

        // 3. onlyDoc token for alice on a1 NEVER accesses a2
        const onlyA1OnA1 = await dir.access({ login: "alice", onlyDoc: a1.id }, a1);
        const onlyA1OnA2 = await dir.access({ login: "alice", onlyDoc: a1.id }, a2);
        const onlyA1OpenA2 = await dir.openAs({ login: "alice", onlyDoc: a1.id }, "alice", a2.slug);
        const onlyDocIsolated = onlyA1OnA1 === "owner" && onlyA1OnA2 === null && onlyA1OpenA2?.role === null;

        // 4. Batch rollback on rename fault preserves original slug + zero orphaned history
        let batchFailureRollsBackCleanly = true;
        if (plan.failBatchOnRename) {
          failNextBatch = true;
          let threw = false;
          try {
            await dir.rename(a1.id, { slug: plan.slugA2 }, null);
          } catch {
            threw = true;
          }
          const afterFail = await dir.get(a1.id);
          const oldStillMaps = (await dir.locate("alice", plan.slugA))?.doc.id === a1.id;
          const newNotMapped = (await dir.locate("alice", plan.slugA2)) === null;
          batchFailureRollsBackCleanly = threw && afterFail?.slug === plan.slugA && oldStillMaps && newNotMapped;
        }

        // Clean rename of alice's a1 -> slugA2; bob's /bob/<slugA> must stay b1 while /alice/<slugA> redirects via history to a1!
        await dir.rename(a1.id, { slug: plan.slugA2 }, null);
        const aliceHistory = await dir.locate("alice", plan.slugA);
        const bobUnchanged = await dir.locate("bob", plan.slugA);
        const slugsIsolatedAcrossTenants =
          aliceHistory?.doc.id === a1.id && aliceHistory.via === "history" && bobUnchanged?.doc.id === b1.id && bobUnchanged.via === "slug";

        // 5. A share with everyone ('*') is gated by the sign-in rule alone (independent of public_sharing): made and
        //    counting while the listed people or a group's members sign in; refused, and counting nothing, while anyone
        //    may; kept through it, and never read by nobody (signed out).
        const root = { login: "ada", admin: true };
        const everyone = async () => ({
          bob: await dir.access({ login: "bob" }, a1),
          nobody: await dir.access(null, a1),
          kept: (await dir.permissions(a1.id)).find((p) => p.login === "*")?.role ?? null,
        });
        await Effect.runPromise(dir.share({ login: "alice" }, a1.id, "*", plan.publicRole));
        const role = plan.publicRole;
        const counts = JSON.stringify({ bob: role, nobody: null, kept: role });
        const inert = JSON.stringify({ bob: null, nobody: null, kept: role });
        const whileEach: string[] = [];
        for (const sharing of [false, true, false]) {
          await Effect.runPromise(dir.config.set(root, "public_sharing", sharing));
          whileEach.push(JSON.stringify(await everyone()));
        }
        const independentOfLinks = whileEach.every((seen) => seen === counts);
        const byRule: string[] = [];
        for (const rule of ["group", "anyone", "people"] as const) {
          await Effect.runPromise(dir.config.set(root, "sign_in", rule));
          byRule.push(JSON.stringify(await everyone()));
        }
        await Effect.runPromise(dir.config.set(root, "sign_in", "anyone"));
        let refused = "";
        await Effect.runPromise(dir.share({ login: "alice" }, a2.id, "*", role)).catch(
          (e) => (refused = e instanceof Error ? e.message : String(e))
        );
        const noneMade = !(await dir.permissions(a2.id)).some((p) => p.login === "*") && (await dir.access({ login: "bob" }, a2)) === null;
        await Effect.runPromise(dir.config.set(root, "sign_in", "people"));
        const everyoneGatedBySignIn =
          independentOfLinks &&
          byRule[0] === counts &&
          byRule[1] === inert &&
          byRule[2] === counts &&
          refused === NO_ORGANIZATION &&
          noneMade &&
          (await dir.access({ login: "bob" }, a2)) === null;

        // 6. Delete removes document, slug history, and permissions — zero resurrection
        await dir.remove(a1.id);
        const deleteRemovesAllTraces =
          (await dir.get(a1.id)) === null &&
          (await dir.locate("alice", plan.slugA)) === null &&
          (await dir.locate("alice", plan.slugA2)) === null &&
          (await dir.openAs({ login: "alice" }, "d", a1.id)) === null &&
          (await dir.locate("bob", plan.slugA))?.doc.id === b1.id;

        // 7. The same id added again (bob's now) has nothing of the removed document's: no slug of its history, no share.
        const { doc: again } = await dir.add({ id: a1.id, owner: "bob", title: "Again", slug: "again", slugSet: true, created: now });
        const idAddedAgainStartsClean =
          (await dir.locate("alice", plan.slugA)) === null &&
          (await dir.locate("alice", plan.slugA2)) === null &&
          (await dir.access({ login: "alice" }, again)) === null &&
          (await dir.permissions(again.id)).every((p) => p.login === "bob");

        // 8. A slug's history is its owner's alone: no other owner's address finds it, and no other owner's rename or
        //    new document ends it.
        const { doc: b2 } = await dir.add({ id: "bbbb3333", owner: "bob", title: "B2", slug: "old-name", slugSet: true, created: now });
        const { doc: b3 } = await dir.add({ id: "bbbb4444", owner: "bob", title: "B3", slug: "past-name", slugSet: true, created: now });
        await dir.rename(b2.id, { slug: "new-name" }, null);
        await dir.rename(b3.id, { slug: "present-name" }, null);
        const notAlices =
          (await dir.locate("alice", "old-name")) === null && (await dir.openAs({ login: "alice" }, "alice", "old-name")) === null;
        await dir.rename(a2.id, { slug: "old-name" }, null);
        await dir.add({ id: "aaaa4444", owner: "alice", title: "A4", slug: "past-name", slugSet: true, created: now });
        const bobsStill = async (slug: string, id: string) => {
          const at = await dir.locate("bob", slug);
          return at?.doc.id === id && at.via === "history";
        };
        const historyIsItsOwners = notAlices && (await bobsStill("old-name", b2.id)) && (await bobsStill("past-name", b3.id));

        observe("checks", {
          crossTenantDenied,
          adminGetsZeroPrivateAccess,
          onlyDocIsolated,
          slugsIsolatedAcrossTenants,
          everyoneGatedBySignIn,
          batchFailureRollsBackCleanly,
          deleteRemovesAllTraces,
          idAddedAgainStartsClean,
          historyIsItsOwners,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("DATA.DIRECTORY.MULTI_TENANT_ISOLATION", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-admin-bypass-on-private-doc",
      law: "DATA.DIRECTORY.MULTI_TENANT_ISOLATION",
      history: "tenant-isolation-with-batch-rollback",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), adminGetsZeroPrivateAccess: false } } : o
        ),
    },
    {
      name: "catches-everyone-share-bypass-while-anyone-signs-in",
      law: "DATA.DIRECTORY.MULTI_TENANT_ISOLATION",
      history: "tenant-isolation-clean-rename-and-delete",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), everyoneGatedBySignIn: false } } : o
        ),
    },
  ],
});
