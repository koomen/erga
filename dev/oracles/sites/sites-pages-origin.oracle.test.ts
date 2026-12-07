// Erga Sites Oracle 1: Edit Keys & Pages-Origin Isolation / Cookie / Pass Auth.
// Owns: server/documents/edit-key.ts, server/documents/pages-origin.ts.

import { Arbitrary, Schema } from "effect";
import { editKey, KEY_SECONDS, keyWho, readEditKey } from "../../../server/documents/edit-key.ts";
import {
  BOOT_TTL,
  clearPassCookies,
  COOKIE_TTL,
  FILE,
  isCrossSitePages,
  isPagesSite,
  isSameSite,
  isSecureOrigin,
  isSharedPagesHost,
  pagesCookieToken,
  pagesHost,
  pagesOrigin,
  pagesPath,
  pagesRoutes,
  pagesToken,
  passCookieName,
  passSetCookie,
  readPagesBoot,
  readPagesCookie,
  tabAddress,
  workerFor,
  workerHere,
} from "../../../server/documents/pages-origin.ts";
import { respond } from "../../../server/http.ts";
import type { Platform } from "../../../server/platform.ts";
import { pageToken } from "../../../server/sites/llm-token.ts";
import { PAGE_HEADER, PASS_HEADER } from "../../../shared/offline.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import {
  toyClearPassCookies,
  toyEditKey,
  toyIsCrossSitePages,
  toyIsPagesSite,
  toyIsSameSite,
  toyIsSecureOrigin,
  toyIsSharedPagesHost,
  toyKeyWho,
  toyPagesHost,
  toyPagesOrigin,
  toyPagesPath,
  toyPagesToken,
  toyPassCookieName,
  toyPassSetCookie,
  toyReadEditKey,
  toyReadPagesToken,
  toyTabAddress,
  toyWorkerFor,
  toyWorkerHere,
  type ToyPagesPlatform,
} from "./toy.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const NOW_T = 1_800_000_000_000;

// ============================================================================
// Oracle 1: Edit Key Forge / Expiry / Scope Isolation (`edit-key.ts`)
// ============================================================================

const EditKeyPlanSchema = Schema.Struct({
  owner: Schema.Literals(["Ada", "koomen", "bo-1", "-home"]),
  id: Schema.Literals(["abcd1234", "efgh5678", "0000aaaa"]),
  otherId: Schema.Literals(["abcd1234", "zzzz9999"]),
  login: Schema.Literals(["Ada", "bob", "cy-2"]),
  name: Schema.Literals(["Ada L.", "Bob", ""]),
  avatar: Schema.NullOr(Schema.Literals(["https://img.example.com/a.png", ""])),
  admin: Schema.Boolean,
  via: Schema.NullOr(Schema.Literals(["their agent", "view_page", ""])),
  secret: Schema.Literals(["secret-a", "secret-b"]),
  checkSecret: Schema.Literals(["secret-a", "secret-b"]),
  dtMs: Schema.Literals([-1000, 0, KEY_SECONDS * 1000 - 1, KEY_SECONDS * 1000, KEY_SECONDS * 1000 + 5000]),
  tamper: Schema.Literals(["none", "flipSig", "truncateSig", "extraDot", "swapToPagesBoot", "swapToPagesCookie", "swapToLlm"]),
});
type EditKeyPlan = Schema.Schema.Type<typeof EditKeyPlanSchema>;

interface EditKeyObs {
  readonly expires: number;
  readonly opened: { login: string; name: string; avatar?: string; admin?: boolean; via?: string } | null;
  readonly hasViaKey: boolean;
  readonly hasAvatarKey: boolean;
  readonly crossDoc: boolean;
  readonly who: { login: string; admin?: boolean; onlyDoc?: string; via?: string } | null;
}

const ek = (o: Partial<EditKeyPlan> = {}): EditKeyPlan => ({
  owner: "Ada",
  id: "abcd1234",
  otherId: "zzzz9999",
  login: "Ada",
  name: "Ada L.",
  avatar: null,
  admin: false,
  via: null,
  secret: "secret-a",
  checkSecret: "secret-a",
  dtMs: 0,
  tamper: "none",
  ...o,
});

