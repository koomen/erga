// How a new account gets its username (server/identity/usernames.ts; the setting usernames, a radio on /admin/auth):
// when each rule may be chosen, whom it names, and what a new account gets when its condition holds no more or its
// name is not free. The conditions with no server; the sign-ins on the whole app in memory (tests/helpers/app.ts),
// through local development's pretend provider (/auth/dev).

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import type { SignInRule } from "../../../server/directory/index.ts";
import { assigned, offered, ruleNow, type UsernameFacts, whyNot } from "../../../server/identity/usernames.ts";
import { runTool, server } from "../../helpers/app.ts";
import { github, google } from "./accounts.test.ts";

const ADMIN = { login: "tester", admin: true };
/** A server as the conditions read it: GitHub alone, and sign-in not limited to a group, unless said. */
const facts = (f: Partial<UsernameFacts> = {}): UsernameFacts => ({ ways: ["github"], group: null, ...f });
const WORKSPACE = { kind: "workspace" as const, value: "example.org" };
const GITHUB_ORG = { kind: "github_org" as const, value: "acme" };
/** One Google Workspace is the one way in: Google alone, and only that group's members sign in. */
const ORG = facts({ ways: ["google"], group: WORKSPACE });
/** A Google account of the Workspace example.org. */
const member = (sub: string, email: string) => ({ ...google(sub, email), groups: ["workspace:example.org"] });

test("github: only while GitHub is the only provider that is on", () => {
  expect(whyNot("github", facts())).toBeNull();
  expect(whyNot("github", facts({ ways: ["github", "google"] }))).toBe("Google is on");
  expect(whyNot("github", facts({ ways: ["google"] }))).toBe("GitHub is off; Google is on");
  expect(whyNot("github", facts({ ways: ["sso"] }))).toBe("this server uses single sign-on");
  // Who can sign in changes nothing: a GitHub login is one person's, whoever may sign in.
  for (const group of [null, WORKSPACE, GITHUB_ORG]) expect(whyNot("github", facts({ group }))).toBeNull();
});

test("email: only while Google is the only provider and only the members of one group sign in, a Google Workspace", () => {
  expect(whyNot("email", ORG)).toBeNull();
  const now = (f: Partial<UsernameFacts>) => whyNot("email", { ...ORG, ...f });
  expect(now({ ways: ["github", "google"] })).toBe("GitHub is on");
  expect(now({ ways: ["github"] })).toBe("Google is off; GitHub is on");
  // No group decides (anyone signs in, or the listed people do, or no group is set): not one Workspace's addresses.
  expect(now({ group: null })).toBe("sign-in isn't limited to one group");
  expect(now({ group: GITHUB_ORG })).toBe("the group is a GitHub organization");
  // Any one Workspace will do.
  expect(now({ group: { kind: "workspace", value: "example.net" } })).toBeNull();
  // Each condition that fails is said.
  expect(whyNot("email", facts())).toBe("Google is off; GitHub is on; sign-in isn't limited to one group");
  expect(whyNot("email", facts({ ways: ["github", "google"], group: GITHUB_ORG }))).toBe(
    "GitHub is on; the group is a GitHub organization"
  );
});

test("single sign-on: email, whatever the rules are, and the one rule offered; elsewhere users may choose, always", () => {
  for (const group of [null, WORKSPACE, GITHUB_ORG]) expect(whyNot("email", facts({ ways: ["sso"], group }))).toBeNull();
  // (A gate in front with a provider beside it is no single sign-on: the address is not the one way in.)
  expect(whyNot("email", facts({ ways: ["sso", "google"], group: WORKSPACE }))).toBe("this server uses single sign-on");
  const sso = facts({ ways: ["sso"] });
  expect(whyNot("choose", sso)).toBe("this server uses single sign-on");
  expect([offered(sso), ruleNow("choose", sso), ruleNow("github", sso)]).toEqual([["email"], "email", "email"]);
  for (const f of [facts(), ORG, facts({ ways: ["github", "google"] }), facts({ group: GITHUB_ORG })]) {
    expect(whyNot("choose", f)).toBeNull();
    expect(offered(f)).toEqual(["github", "email", "choose"]);
  }
});

