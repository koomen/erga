// Deep boundary checks for directory-laws.ts:
//   - server/directory/access.ts (ruleValue, AccessRules TTL, the one group set, replaced and taken away, addedVia, pagesChanged, changelog, suggestions)
//   - server/directory/people.ts (addUser)
//   - server/directory/directory.ts (constructor wiring, health, removedDomains, find, load, route, openAs, add, edited, rename, write, free, setPages, role, may, decide, maySignIn TTL, whyNoShare, mayJoin, share, requests, permissionsChanged retry, news/docChanged/adminChanged/publish)

import * as Effect from "effect/Effect";
import { HOME_OWNER, HOME_SLUG, NameError, UNTITLED } from "../../../document/model/names.ts";
import { SLUG_MAX } from "../../../document/model/pages.ts";
import { AccessRules, groupOf, ruleValue, SIGN_IN_KEY } from "../../../server/directory/access.ts";
import { Directory } from "../../../server/directory/directory.ts";
import {
  LINK,
  NO_LINK_SHARING,
  NO_ORGANIZATION,
  type News,
  type Param,
  type Sql,
  type Statement,
} from "../../../server/directory/model.ts";
import { NotAllowed, NotFound } from "../../../server/directory/users.ts";
import { PROVIDERS } from "../../../shared/models.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

const ADMIN = { login: "admin", admin: true } as const;
const REAL_DATE_NOW = Date.now;

function assert(failures: string[], cond: unknown, label: string): void {
  if (!cond) failures.push(label);
}

async function expectError<E extends Error>(
  failures: string[],
  fn: () => unknown | Promise<unknown>,
  ctor: new (...args: never[]) => E,
  label: string,
  checkMsg?: (msg: string) => boolean
): Promise<void> {
  try {
    await fn();
    failures.push(`${label}: did not throw`);
  } catch (e) {
    if (!(e instanceof ctor)) {
      failures.push(`${label}: wrong error ${e instanceof Error ? e.constructor.name : String(e)}`);
      return;
    }
    if (checkMsg && !checkMsg(e.message)) failures.push(`${label}: unexpected message "${e.message}"`);
  }
}

