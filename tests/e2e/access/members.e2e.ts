// A members-only server (the setting SSO: the gate signs people in at the organization's sign-in, here the pretend one,
// tests/mocks/sso-mock.ts): a new member's first sign-in is named by their address's prefix, with no username step; a
// prefix that an account holds goes to the username step. (The setting's value there: dev/oracles/gate/identity-laws.ts.)
//
// A6, budget 0.5 s (tests/e2e/budget.ts). The risk it covers: On a members-only server (SSO), a new member whose
// address's prefix is free is asked to choose a username, or is not named by the prefix; one whose prefix an account
// holds is not asked, or is not offered the next free name.
import { MOCK_SSO, MOCK_SSO_SETTING } from "../../mocks/sso-mock";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { corner, soon, unique } from "./access";

const own = await servers.of("members", { env: { SSO: MOCK_SSO_SETTING, SSO_CLIENT_SECRET: "local-secret" } });

journey("a members-only server: a new member is named by their address's prefix", () => {
  let page: Page;
  const root = own?.root;
  const dee = unique("dee");
  const path = () => new URL(page.url()).pathname;
  /** Signed out, then in at the organization's sign-in as `address`, typed there, from /documents. */
  const signIn = async (address: string) => {
    await page.context().clearCookies();
    await page.goto(`${root}/documents`);
    await until(() => path() == "/__sso/authorize", 10_000, "the organization's sign-in");
    await page.fill("input[name=email]", address);
    await page.keyboard.press("Enter");
  };

  test("a new member's first sign-in lands on her documents under her address's prefix, with no username step", async ({ tab }) => {
    page = tab.page;
    // The gate sends the browser on to the organization's sign-in, at its own address (https): here, the dev server's
    // pretend one. (A route sees only the first address of a redirect: it follows the gate's on this server itself.)
    await page.route(`${root}/documents`, async (r) => {
      // (As the browser asks for a page: what the gate reads to send it to a sign-in, not a 401.)
      const headers = { ...r.request().headers(), "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
      let answer = await r.fetch({ maxRedirects: 0, headers });
      const next = () => new URL(answer.headers().location ?? "", root);
      while (answer.status() == 302 && next().origin == root) answer = await page.request.get(next().href, { maxRedirects: 0, headers });
      if (answer.status() != 302) return r.fulfill({ response: answer });
      expect(next().origin).toBe(MOCK_SSO.issuer);
      await r.fulfill({ status: 302, headers: { location: `${root}/__sso${next().pathname}${next().search}` } });
    });
    await signIn(`${dee}@example.com`);
    // (The username step would stay until she chose: she is on her documents at once.)
    await until(() => path() == "/documents", 10_000, "her documents");
    await soon(async () => (await corner(page)).state).toBe("in");
    expect((await corner(page)).who).toBe(dee);
  });

  test("a second member whose prefix an account holds chooses at the username step, which offers the next free name", async () => {
    await signIn(`${dee}@other.example.com`);
    await until(() => path() == "/auth/username", 10_000, "the username step");
    expect(await page.textContent("#username-hint")).toContain(`The Erga account ${dee} is already taken.`);
    expect(await page.inputValue("#username")).toBe(`${dee}2`);
  });
});