test("whom a rule names: the GitHub login, or a verified address's prefix of the one Workspace; anyone else chooses", () => {
  expect(assigned("github", facts(), github(1, "Ada-L"))).toBe("ada-l");
  expect(assigned("choose", facts(), github(1, "ada"))).toBeNull();
  // The condition holds no more: nobody is named.
  expect(assigned("github", facts({ ways: ["github", "google"] }), github(1, "ada"))).toBeNull();
  expect(assigned("email", ORG, member("g1", "Erin.Smith@example.org"))).toBe("erin-smith");
  expect(assigned("email", { ...ORG, group: null }, member("g1", "erin@example.org"))).toBeNull();
  expect(assigned("email", { ...ORG, group: GITHUB_ORG }, member("g1", "erin@example.org"))).toBeNull();
  // The Workspace that is the group names its own addresses, and no other's.
  const NET = { ...ORG, group: { kind: "workspace" as const, value: "example.net" } };
  expect(assigned("email", NET, member("g1", "erin@example.org"))).toBeNull();
  expect(assigned("email", NET, { ...google("g3", "erin@example.net"), groups: ["workspace:example.net"] })).toBe("erin");
  // Someone outside the Workspace (an admin): a personal account, another Workspace, an address of another domain.
  expect(assigned("email", ORG, google("g2", "erin@example.org"))).toBeNull();
  expect(assigned("email", ORG, { ...google("g3", "erin@example.net"), groups: ["workspace:example.net"] })).toBeNull();
  expect(assigned("email", ORG, member("g4", "erin@example.net"))).toBeNull();
  // An address that Google did not verify names nobody.
  expect(
    assigned("email", ORG, { ...member("g5", "erin@example.org"), emails: [{ email: "erin@example.org", verified: false }] })
  ).toBeNull();
  // Single sign-on: the address the gate gives; none, no name.
  const sso = (email: string) => ({
    provider: "sso",
    subject: "s",
    handle: email,
    name: null,
    emails: email ? [{ email, verified: true }] : [],
  });
  expect(assigned("email", facts({ ways: ["sso"] }), sso("pete@example.com"))).toBe("pete");
  expect(assigned("email", facts({ ways: ["sso"] }), sso(""))).toBeNull();
});

/** The username page that a sign-in's answer goes to: its hint, and the name in its field. */
async function step(s: ReturnType<typeof server>, at: Response) {
  expect(at.headers.get("location")).toBe("/auth/username");
  const cookie = at.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const page = await (await s.fetch("/auth/username", { headers: { Cookie: cookie } })).text();
  return { hint: /id="username-hint">(.*?)<\/p>/.exec(page)![1], offered: /name="username" value="([^"]*)"/.exec(page)![1] };
}

