// What a failed live check keeps (deploy/live/checks.ts), for the person who reads its FAIL line: for each browser
// profile it drove, a Playwright trace (screenshots, snapshots, network: `bunx playwright-core show-trace <zip>`) and
// that trace's requests as a HAR; and its whole line, which the console cuts at 300 characters (session.ts, short),
// with each open page's frames and its requests with no answer. They go in .erga/live/<UTC>-<host>/, and a round
// removes the folders older than 7 days. A check that passes keeps nothing: its trace ends with its profile, in
// Playwright's own temp folder, and no file is written.
//
// Nothing kept holds a cookie, a token or a password (redactTrace): a cookie keeps its name, an Authorization its
// scheme, a form post its fields' names; a pass or a one-time code leaves each address (maskLiveUrl); and each such
// value, with the round's own password and keys, leaves every other place it is in (a typed value, a page's text, a
// body). A page that showed a token or a share link keeps no screenshot. A password field shows dots.
//
// Trap: a profile's close() waits for the verdict of the check that made it, because a trace ends before its profile
// does: checked() closes it. A check is in the browser's own check
// (checks.ts), which makes the profile that its checks share: a failed check keeps that profile's trace so far too.
// Trap: Playwright writes a trace with every secret in it. It goes to a folder in the system's temp folder, which is
// removed in every case, and only its redacted copy goes to .erga.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright-core";
import { maskLiveUrl, SECRET_PARAM, SECRET_PARAM_NAME, SHARE_TOKEN, traceOf } from "./helpers.ts";
import { fail, type Ok, short, withCheckNotes } from "./session.ts";

/** A round's folder for what its failed checks keep, and its secrets. */
export interface Evidence {
  folder: string;
  /** Its own: its people's password, its keys. */
  secrets: readonly string[];
  /**
   * What its kept traces held so far: `held` in a header or a cookie, `seen` in an address. A later
   * trace of the same profile can show one with no header to tell.
   */
  held: Set<string>;
  seen: Set<string>;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v == "object" && v != null && !Array.isArray(v);

const GONE = "<redacted>";
/** A header, a cookie or a form field with this name holds a secret; and so does an address's pass or code (SECRET_PARAM_NAME). */
const SECRET_NAME = /^(?:cookie|set-cookie|authorization|proxy-authorization)$|token|secret/i;
const FORM = /x-www-form-urlencoded|multipart\/form-data/i;
/** A body that is no text: in a megabyte of an image, three bytes are "?t=" one time in eight. */
const BINARY = /\.(?:jpe?g|png|gif|webp|ico|woff2?|ttf|otf|pdf)$/i;

/** A secret header's value, its secrets given to `secret`: a cookie keeps its name and attributes, an Authorization its scheme. */
function headerValue(name: string, value: string, secret: (v: string) => string): string {
  const pair = (p: string) => (p.includes("=") ? `${p.slice(0, p.indexOf("=") + 1)}${secret(p.slice(p.indexOf("=") + 1))}` : p);
  if (/^cookie$/i.test(name)) return value.split("; ").map(pair).join("; ");
  if (/^set-cookie$/i.test(name))
    return value
      .split("\n")
      .map((c) => [pair(c.split(";")[0]!), ...c.split(";").slice(1)].join(";"))
      .join("\n");
  const [scheme, ...rest] = value.split(" ");
  return /authorization$/i.test(name) && rest.length ? `${scheme} ${secret(rest.join(" "))}` : secret(value);
}

/** What a walk does with a secret's value, with any other text, and with the file of a form post's body. */
interface Visit {
  secret: (v: string, name: string) => string;
  text: (s: string) => string;
  drop: (file: string) => void;
}

/** A trace's event or a HAR's entry, again: each secret place through `on.secret`, each other string through `on.text`. */
function walk(v: unknown, on: Visit, key = ""): unknown {
  if (typeof v == "string") return on.text(v);
  if (Array.isArray(v)) return v.map((x) => walk(x, on, key));
  if (!isRec(v)) return v;
  const name = typeof v.name == "string" ? v.name : null;
  if (name != null && typeof v.value == "string" && (key == "cookies" || SECRET_NAME.test(name) || SECRET_PARAM_NAME.test(name)))
    return { ...v, value: key == "cookies" ? on.secret(v.value, name) : headerValue(name, v.value, (x) => on.secret(x, name)) };
  if (key == "postData" && FORM.test(String(v.mimeType))) {
    if (typeof v._file == "string") on.drop(v._file);
    const params = Array.isArray(v.params) ? v.params : [];
    return { mimeType: v.mimeType, text: GONE, params: params.map((p) => ({ name: isRec(p) ? p.name : "", value: GONE })) };
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, on, k)]));
}

/** Each value as text holds it: as it is, in an address, and in JSON. The longest first. */
const needlesOf = (values: readonly string[]) =>
  [...new Set(values.filter(Boolean).flatMap((v) => [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]))].sort(
    (a, b) => b.length - a.length
  );

const scrub = (s: string, needles: readonly string[]) => needles.reduce((t, n) => (t.includes(n) ? t.split(n).join(GONE) : t), s);

