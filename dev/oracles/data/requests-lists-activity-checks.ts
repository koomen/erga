// Boundary & invariant checks for Requests, Lists & Activity in lists-activity-sites-laws.ts.

import * as Effect from "effect/Effect";
import { addressOf, HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Activity, DAY_MS, dayOf } from "../../../server/directory/activity.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { Lists } from "../../../server/directory/lists.ts";
import type { News, Sql, Statement } from "../../../server/directory/model.ts";
import { MAX_OPEN } from "../../../server/directory/requests.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function expectNotAllowed(fn: () => Promise<unknown>, msg: string): Promise<NotAllowed> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof NotAllowed) return e;
    throw new Error(`${msg}: expected NotAllowed, got ${String(e)}`);
  }
  throw new Error(`${msg}: expected NotAllowed, but succeeded`);
}

// ============================================================================
// 1. Requests, Lists & Activity boundaries
// ============================================================================

export async function checkRequestsListsActivityBoundaries(): Promise<void> {
  await checkRequestsBoundaries();
  await checkListsBoundaries();
  await checkActivityBoundaries();
}

async function checkRequestsBoundaries(): Promise<void> {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    // Create docs across two owners, including an empty-title doc ("Untitled" fallback)
    await dir.add({ id: "reqdoc01", owner: "owner1", title: "Alpha", created: 1, expires: null });
    await dir.add({ id: "reqdoc02", owner: "owner1", title: "Beta", created: 2, expires: null });
    await dir.add({ id: "reqdoc03", owner: "owner2", title: "OtherOwner", created: 3, expires: null });
    await sql.run("UPDATE documents SET title = '' WHERE id = 'reqdoc02'");

    // Case-insensitive ask + oldest-first ordering + Untitled fallback + owner filter + doc filter
    fakeNow = 10_000;
    await Effect.runPromise(dir.requests.ask("reqdoc02", "Alice"));
    fakeNow = 10_005;
    await Effect.runPromise(dir.requests.ask("reqdoc01", "BOB"));
    fakeNow = 10_010;
    await Effect.runPromise(dir.requests.ask("reqdoc03", "alice"));
    // Re-asking same doc with different case is a no-op and does not change asked timestamp
    fakeNow = 10_999;
    await Effect.runPromise(dir.requests.ask("reqdoc02", "ALICE"));

    check((await dir.requests.state("reqdoc02", "alice")) === "asked", "state must match case-insensitively");
    check((await dir.requests.state("reqdoc02", "nobody")) === null, "unknown requester state must be null");

    const wAll = await dir.requests.waiting("OWNER1");
    check(wAll.length === 2, "waiting(owner1) must return only owner1's 2 open requests");
    check(
      wAll[0]!.doc === "reqdoc02" && wAll[0]!.title === "Untitled" && wAll[0]!.login === "alice" && wAll[0]!.asked === 10_000,
      "waiting[0] oldest + Untitled fallback"
    );
    check(
      wAll[1]!.doc === "reqdoc01" && wAll[1]!.title === "Alpha" && wAll[1]!.login === "bob" && wAll[1]!.asked === 10_005,
      "waiting[1] second oldest"
    );

    const wDoc = await dir.requests.waiting("owner1", "reqdoc01");
    check(wDoc.length === 1 && wDoc[0]!.doc === "reqdoc01" && wDoc[0]!.login === "bob", "waiting(owner, id) must filter by doc");

    const wOwner2 = await dir.requests.waiting("owner2");
    check(wOwner2.length === 1 && wOwner2[0]!.doc === "reqdoc03", "waiting(owner2) isolated from owner1");

    // Decline keeps state === "asked", removes from waiting, preserves first declined timestamp on repeat decline
    fakeNow = 20_000;
    await dir.requests.answered("reqdoc02", "ALICE", false);
    fakeNow = 25_000;
    await dir.requests.answered("reqdoc02", "alice", false);
    const [decRow] = await sql.all<{ declined: number | null }>(
      "SELECT declined FROM access_requests WHERE doc_id = 'reqdoc02' AND login = 'alice'"
    );
    check(decRow?.declined === 20_000, "repeat decline must not overwrite original declined timestamp");
    check((await dir.requests.state("reqdoc02", "alice")) === "asked", "declined request still reports state 'asked'");
    check((await dir.requests.waiting("owner1", "reqdoc02")).length === 0, "declined request excluded from waiting");

    // Re-asking after decline does nothing (stays declined, not re-opened)
    await Effect.runPromise(dir.requests.ask("reqdoc02", "Alice"));
    check((await dir.requests.waiting("owner1", "reqdoc02")).length === 0, "re-asking after decline must stay declined");

    // MAX_OPEN boundary: fill to exact MAX_OPEN open requests for "flood" (plus 1 declined that does NOT count!)
    await dir.add({ id: "floddec0", owner: "owner1", title: "Dec", created: 4, expires: null });
    await Effect.runPromise(dir.requests.ask("floddec0", "flood"));
    await dir.requests.answered("floddec0", "FLOOD", false);

    for (let k = 0; k < MAX_OPEN; k++) {
      const id = `flod${String(k).padStart(4, "0")}`;
      await dir.add({ id, owner: "owner1", title: `F${k}`, created: 10 + k, expires: null });
      await Effect.runPromise(dir.requests.ask(id, "FLOOD"));
    }
    // Re-asking an already-open request when at MAX_OPEN is still a no-op (state check runs before count check!)
    await Effect.runPromise(dir.requests.ask("flod0000", "flood"));
    // Re-asking a declined request when at MAX_OPEN is also a no-op
    await Effect.runPromise(dir.requests.ask("floddec0", "flood"));

    // (MAX_OPEN + 1)th new open request throws NotAllowed naming MAX_OPEN
    await dir.add({ id: "flodover", owner: "owner1", title: "Over", created: 50, expires: null });
    const err = await expectNotAllowed(() => Effect.runPromise(dir.requests.ask("flodover", "flood")), "MAX_OPEN overflow");
    check(err.message.includes(String(MAX_OPEN)), "MAX_OPEN error message must mention MAX_OPEN");
    check((await dir.requests.state("flodover", "flood")) === null, "rejected ask must not insert row");

    // Declining one open request frees a MAX_OPEN slot (declined IS NULL filter)
    await dir.requests.answered("flod0000", "flood", false);
    await Effect.runPromise(dir.requests.ask("flodover", "flood"));
    check((await dir.requests.state("flodover", "flood")) === "asked", "declined slot must free MAX_OPEN capacity");

    // Sharing deletes the request (state becomes null, freeing slot, allowing a future ask again)
    await dir.requests.answered("flodover", "FLOOD", true);
    check((await dir.requests.state("flodover", "flood")) === null, "answered(shared=true) deletes request");
    await Effect.runPromise(dir.requests.ask("flodover", "flood"));
    check((await dir.requests.state("flodover", "flood")) === "asked", "can ask again after shared answer deleted row");
  } finally {
    Date.now = realNow;
  }
}