test("usernames: github. A new account is its GitHub login, at once; a login that an account holds, or a second provider: its person chooses", async () => {
  const s = server();
  const ids = s.platform.directory.identities;
  const signIn = (subject: number, handle: string) =>
    s.fetch(`/auth/dev?provider=github&subject=${subject}&handle=${handle}&next=/documents`);
  // Until an admin chooses a rule, each new person chooses.
  expect((await step(s, await signIn(500, "zed"))).offered).toBe("zed");
  expect((await runTool(s, "set_setting", { key: "usernames", value: "github" })).status).toBe(200);
  expect((await signIn(501, "Ada")).headers.get("location")).toBe("/documents");
  expect((await ids.find("github", "501"))?.login).toBe("ada");
  // Ada renamed her GitHub account, and another person has the login now: never a second ada, and no silent ada2.
  expect(await step(s, await signIn(502, "ada"))).toEqual({ hint: "The Erga account <b>ada</b> is already taken.", offered: "ada2" });
  expect(await ids.find("github", "502")).toBeNull();
  // A login that is one of Erga's own addresses: its person chooses too.
  expect((await step(s, await signIn(503, "docs"))).offered).toBe("docs2");
  // Google goes on with no admin's change (the deploy's): the rule stays, with no effect. A new person chooses, and the
  // settings say why.
  await s.platform.own.put("auth:providers", { github: true, google: true });
  expect((await step(s, await signIn(504, "bo"))).offered).toBe("bo");
  const now = (await runTool(s, "settings")).result.settings.find((e: { key: string }) => e.key == "usernames");
  expect([now.value, now.inEffect]).toEqual(["github", "choose"]);
  expect(now.note).toBe("Not in effect now (Google is on): new users choose their usernames.");
  // Google goes off again: the rule applies again.
  await s.platform.own.put("auth:providers", { github: true, google: false });
  expect((await signIn(504, "bo")).headers.get("location")).toBe("/documents");
  // The accounts made before keep their usernames, whatever the rule is now.
  await runTool(s, "set_setting", { key: "usernames", value: "choose" });
  expect((await signIn(501, "ada-renamed")).headers.get("location")).toBe("/documents");
  expect((await ids.find("github", "501"))?.login).toBe("ada");
  // An admin turns Google on while the rule is github: the server asks first, with what will happen, and nothing
  // changed. To proceed turns Google on, and the rule is choose.
  await runTool(s, "set_setting", { key: "usernames", value: "github" });
  const google = { provider: "google", action: "on" };
  expect(await runTool(s, "set_sign_in", google)).toMatchObject({
    status: 428,
    error:
      "Usernames are assigned based on GitHub username, which requires GitHub to be the only provider. If you proceed, each new user will choose their own username.",
  });
  expect(await s.platform.directory.config.get("usernames")).toBe("github");
  expect((await runTool(s, "set_sign_in", { ...google, proceed: true })).result.providersOn).toEqual({ github: true, google: true });
  expect(await s.platform.directory.config.get("usernames")).toBe("choose");
});