/**
 * Takes the secrets out of an unzipped Playwright trace in `dir`, in place: its events and requests, its bodies, and
 * the screenshots of a page that showed one. Gives its requests (HAR entries), and adds what it held to the round's.
 */
function redactTrace(dir: string, { secrets, held, seen }: Evidence): Rec[] {
  const logs = readdirSync(dir).filter((f) => /\.(?:trace|network)$/.test(f));
  const lines = logs.map((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean));
  const events = lines.map((ls) => ls.map((l) => JSON.parse(l) as Rec));
  // First what is secret: a value under 8 characters is no secret (a cookie's "1"), and would take too much with it.
  const note = (into: Set<string>) => (v: string) => {
    if (v.length >= 8) into.add(v);
    return v;
  };
  const inAddress = (s: string) => {
    for (const re of [SECRET_PARAM, SHARE_TOKEN]) for (const m of s.matchAll(re)) if (m[2] != "<masked>") note(seen)(m[2]!);
    return s;
  };
  const secret = (v: string, name: string) => note(SECRET_PARAM_NAME.test(name) ? seen : held)(v);
  for (const e of events.flat()) walk(e, { secret, text: inAddress, drop: () => {} });
  const needles = needlesOf([...secrets, ...held, ...seen]);
  // A page whose snapshot holds a token or a share link showed it, and a screenshot's pixels can't be redacted.
  // A pass or a code in its address is not on the page: every page's snapshot holds its address.
  const showed = new Set<unknown>();
  const all = events.flat();
  lines.flat().forEach((l, i) => {
    const e = all[i]!;
    if (e.type == "frame-snapshot" && isRec(e.snapshot) && (l.search(SHARE_TOKEN) >= 0 || [...held].some((v) => l.includes(v))))
      showed.add(e.snapshot.pageId);
  });
  const dropped = new Set<string>();
  const redact: Visit = { secret: () => GONE, text: (s) => scrub(maskLiveUrl(s), needles), drop: (f) => dropped.add(f) };
  const entries: Rec[] = [];
  logs.forEach((f, i) => {
    const out: string[] = [];
    for (const e of events[i]!) {
      if (e.type == "screencast-frame" && showed.has(e.pageId)) {
        dropped.add(String(e.file));
        continue;
      }
      const r = walk(e, redact) as Rec;
      if (r.type == "resource-snapshot" && isRec(r.snapshot)) entries.push(r.snapshot);
      out.push(JSON.stringify(r));
    }
    writeFileSync(join(dir, f), `${out.join("\n")}\n`);
  });
  for (const f of dropped) if (/^(?:resources|screencast)\/[^/]+$/.test(f)) rmSync(join(dir, f), { force: true });
  // A body is bytes: each value as its bytes, so that no other byte changes.
  const bodies = join(dir, "resources");
  const bytes = needles.map((n) => Buffer.from(n).toString("latin1"));
  for (const f of existsSync(bodies) ? readdirSync(bodies).filter((f) => !BINARY.test(f)) : []) {
    const was = readFileSync(join(bodies, f), "latin1");
    const now = scrub(maskLiveUrl(was), bytes);
    if (now != was) writeFileSync(join(bodies, f), now, "latin1");
  }
  return entries;
}

/** A trace's requests as a HAR 1.2 file: its pages are the trace's. */
const harOf = (entries: Rec[]) => ({
  log: {
    version: "1.2",
    creator: { name: "bun erga live, from a Playwright trace", version: "1" },
    pages: [...new Set(entries.map((e) => e.pageref).filter((p) => typeof p == "string"))].map((id) => ({
      id,
      title: id,
      startedDateTime: entries.find((e) => e.pageref == id)!.startedDateTime,
      pageTimings: {},
    })),
    entries,
  },
});

/** A page's frames, and all its requests with no answer yet (the check's line names the oldest of 5 s or more) and its failed ones. */
function pageLines(page: Page, now = Date.now()): string[] {
  const t = traceOf(page);
  return [
    `page ${maskLiveUrl(page.url())}`,
    ...page
      .frames()
      .slice(1)
      .map((f) => `  frame ${maskLiveUrl(f.url())}`),
    ...(t?.pendingDoc ? [`  document with no answer for ${now - t.pendingDoc.at} ms: ${t.pendingDoc.url}`] : []),
    ...[...(t?.waiting?.values() ?? [])].sort((a, b) => a.at - b.at).map((w) => `  no answer for ${now - w.at} ms: ${w.url}`),
    ...(t?.lost ?? []).map((u) => `  connection lost: ${u}`),
    ...(t?.reqFailed ?? []).map((f) => `  failed ${f.type} ${f.url}: ${f.err}`),
    ...(t?.pageErrors ?? []).map((e) => `  page error: ${e}`),
  ];
}

/** A browser profile with a trace, of the check that made it; `busy` puts its trace's writes one after the other. */
interface Traced {
  ctx: BrowserContext;
  close: () => Promise<void>;
  busy: Promise<unknown>;
  /** A check kept its trace: the next one kept holds what came after. */
  kept?: true;
}
/** A running check: the profiles it made, and the check it runs in. */
interface Scope {
  own: Traced[];
  outer: Scope | undefined;
}
const scopes = new AsyncLocalStorage<Scope>();