async function checkAccessRulesBoundaries(failures: string[]): Promise<void> {
  await expectError(failures, () => Effect.runSync(ruleValue("workspace", null)), NotAllowed, "ruleValue null");
  await expectError(failures, () => Effect.runSync(ruleValue("github_org", undefined)), NotAllowed, "ruleValue undefined");

  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    const sql = memory();
    const dir = new Directory(sql, { admins: ["admin"] });
    const pages: string[][] = [];
    dir.users.pagesChanged = async (k) => {
      pages.push(k);
    };
    const rules = new AccessRules(sql, dir.users);

    await expectError(
      failures,
      () => Effect.runPromise(rules.set(ADMIN, { kind: null, value: "example.com" })),
      NotAllowed,
      "rules.set null kind",
      (m) => m.includes("isn't a kind of group") && m.includes("workspace, github_org")
    );
    type Logged = { changes: string; via: string | null; grant_id: string | null };
    const logged = async () =>
      (await sql.all<Logged>("SELECT changes, via, grant_id FROM server_config_versions ORDER BY n")).map((l) => ({
        ...(JSON.parse(l.changes) as { key: string; access: { event: string; kind: string; value: string } }[])[0]!,
        via: l.via,
        grant: l.grant_id,
      }));

    // The first group, with via/grant -> addedVia, the page's one key for who can sign in, one changelog entry
    pages.length = 0;
    const rWithVia = await Effect.runPromise(
      rules.set({ login: "admin", admin: true, via: "their agent", grant: "g-r1" }, { kind: "workspace", value: "a.example.com" })
    );
    assert(
      failures,
      rWithVia.addedVia === "their agent" && pages.length === 1 && pages[0]!.join(",") === SIGN_IN_KEY && SIGN_IN_KEY === "signin:rule",
      "rules.set with via & pagesChanged"
    );
    const firstLog = await logged();
    assert(
      failures,
      firstLog.length === 1 &&
        firstLog[0]!.key === "access" &&
        firstLog[0]!.access.event === "added" &&
        firstLog[0]!.via === "their agent" &&
        firstLog[0]!.grant === "g-r1",
      "rules.set changelog"
    );

    // The same group again (as its value is normalized) changes nothing: the rule that is there, no page hears, no entry
    pages.length = 0;
    const same = await Effect.runPromise(rules.set(ADMIN, { kind: "workspace", value: " @A.Example.COM " }));
    assert(
      failures,
      same.id === rWithVia.id && same.addedVia === "their agent" && pages.length === 0 && (await logged()).length === 1,
      "rules.set of the group that is set changes nothing"
    );

    // Another group takes its place: one group stays, the changelog says the old one removed and then the new one
    // added, and the page hears the one key
    pages.length = 0;
    const rNoVia = await Effect.runPromise(rules.set(ADMIN, { kind: "github_org", value: "acme" }));
    assert(failures, !("addedVia" in rNoVia), "rules.set without via omits addedVia");
    const stored = await sql.all<{ kind: string; value: string }>("SELECT kind, value FROM access_rules");
    const replacedLog = (await logged()).slice(1);
    assert(
      failures,
      stored.length === 1 &&
        stored[0]!.kind === "github_org" &&
        stored[0]!.value === "acme" &&
        (await rules.all()).length === 1 &&
        (await rules.all())[0]!.id === rNoVia.id &&
        !(await rules.matches({ groups: [groupOf("workspace", "a.example.com")] })) &&
        (await rules.matches({ groups: [groupOf("github_org", "acme")] })),
      "rules.set replaces the group: one group, and the one before matches nobody"
    );
    assert(
      failures,
      replacedLog.length === 2 &&
        replacedLog.every((l) => l.key === "access" && l.via === null) &&
        replacedLog[0]!.access.event === "removed" &&
        replacedLog[0]!.access.kind === "workspace" &&
        replacedLog[0]!.access.value === "a.example.com" &&
        replacedLog[1]!.access.event === "added" &&
        replacedLog[1]!.access.kind === "github_org" &&
        replacedLog[1]!.access.value === "acme" &&
        pages.length === 1 &&
        pages[0]!.join(",") === SIGN_IN_KEY,
      "rules.set changelog (removed, then added) & pagesChanged"
    );

    // Exact 10s TTL (< vs <=) on AccessRules.all(): another isolate sets another group meanwhile
    await rules.all(); // warm cache at fakeNow
    await sql.run("UPDATE access_rules SET value = 'late-org'");
    fakeNow += 9_999;
    assert(failures, (await rules.all())[0]?.value === "acme", "AccessRules.all cached at dt=9999");
    fakeNow += 1;
    assert(failures, (await rules.all())[0]?.value === "late-org", "AccessRules.all expires at exact dt=10000");

    // set() reads the group afresh, with another one remembered: the group another isolate set meanwhile is the one
    // that is there (the same one changes nothing), and the one it replaces (and logs)
    await rules.all(); // warm cache
    await sql.run("UPDATE access_rules SET value = 'peer-org'");
    const beforePeer = (await logged()).length;
    const peerSame = await Effect.runPromise(rules.set(ADMIN, { kind: "github_org", value: "peer-org" }));
    assert(
      failures,
      peerSame.value === "peer-org" && (await logged()).length === beforePeer,
      "rules.set of the group another isolate set changes nothing"
    );
    await rules.all(); // warm cache
    await sql.run("UPDATE access_rules SET value = 'peer-org-2'");
    await Effect.runPromise(rules.set(ADMIN, { kind: "github_org", value: "late-org" }));
    const freshLog = (await logged()).slice(beforePeer);
    assert(
      failures,
      freshLog.length === 2 && freshLog[0]!.access.event === "removed" && freshLog[0]!.access.value === "peer-org-2",
      "rules.set reads the group afresh before it replaces it"
    );
    // clear() reads afresh too: with no group remembered, the group another isolate set meanwhile is taken away (and logged)
    await Effect.runPromise(rules.clear(ADMIN));
    await rules.all(); // warm cache: no group
    await sql.run("INSERT INTO access_rules (kind, value, created, added_by) VALUES ('github_org', 'peer-org-3', 1, 'admin')");
    const peerClearBefore = (await logged()).length;
    await Effect.runPromise(rules.clear(ADMIN));
    const [{ n: left }] = await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM access_rules");
    const peerClearLog = (await logged()).slice(peerClearBefore);
    assert(
      failures,
      Number(left) === 0 &&
        peerClearLog.length === 1 &&
        peerClearLog[0]!.access.event === "removed" &&
        peerClearLog[0]!.access.value === "peer-org-3",
      "rules.clear reads the group afresh before it takes it away"
    );
    await Effect.runPromise(rules.set(ADMIN, { kind: "github_org", value: "late-org" }));

    // clear() takes the group away: nobody matches, the changelog says it removed, the page hears the one key; with
    // no group, it changes nothing
    pages.length = 0;
    const beforeClear = (await logged()).length;
    await Effect.runPromise(rules.clear(ADMIN));
    const clearLog = (await logged()).slice(beforeClear);
    assert(
      failures,
      (await rules.all()).length === 0 &&
        (await sql.all("SELECT 1 FROM access_rules")).length === 0 &&
        !(await rules.matches({ groups: [groupOf("github_org", "late-org")] })) &&
        clearLog.length === 1 &&
        clearLog[0]!.key === "access" &&
        clearLog[0]!.access.event === "removed" &&
        clearLog[0]!.access.kind === "github_org" &&
        clearLog[0]!.access.value === "late-org" &&
        pages.length === 1 &&
        pages[0]!.join(",") === SIGN_IN_KEY,
      "rules.clear removes the group, logs it & pagesChanged"
    );
    pages.length = 0;
    await Effect.runPromise(rules.clear(ADMIN));
    assert(failures, pages.length === 0 && (await logged()).length === beforeClear + 1, "rules.clear with no group changes nothing");
    await expectError(
      failures,
      () => Effect.runPromise(rules.clear({ login: "nobody", admin: true })),
      NotAllowed,
      "rules.clear by a non-admin"
    );
    await expectError(
      failures,
      () => Effect.runPromise(rules.set({ login: "nobody", admin: true }, { kind: "github_org", value: "acme" })),
      NotAllowed,
      "rules.set by a non-admin"
    );
    assert(failures, (await rules.all({ fresh: true })).length === 0, "a refused rules.set changes nothing");

    // suggestions deduplicates & sorts across multiple identities
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, groups, created) VALUES ('google', 'g1', 'u1', 'u1', '[\"workspace:z.com\",\"workspace:a.com\",\"github_org:b\"]', 1)"
    );
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, groups, created) VALUES ('google', 'g2', 'u2', 'u2', '[\"workspace:a.com\",\"github_org:a\"]', 1)"
    );
    const sug = await Effect.runPromise(rules.suggestions(ADMIN));
    assert(failures, sug.workspaces.join(",") === "a.com,z.com" && sug.orgs.join(",") === "a,b", "rules.suggestions deduplicates & sorts");
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

