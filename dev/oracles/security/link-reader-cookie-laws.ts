// The cookie of a share link opened with no sign-in, and the exchange that makes it (POST /s/): fixed checks on the
// tests' server, beside the model of who reads by it (link-reader-laws.ts, whose world and cookie jar these use).
//
// Survivors:
// - openSignedOut, `!link || !doc` as `!link && !doc`: a link's row goes with its document (a foreign key), so a link
//   with no document is there only between the two statements of a delete; no test makes that moment.
// - mayTry, the sweep's `|| now - t.since >= 60_000` taken out: a count whose minute is over refuses nobody (`tried`
//   starts it again), so keeping it costs memory only.

import * as Effect from "effect/Effect";
import { Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { LOCAL_DEFAULTS } from "../../../server/directory/settings.ts";
import { mayTry, tried } from "../../../server/documents/link-reader.ts";
import { signed } from "../../../server/signed.ts";
import { mint, ROOT, signIn } from "../../../tests/helpers/app.ts";
import { disposeServer } from "../api/fixtures.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { Jar, world } from "./link-reader-laws.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`link reader: ${msg}`);
}

const CHECKS = ["cookie", "exchange", "isolates", "agents", "many"] as const;

async function checks(kind: (typeof CHECKS)[number]): Promise<void> {
  const w = await world();
  const { s } = w;
  const realNow = Date.now;
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    assert((await w.setAccess("signed_out", true)) && (await w.link("docrd001", "editor")), "the switch is on, and the link made");
    const token = (await s.dir.links.token("docrd001"))!;
    if (kind == "cookie") {
      // Over HTTPS the cookie is the host's own (__Host-: Secure, Path=/, no Domain), HttpOnly and SameSite=Lax, for 7
      // days; it has the link's SHA-256 and the document's id, and no token.
      const HTTPS = "https://docs.example.com";
      const jar = new Jar();
      const a = await w.open(jar, token, {}, `${HTTPS}/s/`);
      const [set] = a.r.headers.getSetCookie();
      assert(a.status == 200 && a.body?.address == "/alice/one", `the link opens: ${a.status}`);
      assert(
        /^__Host-erga_link_docrd001=[\w.-]+; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(set),
        `the cookie's attributes: ${set.replace(/=[^;]+/, "=…")}`
      );
      assert(a.r.headers.get("cache-control") == "no-store", "the answer is kept nowhere");
      const value = jar.cookies.get("__Host-erga_link_docrd001")!;
      const claims = Buffer.from(value.split(".")[0], "base64url").toString();
      assert(!value.includes(token) && !claims.includes(token) && !JSON.stringify(a.body).includes(token), "no token in it");
      const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
      assert(JSON.stringify(JSON.parse(claims).v) == JSON.stringify({ doc: "docrd001", hash }), `what it says: ${claims}`);
      for (const what of ["page", "file", "raw"] as const) assert((await w.read(jar, "docrd001", what, HTTPS)).ok, `it reads the ${what}`);
      // Only under that name there: a cookie with no prefix could come from another host of the domain.
      const bare = new Jar();
      bare.cookies.set("erga_link_docrd001", value);
      assert(!(await w.read(bare, "docrd001", "page", HTTPS)).ok, "no prefix, no reading over HTTPS");
      // With no cookie: the page and a file of it go to the sign-in, the files' endpoint says 401.
      const none = new Jar();
      const refusals = await Promise.all((["page", "file", "raw"] as const).map((what) => w.read(none, "docrd001", what, HTTPS)));
      assert(refusals.map((a) => a.status).join() == "302,401,302", `a stranger: ${refusals.map((a) => a.status).join()}`);
      assert(refusals[1].text == "Sign in first", `the files' endpoint says why: ${refusals[1].text}`);
      // (An address that is no document's asks for the sign-in too, with a link's cookie or none.)
      for (const j of [none, jar]) {
        const nothing = await s.fetch(`${HTTPS}/alice/nothing`, { headers: { Cookie: j.header("erga_signed_out=1") } });
        assert(nothing.status == 302, `no document there: ${nothing.status}`);
      }
      // Not this server's signature: nothing.
      const forged = new Jar();
      forged.cookies.set("__Host-erga_link_docrd001", `${value.slice(0, -2)}${value.endsWith("AA") ? "BB" : "AA"}`);
      assert(!(await w.read(forged, "docrd001", "file", HTTPS)).ok, "a changed signature reads nothing");
      // Nor what this server signed for another purpose: the cookie's kind is its own ("link-reader").
      const says = Schema.Struct({ doc: Schema.String, hash: Schema.String });
      for (const [purpose, reads] of [
        ["link-reader", true],
        ["session", false],
        ["", false],
      ] as const) {
        const made = new Jar();
        made.cookies.set("__Host-erga_link_docrd001", await signed(purpose, says, 60).seal(s.platform.secret, { doc: "docrd001", hash }));
        assert(
          (await w.read(made, "docrd001", "file", HTTPS)).ok == reads,
          `signed for "${purpose}": ${reads ? "reads" : "reads nothing"}`
        );
      }
      // It ends by itself after 7 days, also for a browser that keeps it longer.
      Date.now = () => realNow() + 7 * 86_400_000 - 60_000;
      assert((await w.read(jar, "docrd001", "page", HTTPS)).ok, "it reads on the seventh day");
      Date.now = () => realNow() + 7 * 86_400_000 + 60_000;
      for (const what of ["page", "file", "raw"] as const)
        assert(!(await w.read(jar, "docrd001", what, HTTPS)).ok, `after 7 days it reads no ${what}`);
      Date.now = realNow;
      // A link's reader views only: the page has no editor, no comments and no agent, and offers the sign-in.
      const page = (await w.read(jar, "docrd001", "page", HTTPS)).text;
      assert(!page.includes('name="erga-base"') && !page.includes('name="erga-person"') && !page.includes("erga-llm-token"), "to view");
      // Locally (HTTP) the same, with no prefix and no Secure.
      const local = new Jar();
      const [plain] = (await w.open(local, token)).r.headers.getSetCookie();
      assert(/^erga_link_docrd001=[\w.-]+; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/.test(plain), "locally");
    } else if (kind == "exchange") {
      const jar = new Jar();
      // Only this site's own page asks: no Origin, or another's, is refused before the token is read.
      for (const Origin of ["https://example.com", "null", ""]) {
        const a = await w.open(jar, token, Origin ? { Origin } : { Origin: "" });
        assert(
          a.status == 403 && a.body?.error == "Only this site's own pages may do this." && !jar.links.length,
          `another origin (${Origin}): ${a.status} ${a.body?.error}`
        );
      }
      // A token that opens nothing, in any shape, gets the one answer; nothing says which it was.
      const answers = new Set<string>();
      for (const t of ["A".repeat(43), "", "x", token.slice(0, 42), `${token}A`, `/s/#${token}`, "é".repeat(43)]) {
        const a = await w.open(jar, t);
        answers.add(`${a.status} ${JSON.stringify(a.body)} ${a.r.headers.get("cache-control")}`);
      }
      assert(await w.setAccess("signed_out", false), "the switch off");
      answers.add(await w.open(jar, token).then((a) => `${a.status} ${JSON.stringify(a.body)} ${a.r.headers.get("cache-control")}`));
      assert(await w.setAccess("signed_out", true), "and on");
      assert(
        answers.size == 1 && [...answers][0] == '401 {"ok":false,"error":"Sign in to open this document."} no-store' && !jar.links.length,
        `one answer for every token that opens nothing: ${[...answers].join(" | ")}`
      );
      // (Spaces around it are the page's own.)
      const opened = await w.open(jar, ` ${token}\n`);
      assert(
        opened.status == 200 && JSON.stringify(opened.body) == '{"ok":true,"address":"/alice/one"}' && jar.links.length == 1,
        `the token opens: ${opened.status} ${JSON.stringify(opened.body)}`
      );
      // The page of the link is still there for a GET; any other method has none.
      assert((await s.fetch("/s/")).status == 200 && (await s.fetch("/s/", { method: "PUT" })).status == 405, "the methods");
      // No answer, address or log line has the token.
      const ok = await w.open(new Jar(), token);
      assert(
        !JSON.stringify(ok.body).includes(token) && ![...ok.r.headers].join().includes(token) && !logged.join().includes(token),
        "the token is in no answer and no log line"
      );
      // 30 tries a minute from one address; another address has its own count; a minute later it starts again. The
      // address is the one the server's front names. Behind Cloudflare that is its header, which nobody outside sends.
      const front = s.platform.deploy as { cloudflare: boolean };
      const count = async (n: number, headers: (i: number) => Record<string, string>) => {
        const seen: number[] = [];
        for (let i = 0; i < n; i++) seen.push((await w.open(new Jar(), token, headers(i))).status);
        return seen.filter((x) => x == 200).length + "/" + seen.filter((x) => x == 429).length + ":" + seen.at(-1);
      };
      front.cloudflare = true;
      const a = { "cf-connecting-ip": `${w.from}:a` };
      // (What it says in X-Forwarded-For counts for nothing there.)
      assert((await count(32, (i) => ({ ...a, "x-forwarded-for": `198.51.100.${i}` }))) == "30/2:429", "30 tries a minute");
      const late = await w.open(new Jar(), token, a);
      assert(late.body?.error == "Too many tries: wait a minute." && late.r.headers.get("cache-control") == "no-store", "it says so");
      assert((await w.open(new Jar(), token, { "cf-connecting-ip": `${w.from}:b` })).status == 200, "another address has its own");
      // Behind another front (AWS's proxy, CloudFront) a caller writes Cloudflare's header itself: it is not read, and
      // a new address in it for each try gives no count of its own. The address is the last of X-Forwarded-For, which
      // that front adds: the one a caller can't choose.
      front.cloudflare = false;
      const proxied = (i: number) => ({ "cf-connecting-ip": `203.0.113.${i}`, "x-forwarded-for": `198.51.100.${i}, ${w.from}:c` });
      const own = await count(40, proxied);
      assert(own == "30/10:429", `a caller's own header: ${own}`);
      const viaProxy = (first: string, from = "c") =>
        new Request(`${ROOT}/s/`, { headers: { "x-forwarded-for": `${first}, ${w.from}:${from}` } });
      assert(!mayTry(viaProxy("198.51.100.77"), false), "the 31st is refused, whatever it says before the proxy's address");
      assert(mayTry(viaProxy("198.51.100.77"), false, Date.now() + 61_000), "a minute later it may again");
      // However many other addresses try in its minute (an IPv6 network has that many), a refused address stays
      // refused: past 5,000 counts only those that refuse nobody yet go, and those whose minute is over.
      const at = Date.now() + 200_000;
      for (let i = 0; i < 30; i++) assert(mayTry(viaProxy("x", "d"), false, at), "30 tries");
      for (let i = 0; i < 31; i++) mayTry(viaProxy("x", "e"), false, at);
      for (let i = 0; i < 29; i++) mayTry(viaProxy("x", "f"), false, at);
      for (let i = 0; i < 5002; i++) mayTry(viaProxy("x", `2001:db8::${i.toString(16)}`), false, at + 1000);
      assert(!mayTry(viaProxy("x", "d"), false, at + 2000), "30 tries used, then 5,002 other addresses: the 31st is refused");
      assert(!mayTry(viaProxy("x", "e"), false, at + 2000), "a refused address, then 5,002 others: still refused");
      // (A count that refused nobody yet went: that address starts again, which gives it no more than a new address has.)
      for (let i = 0; i < 30; i++) assert(mayTry(viaProxy("x", "f"), false, at + 2000), "29 tries, then 5,002 others: a new count");
      assert(!mayTry(viaProxy("x", "f"), false, at + 2000), "and its 31st is refused");
      assert(mayTry(viaProxy("x", "e"), false, at + 60_000), "its minute over, it may again");
      const first = tried(undefined, 1000);
      assert(JSON.stringify(first) == '{"since":1000,"n":1,"ok":true}', "the first try");
      assert(JSON.stringify(tried({ since: 1000, n: 30 }, 60_999)) == '{"since":1000,"n":31,"ok":false}', "the 31st in the minute");
      assert(JSON.stringify(tried({ since: 1000, n: 30 }, 61_000)) == '{"since":61000,"n":1,"ok":true}', "the next minute");
      assert(tried({ since: 1000, n: 29 }, 2000).ok, "the 30th");
    } else if (kind == "isolates") {
      // Another isolate of the server (its own memory of the settings) changes a switch or the link: this one, which
      // read them a moment ago, asks the database at each request, for the page, the files and the exchange.
      const elsewhere = new Directory(s.sql, {
        admins: ["tester"],
        local: true,
        defaults: LOCAL_DEFAULTS,
        credentialSecret: "local:secret",
      });
      const ADMIN = { login: "tester", admin: true };
      const jar = new Jar();
      await w.open(jar, token);
      const reads = async () =>
        (await Promise.all((["page", "file", "raw"] as const).map((what) => w.read(jar, "docrd001", what)))).map((a) => a.ok).join();
      assert((await reads()) == "true,true,true", "the reader reads");
      await Effect.runPromise(elsewhere.config.set(ADMIN, "signed_out_links", false));
      assert((await reads()) == "false,false,false", "signed-out reading turned off elsewhere ends it at the next request");
      assert((await w.open(new Jar(), token)).status == 401, "and the link opens for no new browser");
      await Effect.runPromise(elsewhere.config.set(ADMIN, "signed_out_links", true));
      // The exchange asks the database by itself: here before any read has.
      assert(
        (await w.open(new Jar(), token)).status == 200 && (await reads()) == "true,true,true",
        "on again elsewhere: it opens and reads"
      );
      await Effect.runPromise(elsewhere.share({ login: "alice" }, "docrd001", "/s", "editor", { reset: true }));
      assert((await reads()) == "false,false,false", "a reset elsewhere ends it at the next request");
      await w.open(jar, (await s.dir.links.token("docrd001"))!);
      assert((await reads()) == "true,true,true", "the new link reads");
      await Effect.runPromise(elsewhere.setPublicSharing(ADMIN, false));
      assert((await reads()) == "false,false,false", "sharing by link turned off elsewhere ends it at the next request");
    } else if (kind == "agents") {
      // An agent with the person's token holds no link by a cookie, and takes none: only the person's own browser.
      const jar = new Jar();
      await w.open(jar, token);
      const bob = await signIn(s, "bob");
      const minted = await mint(s, bob.cookie, { name: "agent", scope: "documents" });
      assert(minted.token, `an agent's token: ${minted.error}`);
      const r = await s.fetch("/documents", { headers: { Authorization: `Bearer ${minted.token}`, Cookie: jar.header("") } });
      jar.take(r);
      assert((await s.dir.links.holders("docrd001")).length == 0 && jar.links.length == 1, "an agent's request holds nothing");
      // A request that is no page's (a tool's call) leaves it too: the first page takes it.
      const call = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Origin: ROOT, "Content-Type": "application/json", Cookie: jar.header(bob.cookie) },
        body: "{}",
      });
      jar.take(call);
      assert(call.status == 200 && jar.links.length == 1 && (await s.dir.links.holders("docrd001")).length == 0, "nor a tool's call");
      // Nor the link's own exchange, sent from a browser where someone is signed in.
      const again = await s.fetch("/s/", {
        method: "POST",
        headers: { Origin: ROOT, "x-forwarded-for": w.from, Cookie: jar.header(bob.cookie) },
        body: token,
      });
      jar.take(again);
      assert(again.status == 200 && jar.links.length == 1 && (await s.dir.links.holders("docrd001")).length == 0, "nor the exchange");
      // (Bob, to whom alice gave the viewer's role: his page views, which the viewer remembers; and a page with no cookie
      // of a link, beside another cookie, takes none from the browser.)
      const edge = new Map<string, Response>();
      Object.assign(s.platform.edge, {
        cache: {
          match: async (k: string) => edge.get(k)?.clone(),
          put: async (k: string, r: Response) => void edge.set(k, r),
          delete: async (k: string) => edge.delete(k),
        },
      });
      const atEdge = () => [...edge.keys()].some((k) => k.includes("bob"));
      await Effect.runPromise(s.dir.share({ login: "alice" }, "docrd001", "bob", "viewer"));
      const before = await s.fetch("/alice/one", { headers: { Cookie: `${bob.cookie}; erga_theme=dark` } });
      assert(before.status == 200 && !(await before.text()).includes('name="erga-base"'), `before: he views (${before.status})`);
      assert(!before.headers.getSetCookie().some((c) => c.includes("erga_link")), `no cookie of a link: ${before.headers.getSetCookie()}`);
      assert(atEdge(), "what was decided of him is kept, also at the edge for the other isolates");
      w.loud();
      // Bob's own page: he holds the link with its role, at the document's address at once, and the cookie is gone; the
      // edge's copy of what was decided of him before goes too (another isolate asks again).
      const page = await s.fetch("/alice/one", { headers: { Cookie: jar.header(bob.cookie) } });
      jar.take(page);
      assert(page.status == 200 && (await s.dir.links.holders("docrd001")).join() == "bob" && !jar.links.length, "his page does");
      assert((await page.text()).includes('name="erga-base"'), "with the link's role: the editor");
      assert(!atEdge(), "the edge keeps nothing decided of him before");
      assert(
        page.headers.getSetCookie().some((c) => /^erga_link_docrd001=; Max-Age=0; Path=\/; HttpOnly; SameSite=Lax$/.test(c)),
        "cleared"
      );
    } else {
      // A browser keeps 12 links at the most: the 13th takes the place of the first it sent.
      const jar = new Jar();
      for (let i = 0; i < 13; i++) {
        const id = `docmany${i.toString(36)}`;
        await s.dir.add({ id, owner: "alice", title: id, slug: `many-${i}`, created: 1000 });
        assert(await w.link(id, "viewer"), "a link");
        const a = await w.open(jar, (await s.dir.links.token(id))!);
        assert(a.status == 200 && jar.links.length == Math.min(i + 1, 12), `the ${i + 1}th: ${jar.links.length} cookies`);
      }
      assert(!jar.links.includes("erga_link_docmany0") && jar.links.includes("erga_link_docmanyc"), "the first went, the last is there");
      // The same document again takes nobody's place.
      await w.open(jar, (await s.dir.links.token("docmanyc"))!);
      assert(jar.links.length == 12 && jar.links.includes("erga_link_docmany1"), "the same again keeps the rest");
    }
  } finally {
    Date.now = realNow;
    console.log = realLog;
    await disposeServer(s);
  }
}

defineOracle<(typeof CHECKS)[number]>({
  id: "security.link-reader-cookie",
  owns: ["server/documents/link-reader.ts"],
  law: {
    id: "SECURITY.LINK_READER_COOKIE",
    statement:
      "The cookie of a link opened signed out is the host's own over HTTPS (__Host-, Secure, Path=/, no Domain), HttpOnly, SameSite=Lax, for 7 days, and has the link's SHA-256 and no token. POST /s/ takes the token in its body from this site's own page only, 30 tries a minute from one address, and gives every token that opens nothing the one answer; no answer or log line has the token. An agent's request holds no link by a cookie, and a browser keeps 12 at the most.",
    authority: "server/documents/link-reader.ts & server/documents/routes.ts",
  },
  histories: { enumerated: CHECKS.map((h) => ({ name: h, history: h })) },
  states: [...CHECKS],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        await checks(c);
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("SECURITY.LINK_READER_COOKIE", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-failed-cookie-check",
      law: "SECURITY.LINK_READER_COOKIE",
      history: "cookie",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