defineOracle<EditKeyPlan, EditKeyPlan, EditKeyObs>({
  id: "sites.edit-key",
  owns: ["server/documents/edit-key.ts"],
  law: {
    id: "edit-key-integrity",
    statement:
      "editKey binds to one (owner, id) and person with exact KEY_SECONDS expiry; readEditKey rejects wrong secret, cross-doc replay, expired keys, tampered/truncated signatures, and tokens of other purposes; keyWho always scopes to onlyDoc.",
    authority: "server/documents/edit-key.ts",
  },
  arbitrary: Arbitrary.schema(EditKeyPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("valid-admin-via-before-expiry", () =>
        ek({ avatar: "https://img.example.com/a.png", admin: true, via: "their agent", dtMs: KEY_SECONDS * 1000 - 1 })
      ),
      con("empty-via-and-avatar-omitted", () => ek({ login: "bob", name: "Bob", avatar: "", via: "" })),
      con("expired-at-exact-boundary", () => ek({ login: "bob", name: "Bob", dtMs: KEY_SECONDS * 1000 })),
      con("truncated-sig-rejected", () => ek({ owner: "koomen", id: "efgh5678", admin: true, tamper: "truncateSig" })),
      con("pages-boot-cannot-forge-edit-key", () => ek({ tamper: "swapToPagesBoot" })),
      con("llm-token-cannot-forge-edit-key", () => ek({ tamper: "swapToLlm" })),
    ],
  },
  model: (p) => {
    const person = {
      login: p.login,
      name: p.name,
      ...(p.avatar !== null ? { avatar: p.avatar } : {}),
      admin: p.admin,
      ...(p.via !== null ? { via: p.via } : {}),
    };
    const { key, expires } = toyEditKey(p.secret, p.owner, p.id, person, NOW_T);
    const shouldOpen = p.tamper === "none" && p.secret === p.checkSecret && p.dtMs < KEY_SECONDS * 1000;
    const opened = shouldOpen ? toyReadEditKey(p.checkSecret, key, p.owner.toUpperCase(), p.id, NOW_T + p.dtMs) : null;
    const crossDoc = p.secret === p.checkSecret && p.otherId === p.id;
    return {
      expires,
      opened,
      hasViaKey: !!opened && "via" in opened,
      hasAvatarKey: !!opened && "avatar" in opened,
      crossDoc,
      who: opened ? toyKeyWho(opened, p.id) : null,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const person = {
          login: p.login,
          name: p.name,
          ...(p.avatar !== null ? { avatar: p.avatar } : {}),
          admin: p.admin,
          ...(p.via !== null ? { via: p.via } : {}),
        };
        const { key, expires } = await editKey(p.secret, p.owner, p.id, person, NOW_T);
        let candidate = key;
        if (p.tamper === "flipSig") candidate = key.slice(0, -1) + (key.endsWith("A") ? "B" : "A");
        else if (p.tamper === "truncateSig") candidate = key.slice(0, -6);
        else if (p.tamper === "extraDot") candidate = `${key}.extra`;
        else if (p.tamper === "swapToPagesBoot")
          candidate = await pagesToken(p.secret, p.owner, p.id, "https://app.example.com", `/${p.owner}/doc`, NOW_T, { edit: true });
        else if (p.tamper === "swapToPagesCookie")
          candidate = await pagesCookieToken(p.secret, p.owner, p.id, "https://app.example.com", `/${p.owner}/doc`, NOW_T, { edit: true });
        else if (p.tamper === "swapToLlm") candidate = await pageToken(p.secret, p.id, NOW_T);

        const opened = await readEditKey(p.checkSecret, candidate, p.owner.toUpperCase(), p.id, NOW_T + p.dtMs);
        const crossDoc = (await readEditKey(p.checkSecret, key, p.owner, p.otherId, NOW_T)) !== null;
        observe("edit-key", {
          expires,
          opened,
          hasViaKey: !!opened && "via" in opened,
          hasAvatarKey: !!opened && "avatar" in opened,
          crossDoc,
          who: opened ? keyWho(opened, p.id) : null,
        } satisfies EditKeyObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      async drive(p, observe) {
        const person = {
          login: p.login,
          name: p.name,
          ...(p.avatar !== null ? { avatar: p.avatar } : {}),
          admin: p.admin,
          ...(p.via !== null ? { via: p.via } : {}),
        };
        const { key, expires } = toyEditKey(p.secret, p.owner, p.id, person, NOW_T);
        let candidate = key;
        if (p.tamper === "flipSig") candidate = key.slice(0, -1) + (key.endsWith("A") ? "B" : "A");
        else if (p.tamper === "truncateSig") candidate = key.slice(0, -6);
        else if (p.tamper === "extraDot") candidate = `${key}.extra`;
        else if (p.tamper === "swapToPagesBoot")
          candidate = toyPagesToken("boot", p.secret, p.owner, p.id, "https://app.example.com", `/${p.owner}/doc`, NOW_T, { edit: true });
        else if (p.tamper === "swapToPagesCookie")
          candidate = toyPagesToken("cookie", p.secret, p.owner, p.id, "https://app.example.com", `/${p.owner}/doc`, NOW_T, { edit: true });
        else if (p.tamper === "swapToLlm") candidate = await pageToken(p.secret, p.id, NOW_T);

        const opened = toyReadEditKey(p.checkSecret, candidate, p.owner.toUpperCase(), p.id, NOW_T + p.dtMs);
        const crossDoc = toyReadEditKey(p.checkSecret, key, p.owner, p.otherId, NOW_T) !== null;
        observe("edit-key", {
          expires,
          opened,
          hasViaKey: !!opened && "via" in opened,
          hasAvatarKey: !!opened && "avatar" in opened,
          crossDoc,
          who: opened ? toyKeyWho(opened, p.id) : null,
        } satisfies EditKeyObs);
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const obs = trace[0]!.value as EditKeyObs;
    return differs("edit-key-integrity", "edit-key", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 2: Pages-Origin Isolation, Cookies & Tab Redirect (`pages-origin.ts`)
// ============================================================================

const PagesIsoPlanSchema = Schema.Struct({
  urlStr: Schema.Literals([
    "https://abcd1234-ada.pages.example.com/ada/notes/index.html?erga-pass=sec&erga-edit&x=1",
    "https://abcd1234-ada.pages.example.com/ada/notes/index.html?%65rga-pass=sec&erga%2dedit=1&erga%2dflag&%ZZ=1&k=v",
    "https://abcd1234-ada.pages.example.com:8443//evil.example/phish?erga-pass=sec",
    "https://abcd1234-ada.sub.app.example.com/ada/notes/style.css",
    "http://abcd1234-ada.localhost:8787/_home/index.html?erga-pass=sec&a=1",
    "http://localhost:8787/ada/notes/index.html",
    "http://abcd1234-ada.internal:8787/ada/notes/index.html",
    "https://shared.example.com/ada/notes/index.html?erga-pass=sec",
    "https://abcd1234-ada.shared.example.com/ada/notes/index.html",
    "https://app.example.com/ada/notes/index.html",
    "https://badlabel.pages.example.com/ada/notes/index.html",
  ]),
  shell: Schema.Literals(["https://app.example.com", "http://app.example.com", "http://localhost:8787", "not-a-url"]),
  pagesDomain: Schema.Literals(["pages.example.com", "sub.app.example.com", "localhost", "internal", "shared.example.com"]),
  pagesShared: Schema.NullOr(Schema.Literals(["shared.example.com", "abcd1234-ada.shared.example.com"])),
  app: Schema.NullOr(Schema.Literals(["app.example.com", "shared.example.com", "www.pages.example.com"])),
  handOff: Schema.Boolean,
  owner: Schema.Literals(["Ada", "-home", "bob"]),
  method: Schema.Literals(["GET", "POST", "HEAD"]),
  dest: Schema.NullOr(Schema.Literals(["document", "iframe", "empty", "script"])),
  cookieHeader: Schema.Literals([
    "",
    "malformed; =noname; __Host-erga-p-abcd1234=a; __Host-erga-p-efgh5678=b; __Host-erga-p-BAD!=c; other=d",
    "erga-p-abcd1234=a; erga-pass=b",
  ]),
});
type PagesIsoPlan = Schema.Schema.Type<typeof PagesIsoPlanSchema>;

interface PagesIsoObs {
  readonly isPages: boolean;
  readonly isShared: boolean;
  readonly isSecure: boolean;
  readonly sameSite: boolean;
  readonly crossSite: boolean;
  readonly workerHere: boolean;
  readonly workerFor: boolean;
  readonly originForDoc: string;
  readonly hostDoc: { owner: string; id: string } | null;
  readonly pathParsed: { prefix: string; rest: string } | null;
  readonly cookieName: string;
  readonly setCookie: string;
  readonly clearCookies: string[];
  readonly tabTo: string | null;
}

function makeFakePagesPlatform(p: ToyPagesPlatform): Platform {
  return {
    pagesDomain: () => p.pagesDomain,
    pagesShared: () => p.pagesShared,
    deploy: { app: p.app, domains: [], version: "v" },
    signIn: p.handOff ? { mode: "gate", at: "front" } : { mode: "oauth" },
  } as unknown as Platform;
}

function evalToyPagesIso(p: PagesIsoPlan): PagesIsoObs {
  const url = new URL(p.urlStr);
  const tp: ToyPagesPlatform = { pagesDomain: p.pagesDomain, pagesShared: p.pagesShared, app: p.app, handOff: p.handOff };
  const shared = toyIsSharedPagesHost(url, tp);
  const wFor = (() => {
    try {
      new URL(p.shell);
      return toyWorkerFor(url, p.shell, tp);
    } catch {
      return false;
    }
  })();
  return {
    isPages: toyIsPagesSite(url, tp),
    isShared: shared,
    isSecure: toyIsSecureOrigin(url),
    sameSite: toyIsSameSite(url, p.shell),
    crossSite: toyIsCrossSitePages(url, tp),
    workerHere: toyWorkerHere(url, tp),
    workerFor: wFor,
    originForDoc: toyPagesOrigin(p.owner, "abcd1234", url, tp),
    hostDoc: toyPagesHost(url, tp),
    pathParsed: toyPagesPath(url.pathname, p.owner),
    cookieName: toyPassCookieName(url, "abcd1234", shared),
    setCookie: toyPassSetCookie(url, p.shell, "abcd1234", shared, "tok"),
    clearCookies: toyClearPassCookies(p.cookieHeader || null, url, tp),
    tabTo: toyTabAddress(p.method, p.dest, url, tp),
  };
}

const iso = (o: Partial<PagesIsoPlan> = {}): PagesIsoPlan => ({
  urlStr: "https://abcd1234-ada.pages.example.com/ada/notes/index.html?erga-pass=sec&erga-edit&x=1",
  shell: "https://app.example.com",
  pagesDomain: "pages.example.com",
  pagesShared: null,
  app: "app.example.com",
  handOff: false,
  owner: "Ada",
  method: "GET",
  dest: "document",
  cookieHeader: "",
  ...o,
});

defineOracle<PagesIsoPlan, PagesIsoPlan, PagesIsoObs>({
  id: "sites.pages-origin-isolation",
  owns: ["server/documents/pages-origin.ts"],
  law: {
    id: "pages-origin-isolation",
    statement:
      "Origin classification, schemeful isSameSite, cookie naming/attributes (__Host-, SameSite, Partitioned), /erga-clear cookie clearing, and tabAddress (stripping raw and percent-encoded erga-* params without open-redirect or redirect loops) match the security model.",
    authority: "server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(PagesIsoPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("percent-encoded-erga-pass-and-flag-stripped-by-tabAddress", () =>
        iso({ urlStr: "https://abcd1234-ada.pages.example.com/ada/notes/index.html?%65rga-pass=sec&erga%2dedit=1&erga%2dflag&%ZZ=1&k=v" })
      ),
      con("schemeful-same-site-rejects-http-shell-for-https-pages", () =>
        iso({
          urlStr: "https://abcd1234-ada.sub.app.example.com/ada/notes/style.css",
          shell: "http://app.example.com",
          pagesDomain: "sub.app.example.com",
        })
      ),
      con("exact-localhost-is-secure-and-same-site", () =>
        iso({ urlStr: "http://localhost:8787/ada/notes/index.html", shell: "http://localhost:8787", pagesDomain: "localhost", app: null })
      ),
      con("double-slash-path-and-port-never-open-redirects", () =>
        iso({ urlStr: "https://abcd1234-ada.pages.example.com:8443//evil.example/phish?erga-pass=sec" })
      ),
      con("shared-host-with-pages-label-returns-null-pagesHost", () =>
        iso({
          urlStr: "https://abcd1234-ada.shared.example.com/ada/notes/index.html",
          pagesDomain: "shared.example.com",
          pagesShared: "abcd1234-ada.shared.example.com",
          cookieHeader: "malformed; =noname; __Host-erga-p-abcd1234=a; __Host-erga-p-efgh5678=b; __Host-erga-p-BAD!=c; other=d",
        })
      ),
      con("localhost-subdomains-are-cross-site-and-partitioned", () =>
        iso({
          urlStr: "http://abcd1234-ada.localhost:8787/_home/index.html?erga-pass=sec&a=1",
          shell: "http://localhost:8787",
          pagesDomain: "localhost",
          app: null,
          owner: "-home",
        })
      ),
      con("app-on-pages-origin-prevents-tab-loop", () => iso({ app: "www.pages.example.com", handOff: true })),
    ],
  },
  model: (p) => evalToyPagesIso(p),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p, observe) {
        const url = new URL(p.urlStr);
        const tp: ToyPagesPlatform = { pagesDomain: p.pagesDomain, pagesShared: p.pagesShared, app: p.app, handOff: p.handOff };
        const plat = makeFakePagesPlatform(tp);
        const req = new Request(p.urlStr, {
          method: p.method,
          headers: {
            ...(p.dest ? { "sec-fetch-dest": p.dest } : {}),
            ...(p.cookieHeader ? { cookie: p.cookieHeader } : {}),
          },
        });
        const shared = isSharedPagesHost(url, plat);
        const wFor = (() => {
          try {
            new URL(p.shell);
            return workerFor(url, p.shell, plat);
          } catch {
            return false;
          }
        })();
        observe("iso", {
          isPages: isPagesSite(url, plat),
          isShared: shared,
          isSecure: isSecureOrigin(url),
          sameSite: isSameSite(url, p.shell),
          crossSite: isCrossSitePages(url, plat),
          workerHere: workerHere(url, plat),
          workerFor: wFor,
          originForDoc: pagesOrigin(p.owner, "abcd1234", url, plat),
          hostDoc: pagesHost(url, plat),
          pathParsed: pagesPath(url.pathname, p.owner),
          cookieName: passCookieName(url, "abcd1234", shared),
          setCookie: passSetCookie(url, p.shell, "abcd1234", shared, "tok"),
          clearCookies: clearPassCookies(req, url, plat),
          tabTo: tabAddress(req, url, plat),
        } satisfies PagesIsoObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("iso", evalToyPagesIso(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(p, trace, expected) {
    const obs = trace[0]!.value as PagesIsoObs;
    if (obs.tabTo) {
      if (obs.tabTo.includes("erga-pass") || obs.tabTo.includes("%65rga-pass") || obs.tabTo.includes("erga%2d"))
        return violation("pages-origin-isolation", "tabAddress", `tabAddress leaked erga-* param: ${obs.tabTo}`, {
          actual: obs.tabTo,
          expected: expected.tabTo,
        });
      if (p.app && new URL(obs.tabTo).hostname !== p.app)
        return violation("pages-origin-isolation", "tabAddress", `tabAddress redirected off app host: ${obs.tabTo}`, {
          actual: obs.tabTo,
          expected: expected.tabTo,
        });
    }
    if (obs.setCookie.includes("SameSite=None") && !obs.setCookie.includes("; Secure"))
      return violation("pages-origin-isolation", "setCookie", "SameSite=None requires Secure", {
        actual: obs.setCookie,
        expected: expected.setCookie,
      });
    return differs("pages-origin-isolation", "iso", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 3: Pages Pass Token Claims Differential (`pages-origin.ts`)
// ============================================================================

const PassTokenPlanSchema = Schema.Struct({
  kind: Schema.Literals(["boot", "cookie"]),
  shell: Schema.Literals(["https://app.example.com", "http://localhost:8787", "ftp://evil.example.com", "https://app.example.com/path"]),
  address: Schema.Literals(["/ada/notes", "/_home", "relative/bad"]),
  edit: Schema.Boolean,
  shares: Schema.Literals([0, 4]),
  login: Schema.NullOr(Schema.Literals(["bea", "cy"])),
  ttl: Schema.NullOr(Schema.Literals([30, 120])),
  dtMs: Schema.Literals([0, 29_000, 31_000, BOOT_TTL * 1000, COOKIE_TTL * 1000]),
  crossRead: Schema.Boolean,
});
type PassTokenPlan = Schema.Schema.Type<typeof PassTokenPlanSchema>;

interface PassTokenObs {
  readonly claims: unknown;
  readonly hasEditKey: boolean;
  readonly hasLoginKey: boolean;
  readonly loginHiddenInPayload: boolean;
  readonly badSealedPersonRejected: boolean;
}

defineOracle<PassTokenPlan, PassTokenPlan, PassTokenObs>({
  id: "sites.pages-pass-tokens",
  owns: ["server/documents/pages-origin.ts"],
  law: {
    id: "pages-pass-token-claims",
    statement:
      "pagesToken and pagesCookieToken preserve edit/shares/login claims with strict boot-vs-cookie purpose separation, exact TTL/bucketing expiry, http(s)-only shell validation, leading-slash address check, and AES-GCM login sealing.",
    authority: "server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(PassTokenPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("boot-custom-ttl-30s-valid-and-http-shell", () => ({
        kind: "boot",
        shell: "http://localhost:8787",
        address: "/ada/notes",
        edit: true,
        shares: 4,
        login: "bea",
        ttl: 30,
        dtMs: 29_000,
        crossRead: false,
      })),
      con("boot-custom-ttl-30s-expired", () => ({
        kind: "boot",
        shell: "https://app.example.com",
        address: "/ada/notes",
        edit: false,
        shares: 0,
        login: null,
        ttl: 30,
        dtMs: 31_000,
        crossRead: false,
      })),
      con("cookie-custom-ttl-30s-expired", () => ({
        kind: "cookie",
        shell: "https://app.example.com",
        address: "/_home",
        edit: true,
        shares: 0,
        login: "cy",
        ttl: 30,
        dtMs: 31_000,
        crossRead: false,
      })),
      con("relative-address-and-ftp-shell-rejected", () => ({
        kind: "boot",
        shell: "ftp://evil.example.com",
        address: "relative/bad",
        edit: false,
        shares: 0,
        login: "bea",
        ttl: null,
        dtMs: 0,
        crossRead: false,
      })),
      con("cross-purpose-boot-vs-cookie-rejected", () => ({
        kind: "boot",
        shell: "https://app.example.com",
        address: "/ada/notes",
        edit: true,
        shares: 4,
        login: "bea",
        ttl: null,
        dtMs: 0,
        crossRead: true,
      })),
    ],
  },
  model: (p) => {
    const secret = "pass-token-secret";
    const opts = {
      ...(p.edit ? { edit: true } : {}),
      ...(p.shares ? { shares: p.shares } : {}),
      ...(p.login ? { login: p.login } : {}),
      ...(p.ttl !== null ? { ttl: p.ttl } : {}),
    };
    const tok = toyPagesToken(p.kind, secret, "Ada", "abcd1234", p.shell, p.address, NOW_T, opts);
    const readKind = p.crossRead ? (p.kind === "boot" ? "cookie" : "boot") : p.kind;
    const claims = toyReadPagesToken(readKind, secret, tok, "ada", "abcd1234", NOW_T + p.dtMs);
    return {
      claims,
      hasEditKey: !!claims && "edit" in claims,
      hasLoginKey: !!claims && "login" in claims,
      loginHiddenInPayload: true,
      badSealedPersonRejected: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const secret = "pass-token-secret";
        const opts = {
          ...(p.edit ? { edit: true } : {}),
          ...(p.shares ? { shares: p.shares } : {}),
          ...(p.login ? { login: p.login } : {}),
          ...(p.ttl !== null ? { ttl: p.ttl } : {}),
        };
        const tok =
          p.kind === "boot"
            ? await pagesToken(secret, "Ada", "abcd1234", p.shell, p.address, NOW_T, opts)
            : await pagesCookieToken(secret, "Ada", "abcd1234", p.shell, p.address, NOW_T, opts);
        const rawClaims = Buffer.from(tok.split(".")[0]!, "base64url").toString("utf8");
        const loginHiddenInPayload = !p.login || !rawClaims.includes(p.login);
        const readKind = p.crossRead ? (p.kind === "boot" ? "cookie" : "boot") : p.kind;
        const claims =
          readKind === "boot"
            ? await readPagesBoot(secret, tok, "ada", "abcd1234", NOW_T + p.dtMs)
            : await readPagesCookie(secret, tok, "ada", "abcd1234", NOW_T + p.dtMs);

        // Tampered sealed person `u` with 3 dot-separated parts or wrong secret must reject
        const otherTok = await pagesToken("other-secret", "ada", "abcd1234", "https://app.example.com", "/ada/notes", NOW_T, {
          login: "bea",
        });
        const badSealedPersonRejected = (await readPagesBoot(secret, otherTok, "ada", "abcd1234", NOW_T)) === null;

        observe("pass", {
          claims,
          hasEditKey: !!claims && "edit" in claims,
          hasLoginKey: !!claims && "login" in claims,
          loginHiddenInPayload,
          badSealedPersonRejected,
        } satisfies PassTokenObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        const secret = "pass-token-secret";
        const opts = {
          ...(p.edit ? { edit: true } : {}),
          ...(p.shares ? { shares: p.shares } : {}),
          ...(p.login ? { login: p.login } : {}),
          ...(p.ttl !== null ? { ttl: p.ttl } : {}),
        };
        const tok = toyPagesToken(p.kind, secret, "Ada", "abcd1234", p.shell, p.address, NOW_T, opts);
        const readKind = p.crossRead ? (p.kind === "boot" ? "cookie" : "boot") : p.kind;
        const claims = toyReadPagesToken(readKind, secret, tok, "ada", "abcd1234", NOW_T + p.dtMs);
        observe("pass", {
          claims,
          hasEditKey: !!claims && "edit" in claims,
          hasLoginKey: !!claims && "login" in claims,
          loginHiddenInPayload: true,
          badSealedPersonRejected: true,
        } satisfies PassTokenObs);
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const o = trace[0]!.value as PassTokenObs;
    if (!o.loginHiddenInPayload) return violation("pages-pass-token-claims", "seal", "login leaked in claims", { actual: o, expected });
    if (!o.badSealedPersonRejected)
      return violation("pages-pass-token-claims", "secret", "wrong-secret token opened", { actual: o, expected });
    return differs("pages-pass-token-claims", "pass", o, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 4: `pagesRoutes` Frame Auth, Revocation & Headers (`pages-origin.ts`)
// ============================================================================

const PagesAuthPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "bootValidHtml",
    "bootWrongDest",
    "bootCookieCrossPurpose",
    "bootExpired",
    "cookieValidSubresource",
    "cookieCrossSiteSubresource",
    "cookieTossingDuplicate",
    "cookieRemovedUser",
    "cookieShareRevoked403",
    "missingPage404",
    "missingAsset404",
    "docRedirect302Boot",
    "notModified304",
    "wrongRouteOwner404",
    "postMethod404",
    "badPath404",
    "pageHeaderFetch",
    "passHeaderValidSubresource",
    "passHeaderCrossSiteRejected",
  ]),
  edit: Schema.Boolean,
  shared: Schema.Boolean,
  shares: Schema.Literals([0, 3]),
  login: Schema.NullOr(Schema.Literals(["bea", "cy"])),
});
type PagesAuthPlan = Schema.Schema.Type<typeof PagesAuthPlanSchema>;

interface PagesAuthObs {
  readonly status: number;
  readonly cacheControl: string | null;
  readonly hasSetCookie: boolean;
  readonly csp: string | null;
  readonly referrerPolicy: string | null;
  readonly hasRefusedPostMessage: boolean;
  readonly hasReader: boolean;
  readonly readerEditor: boolean;
  readonly forwardedNoCookie: boolean;
  readonly forwardedNoPass: boolean;
  readonly forwardedNoPassHeader: boolean;
  readonly forwardedShares: string | null;
  readonly fileRegexOk: boolean;
}

defineOracle<PagesAuthPlan, PagesAuthPlan, null>({
  id: "sites.pages-origin-auth",
  owns: ["server/documents/pages-origin.ts"],
  law: {
    id: "pages-origin-auth",
    statement:
      "pagesRoutes enforces Sec-Fetch-Dest/Sec-Fetch-Site, strips cookies & ?erga-pass before forwarding, handles duplicate-cookie tossing, honors user removal & share revocation (403 + postMessage), transforms ETags for 304, and marks every response Cache-Control: private.",
    authority: "server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(PagesAuthPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 36,
    constructed: [
      con("boot-html-valid-editor", () => ({ scenario: "bootValidHtml", edit: true, shared: false, shares: 3, login: "bea" })),
      con("boot-html-valid-reader", () => ({ scenario: "bootValidHtml", edit: false, shared: false, shares: 0, login: null })),
      con("boot-wrong-dest-rejected", () => ({ scenario: "bootWrongDest", edit: false, shared: false, shares: 0, login: null })),
      con("boot-cookie-cross-purpose-rejected", () => ({
        scenario: "bootCookieCrossPurpose",
        edit: false,
        shared: false,
        shares: 0,
        login: null,
      })),
      con("boot-expired-rejected", () => ({ scenario: "bootExpired", edit: false, shared: false, shares: 0, login: "bea" })),
      con("cookie-tossing-duplicate-handles-valid-second", () => ({
        scenario: "cookieTossingDuplicate",
        edit: false,
        shared: true,
        shares: 0,
        login: "cy",
      })),
      con("cookie-cross-site-subresource-403", () => ({
        scenario: "cookieCrossSiteSubresource",
        edit: false,
        shared: false,
        shares: 0,
        login: null,
      })),
      con("removed-user-refused-403", () => ({ scenario: "cookieRemovedUser", edit: false, shared: false, shares: 0, login: "bea" })),
      con("share-revoked-403-posts-refused", () => ({
        scenario: "cookieShareRevoked403",
        edit: false,
        shared: false,
        shares: 3,
        login: "bea",
      })),
      con("missing-page-404-styled", () => ({ scenario: "missingPage404", edit: false, shared: false, shares: 0, login: null })),
      con("missing-asset-404-no-store", () => ({ scenario: "missingAsset404", edit: false, shared: false, shares: 0, login: null })),
      con("doc-302-boot-sets-cookie-no-store", () => ({
        scenario: "docRedirect302Boot",
        edit: false,
        shared: false,
        shares: 0,
        login: null,
      })),
      con("etag-304-renews-cookie", () => ({ scenario: "notModified304", edit: true, shared: false, shares: 0, login: "bea" })),
      con("wrong-owner-404", () => ({ scenario: "wrongRouteOwner404", edit: false, shared: false, shares: 0, login: null })),
      con("post-method-404", () => ({ scenario: "postMethod404", edit: false, shared: false, shares: 0, login: null })),
      con("bad-path-404", () => ({ scenario: "badPath404", edit: false, shared: false, shares: 0, login: null })),
      con("page-header-gets-reader", () => ({ scenario: "pageHeaderFetch", edit: false, shared: false, shares: 0, login: null })),
      con("pass-header-valid-subresource", () => ({
        scenario: "passHeaderValidSubresource",
        edit: false,
        shared: true,
        shares: 3,
        login: "bea",
      })),
      con("pass-header-cross-site-rejected", () => ({
        scenario: "passHeaderCrossSiteRejected",
        edit: false,
        shared: false,
        shares: 0,
        login: "bea",
      })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const secret = "pages-auth-secret";
        const now = Date.now();
        const boot = await pagesToken(secret, "ada", "abcd1234", "https://app.example.com", "/ada/notes", now, {
          edit: p.edit,
          shares: p.shares,
          ...(p.login ? { login: p.login } : {}),
        });
        const cookieTok = await pagesCookieToken(secret, "ada", "abcd1234", "https://app.example.com", "/ada/notes", now, {
          edit: p.edit,
          shares: p.shares,
          ...(p.login ? { login: p.login } : {}),
        });
        const host = p.shared ? "https://shared.example.com" : "https://abcd1234-ada.pages.example.com";
        const cookieName = passCookieName(new URL(host), "abcd1234", p.shared);
        let forwardedReq: Request | null = null;
        const plat = {
          secret,
          pagesDomain: () => "pages.example.com",
          pagesShared: () => (p.shared ? "shared.example.com" : null),
          deploy: { app: "app.example.com", domains: [], version: "v" },
          signIn: { mode: "oauth" },
          directory: {
            route: async () =>
              p.scenario === "wrongRouteOwner404" ? { id: "abcd1234", owner: "other" } : { id: "abcd1234", owner: "ada" },
            users: { allowed: async () => p.scenario !== "cookieRemovedUser" },
          },
          docs: {
            fetch: async (_at: unknown, req: Request) => {
              forwardedReq = req;
              if (p.scenario === "cookieShareRevoked403") return new Response("forbidden", { status: 403 });
              if (p.scenario === "missingPage404" || p.scenario === "missingAsset404") return new Response("missing", { status: 404 });
              if (p.scenario === "docRedirect302Boot")
                return new Response(null, { status: 302, headers: { Location: "index.html", "Content-Type": "text/plain" } });
              if (p.scenario === "notModified304") {
                const inm = req.headers.get("if-none-match");
                return new Response(null, {
                  status: inm === '"v1"' ? 304 : 200,
                  headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"' },
                });
              }
              if (new URL(req.url).pathname.endsWith(".css")) {
                return new Response("body{}", { status: 200, headers: { "Content-Type": "text/css" } });
              }
              return new Response("<!doctype html><h1>Hi</h1>", {
                status: 200,
                headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"' },
              });
            },
          },
        } as unknown as Platform;

        let path = "/ada/notes/index.html";
        let method = "GET";
        const headers: Record<string, string> = {};
        if (p.scenario === "bootValidHtml" || p.scenario === "wrongRouteOwner404") {
          path = `/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "bootWrongDest") {
          path = `/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`;
          headers["Sec-Fetch-Dest"] = "document";
        } else if (p.scenario === "bootCookieCrossPurpose") {
          path = `/ada/notes/index.html?erga-pass=${encodeURIComponent(cookieTok)}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "bootExpired") {
          const old = await pagesToken(secret, "ada", "abcd1234", "https://app.example.com", "/ada/notes", now - 10_000_000, { ttl: 60 });
          path = `/ada/notes/index.html?erga-pass=${encodeURIComponent(old)}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "cookieValidSubresource") {
          path = "/ada/notes/style.css";
          headers.Cookie = `other=${cookieTok}; ${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Site"] = "same-origin";
        } else if (p.scenario === "cookieCrossSiteSubresource") {
          path = "/ada/notes/style.css";
          headers.Cookie = `${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Site"] = "cross-site";
        } else if (p.scenario === "cookieTossingDuplicate") {
          path = "/ada/notes/style.css";
          headers.Cookie = `noeq; other=x; ${cookieName}=bogus; ${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Site"] = "same-origin";
        } else if (p.scenario === "cookieRemovedUser" || p.scenario === "cookieShareRevoked403") {
          headers.Cookie = `${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "missingPage404") {
          path = `/ada/notes/nope.html?erga-pass=${encodeURIComponent(boot)}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "missingAsset404") {
          path = "/ada/notes/nope.css";
          headers.Cookie = `${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Site"] = "same-origin";
        } else if (p.scenario === "docRedirect302Boot") {
          path = `/ada/notes/sub?erga-pass=${encodeURIComponent(boot)}`;
          headers["Sec-Fetch-Dest"] = "iframe";
        } else if (p.scenario === "notModified304") {
          const first = await respond(
            pagesRoutes({ owner: "ada", id: "abcd1234", shared: p.shared }),
            new Request(`${host}/ada/notes/index.html`, { headers: { Cookie: `${cookieName}=${cookieTok}`, "Sec-Fetch-Dest": "iframe" } }),
            plat
          );
          headers.Cookie = `${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Dest"] = "iframe";
          headers["If-None-Match"] = first.headers.get("etag") ?? "";
        } else if (p.scenario === "postMethod404") {
          method = "POST";
        } else if (p.scenario === "badPath404") {
          path = "/other/notes/index.html";
        } else if (p.scenario === "pageHeaderFetch") {
          headers.Cookie = `${cookieName}=${cookieTok}`;
          headers["Sec-Fetch-Site"] = "same-origin";
          headers[PAGE_HEADER] = "1";
        } else if (p.scenario === "passHeaderValidSubresource") {
          path = "/ada/notes/style.css";
          headers[PASS_HEADER] = cookieTok;
          headers["Sec-Fetch-Site"] = "same-origin";
        } else if (p.scenario === "passHeaderCrossSiteRejected") {
          path = "/ada/notes/style.css";
          headers[PASS_HEADER] = cookieTok;
          headers["Sec-Fetch-Site"] = "cross-site";
        }

        const res = await respond(
          pagesRoutes({ owner: "ada", id: "abcd1234", shared: p.shared }),
          new Request(`${host}${path}`, { method, headers }),
          plat
        );
        const body = await res.text();
        observe("auth", {
          status: res.status,
          cacheControl: res.headers.get("cache-control"),
          hasSetCookie: res.headers.getSetCookie().length > 0,
          csp: res.headers.get("content-security-policy"),
          referrerPolicy: res.headers.get("referrer-policy"),
          hasRefusedPostMessage: body.includes('postMessage({ type: "erga-refused"'),
          hasReader: body.includes("erga-hello"),
          readerEditor: body.includes('<script type="importmap" data-erga>'),
          forwardedNoCookie: !forwardedReq || !(forwardedReq as Request).headers.has("cookie"),
          forwardedNoPass: !forwardedReq || !new URL((forwardedReq as Request).url).searchParams.has("erga-pass"),
          forwardedNoPassHeader: !forwardedReq || !(forwardedReq as Request).headers.has(PASS_HEADER),
          forwardedShares: forwardedReq ? (forwardedReq as Request).headers.get("x-erga-shares") : null,
          fileRegexOk: FILE.test("img/a.png") && !FILE.test("index.html") && !FILE.test("a.htm"),
        } satisfies PagesAuthObs);
      },
    },
  ],
  check(p, trace) {
    const o = trace[0]!.value as PagesAuthObs;
    if (!o.fileRegexOk) return violation("pages-origin-auth", "FILE", "FILE regex check failed", { actual: o, expected: true });
    if (!o.cacheControl?.startsWith("private,"))
      return violation("pages-origin-auth", "cache-control", `missing private Cache-Control: ${o.cacheControl}`, {
        actual: o.cacheControl,
        expected: "private, ...",
      });
    if (!o.forwardedNoCookie)
      return violation("pages-origin-auth", "forwarded-cookie", "Cookie header leaked to DO", { actual: o, expected: true });
    if (!o.forwardedNoPass)
      return violation("pages-origin-auth", "forwarded-pass", "?erga-pass leaked to DO", { actual: o, expected: true });
    if (!o.forwardedNoPassHeader)
      return violation("pages-origin-auth", "forwarded-pass-header", "X-Erga-Pass leaked to DO", { actual: o, expected: true });

    const expect403 = [
      "bootWrongDest",
      "bootCookieCrossPurpose",
      "bootExpired",
      "cookieCrossSiteSubresource",
      "cookieShareRevoked403",
      "passHeaderCrossSiteRejected",
      ...(p.login ? ["cookieRemovedUser"] : []),
    ].includes(p.scenario);
    if (expect403 && o.status !== 403)
      return violation("pages-origin-auth", "status", `expected 403, got ${o.status}`, { actual: o.status, expected: 403 });
    if (expect403 && o.hasSetCookie)
      return violation("pages-origin-auth", "set-cookie", "403 must not set cookie", { actual: o.hasSetCookie, expected: false });
    if (((p.scenario === "cookieRemovedUser" && !!p.login) || p.scenario === "cookieShareRevoked403") && !o.hasRefusedPostMessage)
      return violation("pages-origin-auth", "refused-postmessage", "in-frame 403 must notify parent viewer", {
        actual: o.hasRefusedPostMessage,
        expected: true,
      });
    if (
      p.scenario === "bootValidHtml" &&
      (o.status !== 200 ||
        !o.hasSetCookie ||
        !o.hasReader ||
        o.readerEditor !== p.edit ||
        o.referrerPolicy !== "no-referrer" ||
        o.csp !== "frame-ancestors https://app.example.com" ||
        o.forwardedShares !== String(p.shares))
    )
      return violation("pages-origin-auth", "boot-html", "boot HTML response violated contract", { actual: o, expected: 200 });
    if (p.scenario === "notModified304" && (o.status !== 304 || !o.hasSetCookie))
      return violation("pages-origin-auth", "etag-304", "304 ETag response must return 304 and renew cookie", { actual: o, expected: 304 });
    if (p.scenario === "missingPage404" && (o.status !== 404 || !o.hasSetCookie || o.referrerPolicy !== "no-referrer"))
      return violation("pages-origin-auth", "missing-page", "missing page in boot iframe should 404 with cookie", {
        actual: o,
        expected: 404,
      });
    if (p.scenario === "missingAsset404" && (o.status !== 404 || o.cacheControl !== "private, no-store"))
      return violation("pages-origin-auth", "missing-asset", "missing asset should 404 with no-store", { actual: o, expected: 404 });
    if (p.scenario === "docRedirect302Boot" && (o.status !== 302 || !o.hasSetCookie || o.cacheControl !== "private, no-store"))
      return violation("pages-origin-auth", "doc-302", "302 boot must set cookie and no-store", { actual: o, expected: 302 });
    if (p.scenario === "pageHeaderFetch" && (o.status !== 200 || !o.hasReader))
      return violation("pages-origin-auth", "page-header", "x-erga-page fetch must return reader HTML", { actual: o, expected: 200 });
    if (p.scenario === "passHeaderValidSubresource" && (o.status !== 200 || o.hasSetCookie))
      return violation("pages-origin-auth", "pass-header", "same-origin X-Erga-Pass subresource must return 200 without Set-Cookie", {
        actual: o,
        expected: 200,
      });
    if ((p.scenario === "wrongRouteOwner404" || p.scenario === "postMethod404" || p.scenario === "badPath404") && o.status !== 404)
      return violation("pages-origin-auth", "404", `expected 404, got ${o.status}`, { actual: o.status, expected: 404 });
    return pass;
  },
});
