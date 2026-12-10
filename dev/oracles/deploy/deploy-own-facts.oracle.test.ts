// Erga Oracles for Setup Plan Parsers (deploy/own/plan.ts), the setup's store and the repo's root (./own-store-root.ts)
// and an instance's removal (./own-browser-remove-first.ts).

import { Arbitrary, Effect, Schema } from "effect";
import { decodeSpec } from "../../../deploy/deployer/spec.ts";
import {
  type Answers,
  callbackOf,
  defaultsOf,
  namesOf,
  noAnswers,
  parseAnswer,
  parseKeep,
  setupEntry,
  ssoAnswers,
  ssoSetting,
  varsOf,
  zoneOf,
} from "../../../deploy/own/plan.ts";
import { defineOracle, pass, violation } from "../index.ts";
import "./own-store-root.ts";
import "./own-browser-remove-first.ts";

// ================================================================ 1. Plan Parsers & Pure Plan Helpers

const ParseHistorySchema = Schema.Struct({
  valid: Schema.Boolean,
  branchCase: Schema.Literals(["main", "release/v1.0", "a..b", "../evil", ".hidden", "_under", "a".repeat(201), "a".repeat(200)]),
  keepCase: Schema.Literals(["Ada=Ada@Example.com", "bad=a=b@example.com", "-bad=a@example.com", "ada=not-an-email"]),
  signInDays: Schema.Literals(["1", "9", "10", "30", "31", "100", "0", "-1", "abc"]),
  team: Schema.Literals(["Acme.cloudflareaccess.com", "my-team", "-bad", ""]),
  issuer: Schema.Literals(["https://idp.example.com/", "http://insecure.example.com", "https://idp.example.com/a/b"]),
  where: Schema.Literals(["cloudflare"]),
  ssoMode: Schema.Literals(["none", "access", "oidc"]),
  withOidcEnd: Schema.Boolean,
  pagesVal: Schema.Literals(["example-pages.com", "pages.example.net"]),
  hasSubdomain: Schema.Boolean,
});
type ParseHistory = typeof ParseHistorySchema.Type;

type ParseModel = {
  branchValid: boolean;
  keepValid: boolean;
  daysValid: boolean;
  teamValid: boolean;
  issuerValid: boolean;
};