test("usernames: email. The server refuses the rule until one Google Workspace is the only way in; then a new account is its address's prefix", async () => {
  const s = server();
  const dir = s.platform.directory;
  const set = (value: string) => runTool(s, "set_setting", { key: "usernames", value });
  const signIn = (q: string) => s.fetch(`/auth/dev?provider=google&${q}&next=/documents`);
  const of = (sub: string, email: string, group = "example.org") =>
    `subject=${sub}&handle=${email}&email=${email}${group ? `&group=${group}` : ""}`;
  const cant = (why: string) => ({ status: 400, error: `usernames can't be "email" now: ${why}. Nothing changed.` });
  // GitHub alone is on, and the listed people sign in: refused, with what the rule needs and what fails now.
  expect(await set("email")).toMatchObject(cant("Google is off; GitHub is on; sign-in isn't limited to one group"));
  expect(await dir.config.get("usernames")).toBe("choose");
  await s.platform.own.put("auth:providers", { github: false, google: true });
  // Google alone, and a Workspace is the group: but it decides nothing while the listed people, or anyone, sign in.
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" }));
  for (const rule of ["people", "anyone"] as const) {
    await Effect.runPromise(dir.setSignIn(ADMIN, rule));
    expect(await set("email")).toMatchObject(cant("sign-in isn't limited to one group"));
  }
  // The group's members sign in: the group must be a Workspace, and there must be one.
  await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
  expect(await set("email")).toMatchObject(cant("the group is a GitHub organization"));
  await Effect.runPromise(dir.rules.clear(ADMIN));
  expect(await set("email")).toMatchObject(cant("sign-in isn't limited to one group"));
  expect(await dir.config.get("usernames")).toBe("choose");
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" }));
  expect((await set("email")).status).toBe(200);
  // A member of the Workspace: her address's prefix, at once.
  expect((await signIn(of("g1", "Erin.Smith@example.org"))).headers.get("location")).toBe("/documents");
  expect((await dir.identities.find("google", "g1"))?.login).toBe("erin-smith");
  // Another address that gives the same name: its person chooses, and the page says that the name is taken.
  expect(await step(s, await signIn(of("g2", "erin_smith@example.org")))).toEqual({
    hint: "The Erga account <b>erin-smith</b> is already taken.",
    offered: "erin-smith2",
  });
  // Someone outside the Workspace (a personal account) whom an admin added as a user: the group alone lets users in,
  // so they don't come in at all. Added as an admin, they do, and they choose.
  await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "erin.smith@example.net" }, "user"));
  const outside = await signIn(of("g3", "erin.smith@example.net", ""));
  expect([outside.status, /You need permission to join/.test(await outside.text())]).toEqual([403, true]);
  expect(await dir.identities.find("google", "g3")).toBeNull();
  await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "erin.smith@example.net" }, "admin"));
  expect((await step(s, await signIn(of("g3", "erin.smith@example.net", "")))).offered).toBe("erin-smith2");
  // A change after which the one Workspace is not the one way in would stop the rule: the server asks first, with what
  // will happen, and nothing changed. So for another sign-in rule, by either operation or the setting's reset; for a
  // group that is no Workspace; and for no group.
  const ENDS =
    "Usernames are assigned based on email prefix, which requires access limited to a single Google Workspace. If you proceed, each new user will choose their own username.";
  // (Each with the group and the sign-in rule that it leaves, once it is made.)
  const ONE = ["workspace:example.org"];
  const STOPS: [tool: string, args: Record<string, unknown>, groups: string[], rule: SignInRule][] = [
    ["set_access", { action: "sign_in", rule: "anyone" }, ONE, "anyone"],
    ["set_access", { action: "sign_in", rule: "people" }, ONE, "people"],
    ["set_setting", { key: "sign_in", value: "anyone" }, ONE, "anyone"],
    ["set_setting", { key: "sign_in", value: "people" }, ONE, "people"],
    ["set_setting", { key: "sign_in", reset: true }, ONE, "people"],
    ["set_access", { action: "group", kind: "github_org", value: "acme" }, ["github_org:acme"], "group"],
    ["set_access", { action: "group" }, [], "group"],
    ["set_access", { action: "group", kind: "workspace", value: "" }, [], "group"],
  ];
  const state = async () => [
    (await dir.rules.all({ fresh: true })).map((r) => `${r.kind}:${r.value}`),
    await dir.signIn(),
    await dir.config.get("usernames"),
  ];
  for (const [tool, args] of STOPS) {
    expect(await runTool(s, tool, args)).toMatchObject({ status: 428, error: ENDS });
    expect(await runTool(s, tool, { ...args, proceed: false })).toMatchObject({ status: 428, error: ENDS });
  }
  expect(await state()).toEqual([ONE, "group", "email"]);
  // A change that stops nothing is made, and asks nothing: the same group, the same rule, another Workspace in its place.
  expect((await runTool(s, "set_access", { action: "group", kind: "workspace", value: "example.org" })).status).toBe(200);
  expect((await runTool(s, "set_access", { action: "sign_in", rule: "group" })).status).toBe(200);
  expect((await runTool(s, "set_setting", { key: "sign_in", value: "group" })).status).toBe(200);
  expect((await runTool(s, "set_access", { action: "group", kind: "workspace", value: "Example.net" })).status).toBe(200);
  expect(await state()).toEqual([["workspace:example.net"], "group", "email"]);
  // The rule names the addresses of the Workspace that is the group now.
  expect((await signIn(of("g5", "gil@example.net", "example.net"))).headers.get("location")).toBe("/documents");
  expect((await dir.identities.find("google", "g5"))?.login).toBe("gil");
  // To proceed makes the change, and each new person chooses from then on.
  for (const [tool, args, groups, rule] of STOPS) {
    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" }));
    await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
    expect((await set("email")).status).toBe(200);
    const done = await runTool(s, tool, { ...args, proceed: true });
    expect(done.status).toBe(200);
    // (Taking the group away answers that there is none.)
    if (!groups.length) expect(done.result).toEqual({ group: null });
    expect(await state()).toEqual([groups, rule, "choose"]);
  }
  // No rule is set now: the next change asks nothing.
  expect((await runTool(s, "set_access", { action: "sign_in", rule: "anyone" })).status).toBe(200);
  expect((await step(s, await signIn(of("g4", "flo@example.org")))).offered).toBe("flo");
  // An agent may not set a rule that can't apply; a value that is no rule is refused as any setting's.
  expect((await set("github")).error).toContain("now: GitHub is off; Google is on.");
  expect((await set("login")).error).toBe("usernames must be one of: github, email, choose.");
});