async function checkListsBoundaries(): Promise<void> {
  const sql = memory();
  const published: News[][] = [];
  const dir = new Directory(sql, { admins: ["root"], credentialSecret: "the-oracle's" });
  const lists = new Lists(
    sql,
    dir.users,
    async (news) => {
      published.push(news);
    },
    dir
  );
  const root = { login: "root", admin: true };
  const ada = { login: "ada", admin: false };
  await Effect.runPromise(dir.users.add(root, "ada"));
  await Effect.runPromise(dir.users.add(root, "bob"));

  // No HOME_OWNER doc yet: admin list works cleanly without injecting anything
  await dir.add({ id: "ldoc0001", owner: "root", title: "Root Old", created: 100, expires: null });
  await dir.add({ id: "ldoc0002", owner: "root", title: "Root Mid", created: 200, expires: null });
  await dir.add({ id: "ldoc0003", owner: "root", title: "Root New", created: 300, expires: null });
  // Set modified on ldoc0001 higher than ldoc0003.created to verify COALESCE(modified, created) DESC
  await sql.run("UPDATE documents SET modified = 500 WHERE id = 'ldoc0001'");

  const noHomeList = await lists.list("ROOT");
  check(noHomeList.map((d) => d.id).join(",") === "ldoc0001,ldoc0003,ldoc0002", "list must order by COALESCE(modified, created) DESC");
  check(noHomeList[0]!.shares.people.length === 0, "an owner-only document's row names no one");

  // Add non-owner permissions (named + '*') and verify shared excludes owner
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('ldoc0001', 'ada', 'editor', 1)");
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('ldoc0001', '*', 'viewer', 1)");
  const afterShare = await lists.list("root", { ids: ["ldoc0001", "not-valid-id", "ldoc0002"] });
  check(afterShare.map((d) => d.id).join(",") === "ldoc0001,ldoc0002", "ids filter drops invalid IDs and matches valid ones");
  check(afterShare[0]!.role === "owner", "the owner's row says owner");

  // Who has it, as a row says it: never its reader; the owner first, then by login; "*" and the link are no people.
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('ldoc0001', 'zed', 'viewer', 1)");
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('ldoc0001', 'bob', 'commenter', 1)");
  const names = async (who: string) => {
    const s = (await lists.list(who, { ids: ["ldoc0001"] }))[0]!.shares;
    return `${s.people.map((p) => `${p.login}=${p.role}`).join(",")}|${s.everyone}|${s.link}|${s.sharers}`;
  };
  check((await names("root")) === "ada=editor,bob=commenter,zed=viewer|viewer|null|you", "the owner's row: everyone by name, by login");
  check((await names("ada")) === "root=owner,bob=commenter,zed=viewer|viewer|null|you", "an editor's row: the owner first, then by login");
  check((await names("zed")) === "root=owner|viewer|null|editors", "a viewer's row: the owner alone, and that its editors may share it");
  check((await names("bob")) === "root=owner|viewer|null|editors", "a commenter's row: the owner alone");
  await sql.run("DELETE FROM permissions WHERE doc_id = 'ldoc0001' AND login IN ('zed', 'bob')");
  // The link's role: only while users may share by link; signedOut: only with the admins' switch, and only with a link.
  const link = async (id = "ldoc0001") => {
    const s = (await lists.list("root", { ids: [id] }))[0]!.shares;
    return `${s.link}|${s.signedOut}`;
  };
  await Effect.runPromise(dir.setPublicSharing(root, true));
  check((await link()) === "null|false", "no link: the row says none");
  await Effect.runPromise(dir.share(root, "ldoc0001", "/s", "commenter"));
  check((await link()) === "commenter|false", "a link: its role");
  await Effect.runPromise(dir.config.set(root, "signed_out_links", true));
  check((await link()) === "commenter|true", "signed-out reading on: the row says so");
  check((await link("ldoc0002")) === "null|false", "a document with no link is not open to the signed-out");
  await Effect.runPromise(dir.share(root, "ldoc0001", "/s", null));
  await Effect.runPromise(dir.config.set(root, "signed_out_links", false));
  await Effect.runPromise(dir.setPublicSharing(root, false));

  // HOME_OWNER splicing for admin: newest (at === 0), middle (at === 2), oldest (at < 0), plus ids filter
  await dir.add({ id: "home0001", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, created: 250, expires: null });
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('home0001', 'bob', 'commenter', 1)");

  // Middle splice: ldoc0001(500), ldoc0003(300), home0001(250), ldoc0002(200)
  const midHome = await lists.list("root");
  check(midHome.map((d) => d.id).join(",") === "ldoc0001,ldoc0003,home0001,ldoc0002", "home spliced in middle by created/modified");
  const hMid = midHome.find((d) => d.id === "home0001")!;
  check(hMid.role === "editor", "admin home row gets role=editor");
  check(
    JSON.stringify(hMid.shares) === '{"people":[],"everyone":null,"link":null,"signedOut":false,"sharers":"owner"}',
    "the homepage's row says no one has it"
  );

  // Equal timestamp splice: home0001(300) ties ldoc0003(300) and stays AFTER ldoc0003 (strict `<`, not `<=`)
  await sql.run("UPDATE documents SET modified = NULL, created = 300 WHERE id = 'home0001'");
  const tieHome = await lists.list("root");
  check(tieHome.map((d) => d.id).join(",") === "ldoc0001,ldoc0003,home0001,ldoc0002", "equal-timestamp home stays after existing doc");

  // Empty/invalid ids returns [] without hitting SQL
  let emptyIdsQueries = 0;
  const spyLists = new Lists(
    {
      all: async () => {
        emptyIdsQueries++;
        return [];
      },
      run: async () => {},
      batch: async () => {},
    },
    dir.users,
    async () => {},
    dir
  );
  check((await spyLists.list("ada", { ids: ["bad-id"] })).length === 0 && emptyIdsQueries === 0, "empty valid ids skips SQL query");

  // Newest splice via modified > 500
  await sql.run("UPDATE documents SET modified = 900 WHERE id = 'home0001'");
  const topHome = await lists.list("root");
  check(topHome[0]!.id === "home0001" && topHome[0]!.held === false, "home with highest modified splices at index 0");

  // Oldest splice (at < 0 -> appended at end)
  await sql.run("UPDATE documents SET modified = NULL, created = 50 WHERE id = 'home0001'");
  const botHome = await lists.list("root");
  check(botHome[botHome.length - 1]!.id === "home0001", "oldest home appends at end (at < 0)");

  // ids filter applies to home doc too
  const idsWithoutHome = await lists.list("root", { ids: ["ldoc0002"] });
  check(idsWithoutHome.map((d) => d.id).join(",") === "ldoc0002", "ids filter excludes home when not in ids");
  const idsOnlyHome = await lists.list("root", { ids: ["home0001"] });
  check(idsOnlyHome.map((d) => d.id).join(",") === "home0001", "ids filter returns home when requested");

  // Non-admin does NOT get home auto-injected
  const adaDocs = await lists.list("ada");
  check(!adaDocs.some((d) => d.id === "home0001"), "non-admin must not get home auto-injected");

  // Admin with view !== "documents" does NOT get home auto-injected
  check(!(await lists.list("root", { view: "archived" })).some((d) => d.id === "home0001"), "archived view must not auto-inject home");
  check(!(await lists.list("root", { view: "scratch" })).some((d) => d.id === "home0001"), "scratch view must not auto-inject home");

  // Admin who ALREADY has a permission on home0001 does NOT get duplicate row
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('home0001', 'root', 'viewer', 1)");
  const dupCheck = await lists.list("root");
  check(dupCheck.filter((d) => d.id === "home0001").length === 1, "existing permission on home prevents duplicate");
  check(dupCheck.find((d) => d.id === "home0001")!.role === "viewer", "existing permission role preserved without override");

  // Scratch view includes scratch docs even if archived, documents/archived views exclude scratch
  await dir.add({ id: "lscr0001", owner: "ada", title: "Ada Scratch", scratch: true, created: 10, expires: 999 });
  await Effect.runPromise(lists.archive("lscr0001", "ada", true));
  check(
    (await lists.list("ada", { view: "scratch" })).some((d) => d.id === "lscr0001"),
    "scratch view includes archived scratch doc"
  );
  check(!(await lists.list("ada", { view: "archived" })).some((d) => d.id === "lscr0001"), "archived view excludes scratch doc");
  check(!(await lists.list("ada", { view: "documents" })).some((d) => d.id === "lscr0001"), "documents view excludes scratch doc");

  // Archive notifications, idempotence, per-user isolation, and NotAllowed
  published.length = 0;
  await expectNotAllowed(() => Effect.runPromise(lists.archive("ldoc0002", "ada", true)), "archive without permission");
  check(published.length === 0, "failed archive must not publish");

  // Unarchiving a non-archived doc is a no-op (no publish!)
  await Effect.runPromise(lists.archive("ldoc0001", "ADA", false));
  check(published.length === 0, "no-op unarchive must not publish");

  // Archive publishes exact News payload with lowercased login; repeat is a no-op
  await Effect.runPromise(lists.archive("ldoc0001", "ADA", true));
  const pubTo = (n: News) => (Array.isArray(n.to) ? n.to.join(",") : String(n.to));
  check(
    published.length === 1 && published[0]!.length === 1 && published[0]![0]!.key === "doc:ldoc0001" && pubTo(published[0]![0]!) === "ada",
    "archive must publish doc news to lowercased user"
  );
  // Per-user isolation: root still sees ldoc0001 in documents while ada sees it only in archived
  check(
    (await lists.list("root", { view: "documents" })).some((d) => d.id === "ldoc0001"),
    "ada archiving must not affect root"
  );
  check(!(await lists.list("ada", { view: "documents" })).some((d) => d.id === "ldoc0001"), "ada documents view hides archived doc");
  check(
    (await lists.list("ada", { view: "archived" })).some((d) => d.id === "ldoc0001"),
    "ada archived view shows archived doc"
  );

  await Effect.runPromise(lists.archive("ldoc0001", "ada", true));
  check(published.length === 1, "idempotent repeat archive must not publish again");

  await Effect.runPromise(lists.archive("ldoc0001", "ADA", false));
  check(published.length === 2 && pubTo(published[1]![0]!) === "ada", "unarchive publishes once");
  check(
    (await lists.list("ada", { view: "documents" })).some((d) => d.id === "ldoc0001") &&
      !(await lists.list("ada", { view: "archived" })).some((d) => d.id === "ldoc0001"),
    "unarchive moves doc back from archived to documents"
  );

  // Lists.search: admin check, URL parsing (http/https/bad URL), wildcard escaping, exact id, owner, owner/slug, scratch exclusion, limits
  await expectNotAllowed(() => Effect.runPromise(lists.search(ada, "")), "non-admin search");

  await dir.add({ id: "wild0001", owner: "ada", title: "100% real_doc\\path", slug: "wild-slug", created: 700, expires: null });
  await dir.add({ id: "wild0002", owner: "ada", title: "1000 realXdocpath", slug: "plain-slug", created: 701, expires: null });

  // LIKE wildcard escaping: %, _, \ must match literally, not as SQL wildcards
  const sPct = await Effect.runPromise(lists.search(root, "100%"));
  check(sPct.total === 1 && sPct.documents.length === 1 && sPct.documents[0]!.id === "wild0001", "search must escape %");
  const sUnd = await Effect.runPromise(lists.search(root, "real_doc"));
  check(sUnd.total === 1 && sUnd.documents[0]!.id === "wild0001", "search must escape _");
  const sBsl = await Effect.runPromise(lists.search(root, "\\path"));
  check(sBsl.total === 1 && sBsl.documents[0]!.id === "wild0001", "search must escape \\");

  // A query longer than the 50 bytes D1 takes in a LIKE pattern (a 500 on Cloudflare): searched, not refused.
  await dir.add({
    id: "long0001",
    owner: "ada",
    title: "Notes from the long planning meeting about next year",
    created: 702,
    expires: null,
  });
  const sLong = await Effect.runPromise(lists.search(root, "notes from the long planning meeting about next year"));
  check(sLong.total === 1 && sLong.documents[0]!.id === "long0001", "a query over 50 bytes finds its document");
  // Case as LIKE had it (ASCII, both ways): the query and the title, owner and address are compared in lower case.
  const sCase = await Effect.runPromise(lists.search(root, "NOTES from the LONG planning meeting about next YEAR"));
  check(sCase.total === 1 && sCase.documents[0]!.id === "long0001", "a query in other case finds its title");
  check((await Effect.runPromise(lists.search(root, "ADA/WILD-SLUG"))).total === 1, "an address in other case finds its document");
  await dir.remove("long0001");

  // Exact ID, owner/slug, HTTP/HTTPS URL with trailing slashes, uppercase scheme, and invalid URL fallback
  const sId = await Effect.runPromise(lists.search(root, "  WILD0002  "));
  check(
    sId.total === 1 && sId.documents[0]!.id === "wild0002" && sId.documents[0]!.address === addressOf({ owner: "ada", slug: "plain-slug" }),
    "search by exact id + addressOf"
  );
  const sHttps = await Effect.runPromise(lists.search(root, "HTTPS://erga.example/ada/wild-slug///"));
  check(sHttps.total === 1 && sHttps.documents[0]!.id === "wild0001", "search strips https:// host and slashes");
  const sHttp = await Effect.runPromise(lists.search(root, "http://erga.example/ada/plain-slug"));
  check(sHttp.total === 1 && sHttp.documents[0]!.id === "wild0002", "search strips http:// host");
  const sBadUrl = await Effect.runPromise(lists.search(root, "http://[invalid-url"));
  check(sBadUrl.total === 0 && sBadUrl.documents.length === 0, "invalid URL falls back to literal search without throwing");
  const sFtpUrl = await Effect.runPromise(lists.search(root, "ftp://erga.example/ada/wild-slug"));
  check(sFtpUrl.total === 0 && sFtpUrl.documents.length === 0, "non-http(s) URL must not strip scheme/host");
  // An owner in other case: its documents, not its scratch ones.
  const sOwner = await Effect.runPromise(lists.search(root, " AdA "));
  check(sOwner.total === 2 && !sOwner.documents.some((d) => d.id === "lscr0001"), "search by owner, in any case, excludes scratch docs");

  // Limit clamping: default 20, NaN -> 20, fractional floor, 0/-5 -> 1, 150 -> 100
  for (let i = 0; i < 24; i++) {
    const id = `bulk${String(i).padStart(4, "0")}`;
    await dir.add({ id, owner: "bob", title: `Bulk ${i}`, created: 1000 + i, expires: null });
  }
  const sDef = await Effect.runPromise(lists.search(root, "bulk"));
  check(sDef.documents.length === 20 && sDef.total === 24, "default limit is 20 while total counts all matches");
  const sNan = await Effect.runPromise(lists.search(root, "bulk", Number.NaN));
  check(sNan.documents.length === 20 && sNan.total === 24, "NaN limit defaults to 20");
  const sFloor = await Effect.runPromise(lists.search(root, "bulk", 2.9));
  check(sFloor.documents.length === 2 && sFloor.total === 24, "fractional limit floors cleanly");
  const sNeg = await Effect.runPromise(lists.search(root, "bulk", -5));
  check(sNeg.documents.length === 1 && sNeg.total === 24, "negative limit clamps to 1");
  const sMax = await Effect.runPromise(lists.search(root, "bulk", 150));
  check(sMax.documents.length === 24 && sMax.total === 24, "limit above 100 clamps safely");
}