async function checkDirectoryBoundaries(failures: string[]): Promise<void> {
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    // 1. Constructor wiring: credentialSecret, changed hook, rules.forget on sign_in vs any other key, news/adminChanged/publish
    const sql = memory();
    let sqlReads = 0;
    const trackedSql: Sql = {
      ...sql,
      all: <T>(q: string, ...p: Param[]) => {
        sqlReads++;
        return sql.all<T>(q, ...p);
      },
    };
    const changedKeys: string[] = [];
    const permEvents: { id: string; count: number }[] = [];
    const newsEvents: News[][] = [];
    let failPermOnce = 0;
    let failNews = false;

    const dir = new Directory(trackedSql, {
      admins: ["admin"],
      providers: ["github", "google"],
      credentialSecret: "s".repeat(32),
      keyCheck: () => Effect.void,
      lookup: (_p, h) => Effect.succeed(h === "ghost" ? null : { subject: `gh-${h}`, handle: h.toUpperCase() }),
      changed: async (k) => {
        changedKeys.push(k);
      },
      permissionsChanged: async (id, perms) => {
        permEvents.push({ id, count: perms.length });
        if (failPermOnce > 0) {
          failPermOnce--;
          throw new Error("perm-transient");
        }
      },
      news: async (items) => {
        if (failNews) throw new Error("news-down");
        newsEvents.push(items);
      },
    });

    // credentialSecret wired into both credentials and personKeys
    await Effect.runPromise(dir.credentials.set(ADMIN, "anthropic", "sk-ant-123456"));
    await Effect.runPromise(dir.personKeys.set(ADMIN, "anthropic", "sk-ant-654321"));
    assert(failures, (await dir.credentials.value("anthropic")) === "sk-ant-123456", "Directory wires credentialSecret to credentials");
    assert(
      failures,
      (await dir.personKeys.opened("admin")).anthropic === "sk-ant-654321",
      "Directory wires credentialSecret to personKeys"
    );

    // config.changed: max_file_mb does NOT bump rules.version; sign_in DOES bump rules.version + sends the Access page's key and setting:usernames; agent_models_off sends apikey:*
    const v0 = dir.rules.version;
    newsEvents.length = 0;
    await Effect.runPromise(dir.config.set(ADMIN, "max_file_mb", 50));
    const flatKeys = () => newsEvents.flat().map((n) => n.key);
    assert(
      failures,
      dir.rules.version === v0 &&
        changedKeys.includes("max_file_mb") &&
        flatKeys().includes("setting:max_file_mb") &&
        !flatKeys().includes(SIGN_IN_KEY) &&
        !flatKeys().includes("setting:usernames"),
      "config max_file_mb notifies setting:max_file_mb without forgetting rules"
    );
    newsEvents.length = 0;
    await Effect.runPromise(dir.config.set(ADMIN, "sign_in", "anyone"));
    assert(
      failures,
      dir.rules.version > v0 &&
        changedKeys.includes("sign_in") &&
        flatKeys().includes("setting:sign_in") &&
        flatKeys().includes(SIGN_IN_KEY) &&
        flatKeys().includes("setting:usernames"),
      "config sign_in forgets rules & notifies the Access page's key and setting:usernames"
    );
    await Effect.runPromise(dir.config.set(ADMIN, "sign_in", "people"));
    newsEvents.length = 0;
    await Effect.runPromise(dir.config.set(ADMIN, "agent_models_off", []));
    assert(
      failures,
      flatKeys().includes("setting:agent_models_off") && PROVIDERS.every((p) => flatKeys().includes(`apikey:${p}`)),
      "config agent_models_off notifies every apikey:<provider>"
    );
    newsEvents.length = 0;
    await dir.users.pagesChanged(["apikey:anthropic"]);
    assert(failures, flatKeys().includes("setting:document_llm_models"), "adminChanged apikey:* adds setting:document_llm_models");

    // users.accessChanged(login) evicts only login's known entry (not rules.version); users.accessChanged() bumps rules.version!
    const vBeforeLogin = dir.rules.version;
    dir.users.accessChanged("alice");
    assert(failures, dir.rules.version === vBeforeLogin, "accessChanged(login) does not bump rules.version");
    dir.users.accessChanged();
    assert(failures, dir.rules.version === vBeforeLogin + 1, "accessChanged() bumps rules.version");

    // publish skips empty recipient lists & catches throwing news callback
    newsEvents.length = 0;
    await dir.publish([{ key: "doc:empty", to: [] }]);
    assert(failures, newsEvents.length === 0, "publish skips empty recipients");
    failNews = true;
    await dir.publish([{ key: "doc:fail", to: "admins" }]);
    failNews = false;

    // 2. keepHealth ok=true vs ok=false & removedDomains / forgetRemovedDomain
    await dir.keepHealth({ ok: true, version: "1", checks: { a: 1 } }, 10);
    const [h1] = await sql.all<{ ok: number }>("SELECT ok FROM health WHERE id = 1");
    await dir.keepHealth({ ok: false, version: null, checks: {} }, 20);
    const [h2] = await sql.all<{ ok: number }>("SELECT ok FROM health WHERE id = 1");
    assert(failures, h1?.ok === 1 && h2?.ok === 0, "keepHealth stores ok as 1/0");

    await sql.run("INSERT INTO removed_domains (domain, at) VALUES ('gone.example.com', 1)");
    assert(failures, (await dir.removedDomains()).join(",") === "gone.example.com", "removedDomains returns domains");
    await dir.forgetRemovedDomain("gone.example.com");
    assert(failures, (await dir.removedDomains()).length === 0, "forgetRemovedDomain deletes domain");

    // 3. Seed users & documents for find, load, route, openAs, add, edited, rename, free, setPages, role, may, decide
    await Effect.runPromise(dir.users.add(ADMIN, "alice", { role: "user", access: true }));
    await Effect.runPromise(dir.users.add(ADMIN, "bob", { role: "user", access: true }));
    await Effect.runPromise(dir.users.add(ADMIN, "eve", { role: "user", access: false }));

    // find edge cases: single segment, invalid /d/bad, missing /_home, missing /owner/slug
    assert(failures, (await dir.find("onlyone")) === null, "find single segment -> null");
    assert(failures, (await dir.find("/d/not-valid-id!")) === null, "find /d/bad -> null");
    assert(failures, (await dir.find("/_home")) === null, "find missing /_home -> null");
    assert(failures, (await dir.find("/alice/missing")) === null, "find missing slug -> null");

    // add with all optional fields set (titleSet, slugSet, modified, expires, pages, scratch, everyone) vs omitted
    const rFull = await dir.add({
      id: "full0001",
      owner: "alice",
      title: "Full Doc",
      slug: "full-doc",
      titleSet: true,
      slugSet: true,
      created: 100,
      modified: 200,
      expires: 999,
      pages: 4,
      scratch: true,
      everyone: "viewer",
    });
    const fullPerms = await dir.permissions("full0001");
    assert(
      failures,
      rFull.added &&
        rFull.doc.titleSet === true &&
        rFull.doc.slugSet === true &&
        rFull.doc.modified === 200 &&
        rFull.doc.expires === 999 &&
        rFull.doc.pages === 4 &&
        rFull.doc.scratch === true &&
        fullPerms.some((p) => p.login === "*" && p.role === "viewer"),
      "add persists all optional fields & everyone permission"
    );

    const rMin = await dir.add({ id: "mini0001", owner: "alice", title: "Mini", created: 101 });
    assert(
      failures,
      rMin.added &&
        rMin.doc.titleSet === false &&
        rMin.doc.slugSet === false &&
        rMin.doc.modified === null &&
        rMin.doc.expires === null &&
        rMin.doc.pages === null &&
        rMin.doc.scratch === false &&
        !(await dir.permissions("mini0001")).some((p) => p.login === "*"),
      "add defaults optional fields cleanly"
    );

    // load: missing -> null, doc with permissions, doc with 0 permissions
    assert(failures, (await dir.load("no000001")) === null, "load missing -> null");
    const loaded = await dir.load("full0001");
    assert(failures, loaded?.doc.id === "full0001" && loaded.permissions.length === 2, "load returns doc + permissions");
    await sql.run("DELETE FROM permissions WHERE doc_id = 'mini0001'");
    const loadedEmpty = await dir.load("mini0001");
    assert(failures, loadedEmpty?.doc.id === "mini0001" && loadedEmpty.permissions.length === 0, "load with 0 perms returns []");
    await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('mini0001', 'alice', 'owner', 1)");

    // route: missing -> null, warm hit uses 0 SQL reads, remove clears route cache
    assert(failures, (await dir.route("no000001")) === null, "route missing -> null");
    const rt1 = await dir.route("full0001");
    sqlReads = 0;
    const rt2 = await dir.route("full0001");
    assert(failures, rt1?.owner === "alice" && rt2?.owner === "alice" && sqlReads === 0, "route caches without SQL");

    // openAs with everyone-only, both (everyone higher), own-only: the share with everyone counts whatever link sharing
    // says, for someone signed in only, and not while anyone may sign in (kept, and counting again after).
    const oaAny = await dir.openAs({ login: "bob" }, "alice", "full-doc");
    assert(failures, oaAny?.role === "viewer", "openAs uses the share with everyone, link sharing off");
    assert(
      failures,
      (await dir.access(null, { id: "full0001", owner: "alice" })) === null,
      "access gives nobody signed out the share with everyone"
    );
    const pubOn = await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    assert(failures, pubOn === true, "setPublicSharing returns true");
    await Effect.runPromise(dir.share({ login: "alice" }, "full0001", "*", "editor"));
    await Effect.runPromise(dir.share({ login: "alice" }, "full0001", "bob", "viewer"));
    const oaBoth = await dir.openAs({ login: "bob" }, "alice", "full-doc");
    assert(failures, oaBoth?.role === "editor", "openAs picks higher of own and everyone");
    assert(
      failures,
      (await dir.access(null, { id: "full0001", owner: "alice" })) === null,
      "access: link sharing on opens no share with everyone signed out"
    );
    const pubOff = await Effect.runPromise(dir.setPublicSharing(ADMIN, false));
    assert(failures, pubOff === false, "setPublicSharing returns false");
    const oaStill = await dir.openAs({ login: "bob" }, "alice", "full-doc");
    assert(failures, oaStill?.role === "editor", "openAs keeps the share with everyone when public_sharing goes off");
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    const oaOwn = await dir.openAs({ login: "bob" }, "alice", "full-doc");
    assert(failures, oaOwn?.role === "viewer", "openAs falls back to own while anyone may sign in");
    assert(
      failures,
      (await dir.permissions("full0001")).some((p) => p.login === "*" && p.role === "editor"),
      "the share with everyone is kept while anyone may sign in"
    );
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    const oaAgain = await dir.openAs({ login: "bob" }, "alice", "full-doc");
    assert(failures, oaAgain?.role === "editor", "openAs counts the share with everyone again under the list");

    // 4. edited(): missing -> null, modified=null skips update, scratch keeps expires, titleSet skips rename, slugSet keeps slug, empty slugify -> "untitled"
    assert(failures, (await dir.edited("no000001", { modified: 1, pageTitle: "X" })) === null, "edited missing -> null");
    // full0001 has scratch=true, expires=999, titleSet=true -> modified keeps expires=999, skips rename
    const edScratch = await dir.edited("full0001", { modified: 300, pageTitle: "Ignored" });
    assert(
      failures,
      edScratch?.renamed === false && edScratch.doc.modified === 300 && edScratch.doc.expires === 999 && edScratch.doc.title === "Full Doc",
      "edited preserves scratch expires & respects titleSet"
    );
    // Non-scratch doc with titleSet=false, slugSet=true -> renames title ONLY (keeps slugSet & slug!)
    await dir.add({ id: "ed000001", owner: "alice", title: "Old", slug: "pinned", slugSet: true, created: 1, expires: 500 });
    const edPinned = await dir.edited("ed000001", { modified: null, pageTitle: "New Heading" });
    assert(
      failures,
      edPinned?.renamed === true &&
        edPinned.doc.title === "New Heading" &&
        edPinned.doc.titleSet === false &&
        edPinned.doc.slug === "pinned" &&
        edPinned.doc.slugSet === true &&
        edPinned.doc.modified === null &&
        edPinned.doc.expires === 500,
      "edited with modified=null & slugSet=true keeps slug & modified/expires"
    );
    // Same title & same modified -> renamed=false & NO docChanged news; modified changed -> fires docChanged news & clears non-scratch expires!
    newsEvents.length = 0;
    const edSame = await dir.edited("ed000001", { modified: 400, pageTitle: "New Heading" });
    const newsOnModChange = newsEvents.length;
    newsEvents.length = 0;
    const edRepeat = await dir.edited("ed000001", { modified: 400, pageTitle: "New Heading" });
    const newsOnModSame = newsEvents.length;
    newsEvents.length = 0;
    const edNullMod = await dir.edited("ed000001", { modified: null, pageTitle: "New Heading" });
    assert(
      failures,
      edSame?.renamed === false &&
        edSame.doc.modified === 400 &&
        edSame.doc.expires === null &&
        newsOnModChange > 0 &&
        edRepeat?.renamed === false &&
        newsOnModSame === 0 &&
        edNullMod?.renamed === false &&
        newsEvents.length === 0,
      "edited same title fires docChanged iff modified changed & clears non-scratch expires"
    );
    // Unpinned slug with symbol-only pageTitle -> slug falls back to "untitled"
    await dir.add({ id: "ed000002", owner: "alice", title: "Alpha", created: 1 });
    const edSym = await dir.edited("ed000002", { modified: null, pageTitle: "!!!" });
    assert(failures, edSym?.renamed === true && edSym.doc.slug === "untitled", "edited symbol-only title falls back to untitled slug");

    // 5. rename(): missing, HOME_OWNER slug refused vs title allowed, clear title to pageTitle/UNTITLED, whitespace slug reset, invalid/reserved/taken slug, no-op skips batch/news, long stem truncation, UNIQUE retry vs explicit NameError
    await expectError(failures, () => dir.rename("no000001", { title: "X" }, null), NameError, "rename missing -> NameError");
    await dir.add({ id: "hm000001", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, slugSet: true, created: 1 });
    await expectError(failures, () => dir.rename("hm000001", { slug: "other" }, null), NameError, "rename HOME_OWNER slug refused");
    const hmTitle = await dir.rename("hm000001", { title: "Welcome" }, null);
    assert(failures, hmTitle.renamed && hmTitle.doc.title === "Welcome", "rename HOME_OWNER title allowed");

    // Clear title -> titleSet=false, uses pageTitle; clear with null pageTitle -> UNTITLED
    const clr1 = await dir.rename("full0001", { title: "" }, "From Page");
    assert(failures, clr1.doc.title === "From Page" && clr1.doc.titleSet === false, "rename empty title falls back to pageTitle");
    const clr2 = await dir.rename("full0001", { title: null }, null);
    assert(failures, clr2.doc.title === UNTITLED && clr2.doc.titleSet === false, "rename null title with null pageTitle -> UNTITLED");
    // Whitespace slug resets slugSet=false
    const wsSlug = await dir.rename("full0001", { title: "Fresh Title", slug: "   " }, null);
    assert(failures, wsSlug.doc.slugSet === false && wsSlug.doc.slug === "fresh-title", "rename whitespace slug resets to following title");
    // Rename title only (same slug) must NOT add a slug_history entry; rename slug only returns renamed=true!
    const renTitleOnly = await dir.rename("mini0001", { title: "Mini Renamed", slug: "mini" }, null);
    const histMini = await sql.all("SELECT * FROM slug_history WHERE doc_id = 'mini0001'");
    const renSlugOnly = await dir.rename("mini0001", { slug: "mini-moved" }, null);
    assert(
      failures,
      renTitleOnly.renamed === true && histMini.length === 0 && renSlugOnly.renamed === true && renSlugOnly.doc.slug === "mini-moved",
      "rename same slug skips slug_history & slug-only change sets renamed=true"
    );

    // adminChanged with auth:github adds setting:usernames; empty server_config_versions omits change:<n>
    const emptyNews: News[][] = [];
    const emptyDir = new Directory(memory(), {
      admins: ["admin"],
      news: async (items) => {
        emptyNews.push(items);
      },
    });
    await emptyDir.users.pagesChanged(["auth:github"]);
    const eKeys = emptyNews.flat().map((n) => n.key);
    assert(
      failures,
      eKeys.includes("auth:github") && eKeys.includes("setting:usernames") && !eKeys.some((k) => k.startsWith("change:")),
      "adminChanged auth:* adds setting:usernames & omits change: when versions empty"
    );
    newsEvents.length = 0;
    const noopRen = await dir.rename("full0001", { title: "Fresh Title", slug: "fresh-title" }, null); // sets titleSet=true, slugSet=true
    assert(failures, noopRen.doc.titleSet === true && noopRen.doc.slugSet === true, "rename explicit sets titleSet & slugSet");
    newsEvents.length = 0;
    const trueNoop = await dir.rename("full0001", { title: "Fresh Title" }, null);
    assert(failures, trueNoop.renamed === false && newsEvents.length === 0, "rename true no-op skips write & news");

    await expectError(failures, () => dir.rename("full0001", { slug: "!!!" }, null), NameError, "rename non-slug -> NameError");
    await expectError(failures, () => dir.rename("full0001", { slug: "admin" }, null), NameError, "rename reserved -> NameError");
    await expectError(
      failures,
      () => dir.rename("full0001", { slug: "pinned" }, null),
      NameError,
      "rename taken explicit -> NameError with title",
      (m) => m.includes("New Heading")
    );

    // Long slug stem truncation (> SLUG_MAX - 4) on collision
    const longTitle = "a".repeat(SLUG_MAX + 10);
    const l1 = await dir.add({ id: "long0001", owner: "alice", title: longTitle, created: 1 });
    const l2 = await dir.add({ id: "long0002", owner: "alice", title: longTitle, created: 2 });
    assert(
      failures,
      l1.doc.slug.length <= SLUG_MAX && l2.doc.slug.length <= SLUG_MAX && l2.doc.slug.endsWith("-2"),
      "free truncates stem > SLUG_MAX - 4 on collision"
    );

    // Retry on UNIQUE constraint in add & write (explicit throws NameError; non-explicit retries)
    const fault = new Error("document store unavailable");
    const down = new Directory(
      {
        ...sql,
        batch: async () => {
          throw fault;
        },
      },
      { admins: ["admin"] }
    );
    const failed = await down.add({ id: "down0001", owner: "alice", title: "Not saved", created: 1 }).catch((e) => e === fault);
    assert(failures, failed === true, "add preserves the original database failure");

    let failUniqueAdd = 1;
    let failUniqueWrite = 1;
    const raceSql: Sql = {
      ...sql,
      batch: async (stmts: Statement[]) => {
        if (failUniqueAdd > 0 && stmts.some((s) => s[0].includes("INSERT INTO documents"))) {
          failUniqueAdd--;
          throw "SQLITE_CONSTRAINT: UNIQUE constraint failed";
        }
        if (failUniqueWrite > 0 && stmts.some((s) => s[0].includes("UPDATE documents SET title"))) {
          failUniqueWrite--;
          throw new Error("UNIQUE constraint failed: documents.owner, documents.slug");
        }
        return sql.batch(stmts);
      },
    };
    const raceDir = new Directory(raceSql, { admins: ["admin"] });
    const racedAdd = await raceDir.add({ id: "race0001", owner: "alice", title: "RaceDoc", created: 1 });
    assert(failures, racedAdd.added && failUniqueAdd === 0, "add retries on SQLITE_CONSTRAINT");
    await expectError(
      failures,
      () => raceDir.rename("race0001", { slug: "explicit-race" }, null),
      NameError,
      "rename explicit UNIQUE race -> NameError",
      (m) => m.includes("just taken")
    );
    failUniqueWrite = 1;
    const racedRen = await raceDir.rename("race0001", { title: "Auto Retry" }, null);
    assert(failures, racedRen.renamed && failUniqueWrite === 0, "rename non-explicit retries on UNIQUE");

    // 6. setPages only publishes news when value actually changes; role(), may(), decide() legacy owner-from-permissions
    newsEvents.length = 0;
    await dir.setPages("mini0001", 7);
    const newsAfterFirst = newsEvents.length;
    newsEvents.length = 0;
    await dir.setPages("mini0001", 7);
    assert(failures, newsAfterFirst > 0 && newsEvents.length === 0, "setPages publishes only when pages changed");
    assert(failures, (await dir.role("mini0001", "ALICE")) === "owner" && (await dir.role("mini0001", "nobody")) === null, "role() lookup");
    assert(
      failures,
      (await dir.may({ login: "alice" }, "delete", { id: "mini0001", owner: "alice" })) === true &&
        (await dir.may({ login: "bob" }, "delete", { id: "mini0001", owner: "alice" })) === false,
      "may() checks action"
    );
    // decide(): owner from permissions (legacy /_home owned by HOME_OWNER in permissions while doc.owner is old admin) & equal-rank reduction
    const legAdminRole = await dir.decide({ login: "admin", admin: true }, { id: "legacy01", owner: "alice" }, [
      { login: HOME_OWNER, role: "owner" },
    ]);
    const legUserRole = await dir.decide({ login: "bob" }, { id: "legacy01", owner: "alice" }, [{ login: HOME_OWNER, role: "owner" }]);
    const sameRank = await dir.decide({ login: "bob" }, { id: "mini0001", owner: "alice" }, [
      { login: "bob", role: "viewer" },
      { login: "bob", role: "viewer" },
    ]);
    assert(
      failures,
      legAdminRole === "editor" && legUserRole === "viewer" && sameRank === "viewer",
      "decide uses owner from permissions for HOME_OWNER & handles equal rank"
    );

    // 7. maySignIn exact 10s TTL (< vs <=) & fresh:true & factsOfVouched
    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.com" }));
    await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
    await Effect.runPromise(
      dir.identities.createAccount("grpuser", {
        provider: "google",
        subject: "g-grpuser",
        handle: "grp@example.com",
        name: "Grp",
        emails: [{ email: "grp@example.com", verified: true }],
        groups: [groupOf("workspace", "example.com")],
      })
    );
    const grpU = (await dir.users.get("grpuser", { fresh: true }))!;
    assert(failures, (await dir.maySignIn(grpU)) === true, "maySignIn warms cache");
    await sql.run("UPDATE identities SET groups = '[]' WHERE login = 'grpuser'");
    fakeNow += 9_999;
    assert(failures, (await dir.maySignIn(grpU)) === true, "maySignIn cached at dt=9999");
    assert(failures, (await dir.maySignIn(grpU, { fresh: true })) === false, "maySignIn fresh:true bypasses cache");
    await sql.run("UPDATE identities SET groups = '[\"workspace:example.com\"]' WHERE login = 'grpuser'");
    assert(failures, (await dir.maySignIn(grpU, { fresh: true })) === true, "maySignIn re-warmed");
    await sql.run("UPDATE identities SET groups = '[]' WHERE login = 'grpuser'");
    fakeNow += 10_000;
    assert(failures, (await dir.maySignIn(grpU)) === false, "maySignIn expires at exact dt=10000");
    // The rule's change is heard at once (no 10s wait): back in the group, grpuser is out again as soon as the listed people sign in
    await sql.run("UPDATE identities SET groups = '[\"workspace:example.com\"]' WHERE login = 'grpuser'");
    assert(failures, (await dir.maySignIn(grpU, { fresh: true })) === true, "maySignIn re-warmed in the group");
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    assert(failures, (await dir.maySignIn(grpU)) === false, "maySignIn forgets what it remembered when the rule changes");
    // The rule comes with each request's identity (Identities.find): another isolate's change of it counts at this
    // one's next request, with no wait; before that request this isolate still has what it read.
    const elsewhere = new Directory(sql, { admins: [ADMIN.login] });
    await Effect.runPromise(elsewhere.setSignIn(ADMIN, "group"));
    assert(failures, (await dir.signIn()) === "people", "another isolate's rule isn't known before a request reads it");
    await dir.identities.find("google", "g-grpuser");
    assert(
      failures,
      (await dir.signIn()) === "group" && (await dir.maySignIn(grpU)) === true,
      "the rule read with a request's identity counts at once"
    );
    await Effect.runPromise(elsewhere.setSignIn(ADMIN, "people"));
    await dir.identities.find("google", "g-grpuser");
    assert(
      failures,
      (await dir.signIn()) === "people" && (await dir.maySignIn(grpU)) === false,
      "the rule read with the next request's identity counts at once"
    );

    // 7b. users.unlist takes a user off the people's list (admins only; not an admin, not nobody): they can't sign in
    // while the listed people do, their account and documents stay, and listed again they are in at once
    const listNews: string[] = [];
    const listSql = memory();
    const listDir = new Directory(listSql, { admins: ["admin"], news: async (items) => void listNews.push(...items.map((n) => n.key)) });
    await Effect.runPromise(listDir.users.add(ADMIN, "lia", { role: "user" }));
    await listDir.add({ id: "lia00001", owner: "lia", title: "Hers", created: 1 });
    assert(failures, await listDir.users.allowed("lia"), "a listed user signs in");
    listNews.length = 0;
    const off = await Effect.runPromise(listDir.users.unlist({ login: "admin", admin: true, via: "their agent" }, "LIA"));
    const [offLog] = await listSql.all<{ changes: string; via: string | null }>(
      "SELECT changes, via FROM server_config_versions ORDER BY n DESC LIMIT 1"
    );
    const offCh = (JSON.parse(offLog!.changes) as { key: string; user: { login: string; event: string } }[])[0];
    assert(
      failures,
      off.login === "lia" && off.role === "user" && off.access === false && !(await listDir.users.allowed("lia")),
      "users.unlist takes the user off the list: they can't sign in"
    );
    assert(
      failures,
      offCh?.key === "user" && offCh.user.login === "lia" && offCh.user.event === "removed" && offLog?.via === "their agent",
      "users.unlist changelog"
    );
    assert(failures, listNews.includes("user:lia"), "users.unlist tells the open Access page");
    assert(
      failures,
      (await listDir.get("lia00001"))?.owner === "lia" &&
        (await listDir.access({ login: "lia" }, { id: "lia00001", owner: "lia" })) === "owner",
      "users.unlist keeps the account's documents"
    );
    await expectError(
      failures,
      () => Effect.runPromise(listDir.users.unlist(ADMIN, "admin")),
      NotAllowed,
      "users.unlist of an admin",
      (m) => m.includes("admins can always sign in")
    );
    await expectError(
      failures,
      () => Effect.runPromise(listDir.users.unlist(ADMIN, "ghost")),
      NotFound,
      "users.unlist of nobody",
      (m) => m.includes("isn't a user")
    );
    await expectError(
      failures,
      () => Effect.runPromise(listDir.users.unlist({ login: "lia", admin: true }, "lia")),
      NotAllowed,
      "users.unlist by a non-admin"
    );
    await Effect.runPromise(listDir.users.add(ADMIN, "lia", { role: "user" }));
    assert(failures, await listDir.users.allowed("lia"), "listed again, the user signs in at once");
    // unlist reads the user afresh: made an admin on another isolate meanwhile, they stay
    await listDir.users.get("lia");
    const peerList = new Directory(listSql, { admins: ["admin"] });
    await Effect.runPromise(peerList.users.setRole(ADMIN, "lia", "admin"));
    await expectError(
      failures,
      () => Effect.runPromise(listDir.users.unlist(ADMIN, "lia")),
      NotAllowed,
      "users.unlist of someone another isolate made an admin",
      (m) => m.includes("admins can always sign in")
    );

    const fv1 = dir.factsOfVouched({ provider: "google", subject: "s", handle: "h", name: null, emails: [], groups: ["g1"] });
    const fv2 = dir.factsOfVouched({ provider: "google", subject: "s", handle: "h", name: null, emails: [] });
    assert(failures, fv1.groups.join(",") === "g1" && fv2.groups.length === 0, "factsOfVouched handles groups & undefined");

    // 8. addUser: no lookup, lookup null, already-admin note, email match in emails table, email match in keeps table, new waiting email
    const noLookupDir = new Directory(memory(), { admins: ["admin"], providers: ["github"] });
    await expectError(
      failures,
      () => Effect.runPromise(noLookupDir.people.addUser(ADMIN, { provider: "github", handle: "someone" }, "user")),
      NotAllowed,
      "addUser without lookup",
      (m) => m.includes("can't ask")
    );
    await expectError(
      failures,
      () => Effect.runPromise(dir.people.addUser(ADMIN, { provider: "github", handle: "ghost" }, "user")),
      NotAllowed,
      "addUser lookup null",
      (m) => m.includes("has no account")
    );
    // Promote grpuser via Google email match (emails table!), then add again as admin -> "already an admin" note!
    const byEmail = await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "grp@example.com" }, "admin"));
    const alreadyAdm = await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "grp@example.com" }, "admin"));
    assert(
      failures,
      byEmail.user?.role === "admin" && !byEmail.note && alreadyAdm.note === "grpuser is already an admin.",
      "addUser via emails table promotes & returns already-admin note"
    );
    // An admin is not made a user by Add user: refused, with where they leave (Admins), and they stay an admin.
    await expectError(
      failures,
      () => Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "grp@example.com" }, "user")),
      NotAllowed,
      "addUser as a user refuses an admin",
      (m) => m == "grpuser is an admin, who can always sign in. To make them a user, remove them from Admins."
    );
    assert(failures, (await dir.users.get("grpuser", { fresh: true }))?.role === "admin", "the refused admin stays an admin");
    // Email matching keeps row -> promotes linked account!
    await sql.run(
      "INSERT INTO people (provider, handle, subject, role, created, login) VALUES ('google', 'keep@example.com', NULL, 'user', 1, 'eve')"
    );
    const byKeeps = await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "keep@example.com" }, "admin"));
    assert(failures, byKeeps.user?.login === "eve" && byKeeps.user.role === "admin", "addUser via keeps row promotes account");
    // Unknown google email -> waiting person with subject:null
    const waitEmail = await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "newbie@example.com" }, "user"));
    assert(failures, waitEmail.person?.handle === "newbie@example.com" && waitEmail.person.subject === null, "addUser unknown email waits");

    // 9. whyNoShare & mayJoin: local+defaultRules, unknown user with rules/people vs existing disallowed user
    const localDir = new Directory(memory(), { admins: ["admin"], local: true });
    assert(failures, (await localDir.whyNoShare("anyone-new")) === null, "whyNoShare local+defaultRules allows anyone");
    await Effect.runPromise(localDir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
    const whyStranger = await localDir.whyNoShare("stranger");
    assert(
      failures,
      whyStranger != null && whyStranger.includes("Share it with their email address instead"),
      "whyNoShare unknown username asks for email"
    );
    await Effect.runPromise(localDir.users.add(ADMIN, "blocked", { role: "user", access: false }));
    const whyBlocked = await localDir.whyNoShare("blocked");
    assert(
      failures,
      whyBlocked != null && whyBlocked.includes("doesn't have access to this Erga server yet"),
      "whyNoShare existing disallowed user says no access"
    );
    const member = { provider: "github", subject: "x", handle: "x", name: null, emails: [], groups: ["github_org:acme"] };
    const stranger = { provider: "github", subject: "y", handle: "y", name: null, emails: [], groups: [] };
    assert(
      failures,
      (await localDir.mayJoin(member)) === false && (await localDir.mayJoin(stranger)) === false,
      "mayJoin: the group lets nobody in while the listed people sign in"
    );
    await Effect.runPromise(localDir.setSignIn(ADMIN, "group"));
    assert(
      failures,
      (await localDir.mayJoin(member)) === true && (await localDir.mayJoin(stranger)) === false,
      "mayJoin matches the group vs refuses"
    );
    const whyOutside = await localDir.whyNoShare("blocked");
    assert(
      failures,
      whyOutside != null &&
        whyOutside.includes("doesn't have access to this Erga server yet") &&
        whyOutside.includes("Only the members of this server's group can sign in"),
      "whyNoShare under the group says only its members sign in"
    );

    // 10. share validation, grantedVia, requests.answered (* vs person, grant vs revoke), permissionsChanged retry, docChanged also=[login], remove readers news
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "no000001", "bob", "viewer")),
      NotFound,
      "share missing doc",
      (m) => m === "There's no such document."
    );
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "bob" }, "mini0001", "eve", "viewer")),
      NotAllowed,
      "share non-owner",
      (m) => m === "Only the owner, and an editor this document is shared with by name, can share it."
    );
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "bad_login!", "viewer")),
      NotAllowed,
      "share bad login"
    );
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "alice", "viewer")),
      NotAllowed,
      "share owner self"
    );
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "bob", "superuser" as never)),
      NotAllowed,
      "share invalid role"
    );
    // A share with everyone on the server: refused while anyone may sign in, with link sharing on too; made under the
    // list with link sharing off (it is no link). The share link is the one that link sharing gates.
    await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "*", "viewer")),
      NotAllowed,
      "share * while anyone may sign in",
      (m) => m === NO_ORGANIZATION
    );
    assert(
      failures,
      !(await dir.permissions("mini0001")).some((p) => p.login === "*"),
      "a refused share with everyone makes no permission"
    );
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    await Effect.runPromise(dir.setPublicSharing(ADMIN, false));
    await expectError(
      failures,
      () => Effect.runPromise(dir.share({ login: "alice" }, "mini0001", LINK, "viewer")),
      NotAllowed,
      "share link when sharing off",
      (m) => m === NO_LINK_SHARING
    );
    // Access request for bob: sharing with * does NOT answer bob's request; sharing with bob DOES answer (granted=true); unsharing bob answers (granted=false)
    await Effect.runPromise(dir.requests.ask("mini0001", "bob"));
    await Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "*", "viewer"));
    assert(failures, (await dir.requests.state("mini0001", "bob")) === "asked", "share * does not answer bob's access request");

    failPermOnce = 1; // retry once succeeds!
    const permsWithVia = await Effect.runPromise(dir.share({ login: "alice", via: "their agent" }, "mini0001", "bob", "viewer"));
    assert(
      failures,
      Array.isArray(permsWithVia) &&
        permsWithVia.find((p) => p.login === "bob")?.grantedVia === "their agent" &&
        permsWithVia.find((p) => p.login === "alice") != null &&
        !("grantedVia" in permsWithVia.find((p) => p.login === "alice")!) &&
        failPermOnce === 0 &&
        (await dir.requests.state("mini0001", "bob")) === null,
      "share returns Permission[], sets grantedVia, retries permissionsChanged, answers request"
    );
    // Unshare bob notifies bob via also=[login] in docChanged AND marks pending request declined (state stays "asked", waiting is empty)!
    await Effect.runPromise(dir.requests.ask("mini0001", "bob"));
    newsEvents.length = 0;
    await Effect.runPromise(dir.share({ login: "alice" }, "mini0001", "bob", null));
    assert(
      failures,
      newsEvents.some((batch) => batch.some((n) => n.key === "doc:mini0001" && Array.isArray(n.to) && n.to.includes("bob"))) &&
        (await dir.requests.state("mini0001", "bob")) === "asked" &&
        (await dir.requests.waiting("alice", "mini0001")).length === 0,
      "unshare notifies removed reader via docChanged & declines request"
    );

    // remove notifies former readers & clears route cache
    await Effect.runPromise(dir.share({ login: "alice" }, "full0001", "bob", "viewer"));
    newsEvents.length = 0;
    await dir.remove("full0001");
    assert(
      failures,
      (await dir.route("full0001")) === null &&
        newsEvents.some((batch) => batch.some((n) => n.key === "doc:full0001" && Array.isArray(n.to) && n.to.includes("bob"))),
      "remove clears route cache & notifies former readers"
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

export async function checkDirectoryAndAccessBoundaries(): Promise<string | null> {
  const failures: string[] = [];
  await checkAccessRulesBoundaries(failures);
  await checkDirectoryBoundaries(failures);
  return failures.length ? failures.join("; ") : null;
}