test("usernames: email under SSO (/auth/sso), always. A verified email creates the account with no username step; a taken name asks to choose", async () => {
  const { calling } = await import("../../helpers/app.ts");
  const s = server({ providers: ["sso"] });
  const dir = s.platform.directory;
  await Effect.runPromise(
    dir.identities.link("tester", {
      provider: "sso",
      subject: "sub-tester",
      handle: "tester@example.com",
      name: "Tester",
      emails: [{ email: "tester@example.com", verified: true }],
    })
  );
  (s.platform as { signIn: unknown }).signIn = {
    mode: "gate",
    at: "inside",
    sso: {
      idp: { sso: { authorize: "https://idp.example.com/a", client: "c", scope: "openid" } },
      exchange: async () => null,
    },
    devLogin: null,
    encryptionKey: "local:secret",
  };
  // A members-only (SSO) server names new accounts by their address, whatever is stored (an older choose).
  await Effect.runPromise(dir.config.set(ADMIN, "usernames", "choose"));
  // The admin is offered no other rule there.
  const setChoose = await s.erga(
    calling(
      "https://erga.example/api/tools/set_setting",
      {
        kind: "person",
        p: "sso",
        sub: "sub-tester",
        email: "tester@example.com",
        name: "Tester",
        i: Date.now(),
        e: Math.floor(Date.now() / 1000) + 3600,
      },
      {
        method: "POST",
        headers: { origin: "https://erga.example", "content-type": "application/json" },
        body: JSON.stringify({ key: "usernames", value: "choose" }),
      }
    )
  );
  expect([setChoose.status, ((await setChoose.json()) as { error: string }).error]).toEqual([
    400,
    'usernames can\'t be "choose" now: this server uses single sign-on. Nothing changed.',
  ]);
  const join = (sub: string, email: string) =>
    s.erga(
      calling(
        "https://erga.example/auth/sso?next=/documents",
        {
          kind: "person",
          p: "sso",
          sub,
          email,
          name: "New Person",
          i: Date.now(),
          e: Math.floor(Date.now() / 1000) + 3600,
        },
        { redirect: "manual" }
      )
    );
  // First sign-in with free email prefix: skips /auth/username and creates the account immediately.
  const first = await join("sub-pete", "Pete@Example.com");
  expect([first.status, first.headers.get("location")]).toEqual([302, "/documents"]);
  expect((await dir.identities.find("sso", "sub-pete"))?.login).toBe("pete");
  // Collision with an existing username: sends them to /auth/username with pete2 offered (no silent rename).
  const second = await join("sub-pete-2", "pete@other.example");
  expect([second.status, second.headers.get("location")]).toEqual([302, "/auth/username"]);
  expect(await dir.identities.find("sso", "sub-pete-2")).toBeNull();
  const cookie = second.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const page = await (
    await s.erga(
      calling(
        "https://erga.example/auth/username",
        {
          kind: "person",
          p: "sso",
          sub: "sub-pete-2",
          email: "pete@other.example",
          name: "Other Pete",
          i: Date.now(),
          e: Math.floor(Date.now() / 1000) + 3600,
        },
        { headers: { Cookie: cookie } }
      )
    )
  ).text();
  expect(page).toContain("The Erga account <b>pete</b> is already taken.");
  expect(page).toContain('name="username" value="pete2"');
});