defineOracle<ParseHistory, ParseHistory, ParseModel>({
  id: "deploy-own-plan-parsers",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "plan-parser-contracts",
    statement:
      "parseAnswer, parseKeep, zoneOf, ssoAnswers, ssoSetting, varsOf, namesOf, and setupEntry validate inputs strictly, pick longest matching zone, and align with decodeSpec.",
    authority: "deploy/own/plan.ts, deploy/deployer/spec.ts",
  },
  arbitrary: Arbitrary.schema(ParseHistorySchema),
  histories: {
    fixedSeeds: [909, 1010],
    runs: 30,
    fixed: [
      {
        name: "adversarial-branch-dotdot-and-too-long",
        enters: ["branch:rejected"],
        history: {
          valid: false,
          branchCase: "../evil",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "30",
          team: "Acme.cloudflareaccess.com",
          issuer: "https://idp.example.com/",
          where: "cloudflare",
          ssoMode: "access",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          hasSubdomain: true,
        },
      },
      {
        name: "adversarial-branch-201-chars",
        enters: ["branch:rejected"],
        history: {
          valid: true,
          branchCase: "a".repeat(201),
          keepCase: "bad=a=b@example.com",
          signInDays: "31",
          team: "-bad",
          issuer: "http://insecure.example.com",
          where: "cloudflare",
          ssoMode: "oidc",
          withOidcEnd: true,
          pagesVal: "pages.example.net",
          hasSubdomain: false,
        },
      },
      {
        name: "valid-all-parsers",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "release/v1.0",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "9",
          team: "my-team",
          issuer: "https://idp.example.com/a/b",
          where: "cloudflare",
          ssoMode: "oidc",
          withOidcEnd: true,
          pagesVal: "example-pages.com",
          hasSubdomain: false,
        },
      },
    ],
  },
  states: ["branch:accepted", "branch:rejected"],
  model: (h) => ({
    branchValid: h.branchCase === "main" || h.branchCase === "release/v1.0" || h.branchCase === "a".repeat(200),
    keepValid: h.keepCase === "Ada=Ada@Example.com",
    daysValid: ["1", "9", "10", "30"].includes(h.signInDays),
    teamValid: h.team === "Acme.cloudflareaccess.com" || h.team === "my-team",
    issuerValid: h.issuer.startsWith("https://"),
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const b = parseAnswer("branch", h.branchCase);
        observe("reach", "value" in b ? "branch:accepted" : "branch:rejected");
        let specAccepted = false;
        if ("value" in b) {
          const decoded = await Effect.runPromise(
            Effect.result(
              decodeSpec({
                repo: "github.com/example/erga",
                branch: b.value,
                target: {
                  kind: "cloudflare",
                  account: "0123456789abcdef0123456789abcdef",
                  worker: "erga-example",
                  database: "erga-example",
                  app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
                  pages: { kind: "zone", zoneName: "pages.example.com" },
                },
                settings: {},
                secrets: [],
              })
            )
          );
          specAccepted = decoded._tag === "Success";
        }

        // Exercise all keys of parseAnswer (valid & invalid)
        const all17Ok =
          "value" in parseAnswer("host", "Erga.Example.COM") &&
          !("value" in parseAnswer("host", "not a host")) &&
          "value" in parseAnswer("repo", "github.com/example/erga") &&
          !("value" in parseAnswer("repo", "-bad")) &&
          "value" in parseAnswer("where", "Cloudflare") &&
          !("value" in parseAnswer("where", "AWS")) &&
          !("value" in parseAnswer("where", "gcp")) &&
          "value" in parseAnswer("account", "A".repeat(32)) &&
          "value" in parseAnswer("account", "My Account") &&
          !("value" in parseAnswer("account", "")) &&
          "value" in parseAnswer("signIn", "SSO") &&
          !("value" in parseAnswer("signIn", "github")) &&
          "value" in parseAnswer("deploys", "cloud") &&
          "value" in parseAnswer("deploys", "local") &&
          !("value" in parseAnswer("deploys", "manual")) &&
          "value" in parseAnswer("auto", "off") &&
          "value" in parseAnswer("auto", "releases") &&
          "value" in parseAnswer("auto", "commits") &&
          !("value" in parseAnswer("auto", "all")) &&
          "value" in parseAnswer("aud", "a".repeat(64)) &&
          !("value" in parseAnswer("aud", "short")) &&
          "value" in parseAnswer("client", "client_1.id") &&
          !("value" in parseAnswer("client", "bad space")) &&
          !("value" in parseAnswer("pages", "shared")) &&
          "value" in parseAnswer("pages", "example-pages.com") &&
          "value" in parseAnswer("signInDays", "30") &&
          !("value" in parseAnswer("signInDays", "31")) &&
          !("value" in parseAnswer("signInDays", "99")) &&
          !("value" in parseAnswer("pages", "bad"));

        // Longest-match zoneOf
        const zoneLongest =
          zoneOf("a.sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("other.net", ["example.com", "sub.example.com"]) === null;

        // ssoSetting, ssoAnswers, varsOf, namesOf, setupEntry
        const d = parseAnswer("signInDays", h.signInDays);
        const days = "value" in d ? d.value : "";
        const ans: Answers = {
          ...noAnswers("erga.example.com"),
          where: h.where,
          account: "0123456789abcdef0123456789abcdef",
          signIn: h.ssoMode === "none" ? "" : "sso",
          team: h.ssoMode === "access" ? "acme" : "",
          aud: h.ssoMode === "access" ? "a".repeat(64) : "",
          issuer: h.ssoMode === "oidc" ? "https://idp.example.com" : "",
          client: h.ssoMode === "oidc" ? "cli-1" : "",
          signInDays: days,
          pages: h.pagesVal,
        };
        // The days of a sign-in at Access are in its setting as hours, and come back as the days that hold them.
        const settingHours = (JSON.parse(ssoSetting(ans) ?? "null") as { access?: { hours?: number } } | null)?.access?.hours;
        const daysOf = (hours: unknown) => ssoAnswers(JSON.stringify({ access: { team: "acme", aud: "a".repeat(64), hours } })).signInDays;
        const oidc = {
          authorize: "https://idp.example.com/auth",
          token: "https://idp.example.com/tok",
          ...(h.withOidcEnd ? { end: "https://idp.example.com/end" } : {}),
        };
        const setting = ssoSetting(ans, oidc);
        const backAns = ssoAnswers(setting ?? undefined);
        const badBack = ssoAnswers("{bad");
        const emptyBack = ssoAnswers(undefined);
        const vars = varsOf(ans, "gh-1", oidc);
        const nDefault = namesOf("erga.example.com");
        const nCustom = namesOf("erga.example.com", { worker: "w-custom", database: "db-custom" });
        const entry = setupEntry(
          { ...ans, where: "cloudflare" },
          {
            zones: ["example.com", "example-pages.com", "pages.example.net"],
            subdomain: h.hasSubdomain ? "acme" : null,
            github: "gh-1",
            oidc,
          }
        );

        const k = parseKeep(h.keepCase);
        const t = parseAnswer("team", h.team);
        const iss = parseAnswer("issuer", h.issuer);
        observe("parsed", {
          branchAccepted: "value" in b,
          specAccepted,
          all17Ok,
          zoneLongest,
          keepAccepted: "value" in k,
          daysAccepted: "value" in d,
          teamAccepted: "value" in t,
          issuerAccepted: "value" in iss,
          issuerNoTrailingSlash: "value" in iss ? !iss.value.endsWith("/") : true,
          settingNullCorrect: (h.ssoMode === "none") === (setting === null),
          ssoRoundtripOk:
            setting === null
              ? Object.keys(backAns).length === 0
              : h.ssoMode === "access"
                ? backAns.signIn === "sso" && backAns.team === "acme" && backAns.aud === "a".repeat(64)
                : backAns.signIn === "sso" && backAns.issuer === "https://idp.example.com" && backAns.client === "cli-1",
          daysOk:
            settingHours === (h.ssoMode === "access" && days ? Number(days) * 24 : undefined) &&
            backAns.signInDays === (h.ssoMode === "access" && days ? days : undefined) &&
            daysOf(24) === "1" &&
            daysOf(25) === "2" &&
            daysOf(720) === "30" &&
            daysOf(0) === undefined &&
            daysOf(undefined) === undefined,
          badSsoEmpty: Object.keys(badBack).length === 0 && Object.keys(emptyBack).length === 0,
          varsOk:
            vars.GITHUB_CLIENT_ID === (h.ssoMode === "none" ? "gh-1" : "") && vars.SERVER_DEFAULTS === JSON.stringify(defaultsOf(ans)),
          namesOk:
            nDefault.worker === "erga-example-com" &&
            nDefault.bucket === "erga-example-com-files" &&
            nCustom.worker === "w-custom" &&
            nCustom.database === "db-custom" &&
            callbackOf("erga.example.com").startsWith("https://erga.example.com/"),
          entryOk: entry.host === "erga.example.com" && entry.pages.kind === "zone",
        });
      },
    },
  ],
  check: (h, trace, expected) => {
    const p = trace.find((o) => o.checkpoint === "parsed")?.value as Record<string, boolean>;
    if (p.branchAccepted !== expected.branchValid) {
      return violation("plan-parser-contracts", "parsed", `parseAnswer("branch") mismatch`, {
        actual: p.branchAccepted,
        expected: expected.branchValid,
      });
    }
    if (p.branchAccepted && !p.specAccepted) {
      return violation("plan-parser-contracts", "parsed", "branch accepted by parseAnswer was rejected by decodeSpec!");
    }
    if (
      !p.all17Ok ||
      !p.zoneLongest ||
      !p.settingNullCorrect ||
      !p.ssoRoundtripOk ||
      !p.daysOk ||
      !p.badSsoEmpty ||
      !p.varsOk ||
      !p.namesOk ||
      !p.entryOk ||
      p.keepAccepted !== expected.keepValid ||
      p.daysAccepted !== expected.daysValid ||
      p.teamAccepted !== expected.teamValid ||
      p.issuerAccepted !== expected.issuerValid ||
      !p.issuerNoTrailingSlash
    ) {
      return violation("plan-parser-contracts", "parsed", "plan parser/helper contract mismatch", { actual: p, expected });
    }
    return pass;
  },
  calibrations: [
    {
      name: "dotdot-branch-accepted-caught",
      law: "plan-parser-contracts",
      history: "adversarial-branch-dotdot-and-too-long",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "parsed" ? { ...o, value: { ...(o.value as Record<string, boolean>), branchAccepted: true } } : o
        ),
    },
  ],
});