/** A new profile of `browser`, in a check (checked): it records a trace, and its close() waits for the check's verdict. */
export async function tracedContext(browser: Browser, options: BrowserContextOptions): Promise<BrowserContext> {
  const scope = scopes.getStore();
  if (!scope) throw new Error("A traced profile is made in a check (checked): its trace ends with that check.");
  const ctx = await browser.newContext(options);
  await ctx.tracing.start({ screenshots: true, snapshots: true });
  scope.own.push({ ctx, close: ctx.close.bind(ctx), busy: Promise.resolve() });
  ctx.close = async () => {};
  return ctx;
}

async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

async function sh(cmd: string[], cwd?: string): Promise<void> {
  const p = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  if (await p.exited) throw new Error(`${cmd[0]}: ${(await new Response(p.stderr).text()).trim()}`);
}

/** Ends a profile's trace (its own check's), or its trace so far (another's), and keeps it redacted as `stem`.zip and .har. */
async function keepTrace(t: Traced, own: boolean, stem: string, ev: Evidence): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "erga-live-"));
  try {
    const raw = join(tmp, "raw.zip");
    const { tracing } = t.ctx;
    await within(30_000, own ? tracing.stop({ path: raw }) : tracing.stopChunk({ path: raw }).then(() => tracing.startChunk()));
    await sh(["unzip", "-q", raw, "-d", join(tmp, "trace")]);
    writeFileSync(`${stem}.har`, JSON.stringify(harOf(redactTrace(join(tmp, "trace"), ev))));
    rmSync(`${stem}.zip`, { force: true });
    await sh(["zip", "-q", "-r", `${stem}.zip`, "."], join(tmp, "trace"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Keeps a failed check's whole line and its profiles' traces: what its FAIL line says of them. */
async function keep(ev: Evidence, scope: Scope, name: string, whole: string): Promise<string> {
  try {
    mkdirSync(ev.folder, { recursive: true });
    const base = name.replace(/[^\w.-]+/g, "-");
    const [files, text] = [[`${base}.txt`], [whole]];
    // Its own profiles, and each profile of the checks it runs in that has a page open: it may have driven one.
    const profiles = [...scope.own];
    for (let at = scope.outer; at; at = at.outer) profiles.push(...at.own.filter((t) => t.ctx.pages().length));
    for (const [i, t] of profiles.entries()) {
      const stem = i ? `${base}-${i + 1}` : base;
      const own = scope.own.includes(t);
      const whose = own ? "a profile of this check" : "a profile of more checks";
      text.push("", `${stem}.zip, ${stem}.har: ${whose}${t.kept ? ", since its last kept trace" : ""}`);
      text.push(...t.ctx.pages().flatMap((p) => pageLines(p)));
      const kept = (t.busy = t.busy.then(() => keepTrace(t, own, join(ev.folder, stem), ev)));
      await kept.then(
        () => {
          t.kept = true;
          files.push(`${stem}.zip`, `${stem}.har`);
        },
        (e) => text.push(`  no trace kept: ${short(e)}`)
      );
      t.busy = kept.catch(() => {});
    }
    const needles = needlesOf([...ev.secrets, ...ev.held, ...ev.seen]);
    writeFileSync(join(ev.folder, `${base}.txt`), `${scrub(maskLiveUrl(text.join("\n")), needles)}\n`);
    return `kept in ${ev.folder}: ${files.join(", ")}`;
  } catch (e) {
    return `nothing kept: ${short(e)}`;
  }
}

/** Runs one check's body. A failed one keeps its evidence, and its line names the files; then its profiles close. */
export async function checked(ev: Evidence, name: string, title: string, body: () => Promise<Ok>): Promise<Ok> {
  const scope: Scope = { own: [], outer: scopes.getStore() };
  return scopes.run(scope, async () => {
    let r: Ok;
    let whole: string;
    try {
      r = await withCheckNotes(body);
      whole = r.note;
    } catch (e) {
      r = fail(short(e));
      whole = e instanceof Error ? e.message : String(e);
    }
    if (r.ok === false) r = fail(`${r.note}; ${await keep(ev, scope, name, `${title}\n${whole}`)}`);
    await Promise.all(scope.own.map((t) => t.busy.then(t.close).catch(() => {})));
    return r;
  });
}

/**
 * A round's evidence folder in `dir` (.erga/live), by its time (2026-12-13T19:00) and host. Removes the rounds'
 * folders (<UTC>-<host>) that are older than 7 days, by the time in their names.
 */
export function evidenceOf(dir: string, stamp: string, host: string, secrets: readonly string[]): Evidence {
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d)(\d\d)Z-/.exec(n);
    if (m && Date.parse(`${m[1]}:${m[2]}Z`) < Date.now() - 7 * 86_400_000) rmSync(join(dir, n), { recursive: true, force: true });
  }
  return { folder: join(dir, `${stamp.replace(":", "")}Z-${host}`), secrets, held: new Set(), seen: new Set() };
}