async function checkActivityBoundaries(): Promise<void> {
  // dayOf exact UTC boundaries
  check(dayOf(0) === 0 && dayOf(DAY_MS - 1) === 0 && dayOf(DAY_MS) === 1 && dayOf(-1) === -1, "dayOf boundary check");

  // Activity.statements login normalization & count filtering/rounding
  const t = 1_700_000_000_000;
  const stValid = Activity.statements(
    "A-1",
    { view: 0.5, edit: 0.49, "in:server": 1.6, "out:server": 0, "in:own": -3, "out:own": Number.NaN },
    t
  );
  check(stValid.length === 2, "statements keeps only rounded > 0 finite counts (0.5 -> 1, 1.6 -> 2)");
  check(
    stValid[0]![1] === dayOf(t) && stValid[0]![2] === "a-1" && stValid[0]![3] === "view" && stValid[0]![4] === 1,
    "0.5 rounds to 1 + hyphenated login lowercased"
  );
  check(stValid[1]![3] === "in:server" && stValid[1]![4] === 2, "1.6 rounds to 2");

  for (const bad of [null, "", "-lead", "bad login", "a_b", "a.b"]) {
    const s = Activity.statements(bad, { view: 1 }, t);
    check(s.length === 1 && s[0]![2] === "", `invalid login ${String(bad)} must map to ''`);
  }
  const stZeroStart = Activity.statements("0abc", { view: 1 }, t);
  check(stZeroStart[0]![2] === "0abc", "digit-starting login allowed");

  const sql = memory();
  let batchCalls = 0;
  const spySql: Sql = {
    all: sql.all,
    run: sql.run,
    batch: async (stmts: Statement[]) => {
      batchCalls++;
      await sql.batch(stmts);
    },
  };
  const dir = new Directory(sql, { admins: ["root"] });
  const act = new Activity(spySql, dir.users);
  const root = { login: "root", admin: true };
  const nonAdmin = { login: "ada", admin: false };

  await Effect.runPromise(dir.users.add(root, "ada"));
  await Effect.runPromise(dir.users.add(root, "bob"));
  await Effect.runPromise(dir.users.add(root, "carol"));
  await Effect.runPromise(dir.users.add(root, "dave"));
  await Effect.runPromise(dir.users.add(root, "zero"));
  // Configure distinct created, name, avatar (safe vs unsafe), last_seen
  await sql.run(
    "UPDATE users SET name = 'Ada L', avatar = 'https://avatars.githubusercontent.com/u/12345?s=64', created = 100, last_seen = 999 WHERE login = 'ada'"
  );
  await sql.run(
    "UPDATE users SET name = 'Bob', avatar = 'https://example.com/evil.png', created = 200, last_seen = NULL WHERE login = 'bob'"
  );
  await sql.run("UPDATE users SET name = 'Carol', avatar = NULL, created = 200, last_seen = 500 WHERE login = 'carol'");
  await sql.run("UPDATE users SET name = 'Dave', avatar = NULL, created = 300, last_seen = NULL WHERE login = 'dave'");
  await sql.run("UPDATE users SET created = 0 WHERE login = 'zero'");

  // Admin checks on days, active, newest
  await expectNotAllowed(() => Effect.runPromise(act.days(nonAdmin, 7, t)), "non-admin Activity.days");
  await expectNotAllowed(
    () => Effect.runPromise(act.active(nonAdmin, { days: 7, offset: 0, limit: 10, now: t })),
    "non-admin Activity.active"
  );
  await expectNotAllowed(
    () => Effect.runPromise(act.newest(nonAdmin, { days: 7, offset: 0, limit: 10, now: t })),
    "non-admin Activity.newest"
  );

  // Empty add must skip sql.batch
  batchCalls = 0;
  await act.add("ada", { view: 0, edit: 0.4 }, t);
  check(batchCalls === 0, "empty add must not call sql.batch");

  // Exact day window [d0 - 2, d0]: populate d0-3 (outside), d0-2 (first), d0-1 (empty gap!), d0 (last), d0+1 (future)
  const d0 = dayOf(t) * DAY_MS + 5_000;
  await act.add("ada", { view: 99, "in:server": 999 }, d0 - 3 * DAY_MS); // before first
  await act.add("ADA", { view: 2, edit: 1, "in:server": 10, "out:server": 5, "in:own": 3, "out:own": 2 }, d0 - 2 * DAY_MS);
  await act.add("ada", { view: 1, "in:server": 4 }, d0 - 2 * DAY_MS); // upsert increments!
  await act.add("bob", { view: 2, edit: 2, "in:server": 50 }, d0); // edits+views = 4, tokens = 50
  await act.add("carol", { view: 4, "in:own": 100 }, d0); // edits+views = 4, tokens = 100 -> beats bob on tokens tie-break!
  await act.add("ada", { view: 1, "out:server": 50 }, d0); // ada total in 3-day window: views=4, edits=1 => 5 (beats carol & bob!), 2 active days!
  await act.add(null, { view: 10, edit: 3, "in:server": 7 }, d0); // anonymous: counts in views/edits/tokens, NOT in people
  await act.add("dave", { view: 50 }, d0 + DAY_MS); // future day: excluded!

  // serverTokens: exact day + only in:server + out:server, case-insensitive, 0 when empty
  check((await act.serverTokens("ADA", d0 - 2 * DAY_MS)) === 19, "serverTokens sums in:server + out:server (10+5+4)");
  check((await act.serverTokens("carol", d0)) === 0, "serverTokens ignores in:own and returns 0");
  check((await act.serverTokens("dave", d0)) === 0, "serverTokens ignores future day");

  // days(3): oldest first, gap day zero-filled, people excludes anonymous & deduplicates multi-metric person
  const ds = await Effect.runPromise(act.days(root, 3, d0));
  check(ds.length === 3, "days(3) length");
  check(
    ds[0]!.day === dayOf(d0) - 2 &&
      ds[0]!.people === 1 &&
      ds[0]!.views === 3 &&
      ds[0]!.edits === 1 &&
      ds[0]!.tokens.server.input === 14 &&
      ds[0]!.tokens.server.output === 5 &&
      ds[0]!.tokens.own.input === 3 &&
      ds[0]!.tokens.own.output === 2,
    "days[0] first boundary + upsert + all 4 token buckets"
  );
  check(
    ds[1]!.day === dayOf(d0) - 1 &&
      ds[1]!.people === 0 &&
      ds[1]!.views === 0 &&
      ds[1]!.edits === 0 &&
      ds[1]!.tokens.server.input === 0 &&
      ds[1]!.tokens.own.output === 0,
    "days[1] empty gap day zero-filled"
  );
  check(
    ds[2]!.day === dayOf(d0) && ds[2]!.people === 3 && ds[2]!.views === 17 && ds[2]!.edits === 5 && ds[2]!.tokens.server.input === 57,
    "days[2] last boundary counts 3 named people (excluding anonymous) and includes anonymous metrics"
  );

  // active(): ordering (edits+views DESC, tokens DESC, login ASC), distinct active days, personOf fields, pagination & exact more boundary
  const actAll = await Effect.runPromise(act.active(root, { days: 3, offset: 0, limit: 3, now: d0 }));
  check(!actAll.more && actAll.people.length === 3, "active exact limit boundary sets more=false and excludes dave (future only)");
  check(actAll.people.map((p) => p.login).join(",") === "ada,carol,bob", "active orders by edits+views DESC then tokens DESC");
  check(
    actAll.people[0]!.days === 2 &&
      actAll.people[0]!.views === 4 &&
      actAll.people[0]!.edits === 1 &&
      actAll.people[0]!.tokens === 74 &&
      actAll.people[0]!.name === "Ada L" &&
      actAll.people[0]!.avatar === "https://avatars.githubusercontent.com/u/12345?s=64" &&
      actAll.people[0]!.created === 100 &&
      actAll.people[0]!.lastSeen === 999,
    "active personOf fields + 2 distinct days for ada"
  );
  check(
    actAll.people[2]!.name === "Bob" && actAll.people[2]!.avatar === null && actAll.people[2]!.lastSeen === null,
    "personOf strips unsafe javascript: avatar and preserves null lastSeen"
  );
  // Synthetic undefined-fields row exercises personOf fallbacks (name ?? login, days/views/edits/tokens ?? 0) and serverTokens empty row
  const nullRowAct = new Activity(
    {
      all: async (q: string) =>
        q.includes("SUM(n)")
          ? []
          : [
              {
                login: "nullname",
                name: undefined,
                avatar: null,
                created: 5,
                last_seen: null,
                days: undefined,
                views: undefined,
                edits: undefined,
                tokens: undefined,
              },
            ],
      run: async () => {},
      batch: async () => {},
    } as unknown as Sql,
    dir.users
  );
  check((await nullRowAct.serverTokens("ada", d0)) === 0, "serverTokens empty result falls back to 0 (not NaN)");
  const nullRes = await Effect.runPromise(nullRowAct.active(root, { days: 1, offset: 0, limit: 5, now: d0 }));
  const np = nullRes.people[0]!;
  check(
    np.login === "nullname" &&
      np.name === "nullname" &&
      np.days === 0 &&
      np.views === 0 &&
      np.edits === 0 &&
      np.tokens === 0 &&
      np.lastSeen === null,
    "personOf undefined fallbacks (name -> login, numeric fields -> 0)"
  );
  const actPage = await Effect.runPromise(act.active(root, { days: 3, offset: 1, limit: 1, now: d0 }));
  check(actPage.more && actPage.people.length === 1 && actPage.people[0]!.login === "carol", "active offset + more=true");

  // newest(): excludes created=0, orders created DESC then login ASC, exact day window & exact limit boundary
  const newAll = await Effect.runPromise(act.newest(root, { days: 3, offset: 0, limit: 10, now: d0 }));
  check(!newAll.more, "newest more=false when all fit");
  const newExact = await Effect.runPromise(act.newest(root, { days: 3, offset: 0, limit: newAll.people.length, now: d0 }));
  check(!newExact.more && newExact.people.length === newAll.people.length, "newest exact limit boundary sets more=false");
  const adaNew = newAll.people.find((p) => p.login === "ada")!;
  check(
    adaNew.days === 2 && adaNew.views === 4 && adaNew.edits === 1 && adaNew.tokens === 74,
    "newest aggregates exact [last - days + 1, last] window (excludes d0 - 3)"
  );
  // dave(300), bob(200), carol(200), ada(100) — root has created from Users.add/ensure (>0 or 0); filter our 4
  const logins = newAll.people.map((p) => p.login);
  check(!logins.includes("zero"), "newest must exclude created = 0");
  check(
    logins.indexOf("dave") < logins.indexOf("bob") &&
      logins.indexOf("bob") < logins.indexOf("carol") &&
      logins.indexOf("carol") < logins.indexOf("ada"),
    "newest orders created DESC, login ASC"
  );
  const daveRow = newAll.people.find((p) => p.login === "dave")!;
  check(
    daveRow.days === 0 && daveRow.views === 0 && daveRow.edits === 0 && daveRow.tokens === 0,
    "newest LEFT JOIN gives zeros for user with only future activity"
  );
  const newOff = await Effect.runPromise(act.newest(root, { days: 3, offset: 1, limit: 1, now: d0 }));
  check(newOff.more && newOff.people.length === 1, "newest offset + more=true");

  // Default `now` / `at` paths (no explicit timestamp)
  await act.add("ada", { view: 1, "in:server": 11 });
  check((await act.serverTokens("ada")) >= 11, "serverTokens default at=Date.now()");
  check((await Effect.runPromise(act.days(root, 1)))[0]!.views >= 1, "days default now=Date.now()");
  check(
    (await Effect.runPromise(act.active(root, { days: 1, offset: 0, limit: 5 }))).people.some((p) => p.login === "ada"),
    "active default now=Date.now()"
  );
  const newDefault = await Effect.runPromise(act.newest(root, { days: 1, offset: 0, limit: 10 }));
  check((newDefault.people.find((p) => p.login === "ada")?.views ?? 0) >= 1, "newest default now=Date.now() sees today's views");
}
