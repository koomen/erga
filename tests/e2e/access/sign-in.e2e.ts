// Sign in: who may sign in, the first sign-in, the account corner, and sign out and in.
//
// Two journeys. The first is on a server of this file's own, because its checks change who may use the whole server:
// the sign-in page with one provider and with two, people that an admin adds before their first sign-in, and the
// access rules (a Google Workspace, a GitHub organization, Anyone's level), how a new account gets its username, and a
// new server's setup page. The
// second is one new person on the shared server: the username step, the account corner, the editor's Share card and pencil, sign out and sign in.
// Sign-ins go through local development's pretend provider (/auth/dev), which takes the same steps as GitHub's and
// Google's answers. The admin is DEV_LOGIN ("tester").
//
// A1, budget 11 s (tests/e2e/budget.ts). The risk it covers: A person cannot sign in, or a person who may not, can. A
// new server's setup page does not open its rows, or does not take its GitHub app.
import { agentClosed, expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { runTool } from "../helpers/tools";
import { corner, editorUp, getter, inFrames, inPage, newDoc, plain, servePictures, signedOutCookie, soon, unique, where } from "./access";
import { clickOn } from "../helpers/press";
import { markOf } from "../helpers/save-mark";

const [s, own] = await Promise.all([servers.main(), servers.of("sign-in")]);

journey("who may sign in, on a server of its own", () => {
  let page: Page, root: string;
  const id = unique("");
  const path = () => new URL(page.url()).pathname;
  /** A sign-in through the pretend provider, which comes back to /documents. */
  const signIn = (q: string) => page.goto(`${root}/auth/dev?${q}&next=/documents`);
  /** The username step: the person chooses `name`, and the account is made. */
  const join = async (name: string) => {
    expect(path()).toBe("/auth/username");
    await page.fill("#username", name);
    await page.click("form.username button");
    await until(() => path() == "/documents", 10_000, `${name}'s account made`);
  };
  /** What /new answers to the person signed in on the page: where it goes, or its status. */
  const makes = async () => {
    const r = await page.request.get(`${root}/new`, { maxRedirects: 0 });
    return r.status() == 302 ? new URL(r.headers().location, root).pathname : String(r.status());
  };

  test("one provider on: the sign-in page goes straight to it; two on: a button for each, readable in light and dark", async ({ tab }) => {
    page = tab.page;
    await page.addInitScript(() => {
      if (window.top == window) (window as unknown as { __ergaTimescale?: number }).__ergaTimescale = 0.25;
    });
    root = own.root;
    const one = await getter(root)("/auth/sign-in?next=%2Fdocuments");
    expect(one.status).toBe(302);
    expect(one.headers.get("location")).toBe("/auth/github?next=%2Fdocuments");

    expect((await runTool(root, "set_sign_in", { provider: "google", action: "on" })).status).toBe(200);
    await page.goto(`${root}/auth/sign-in?next=%2Fdocuments`);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const buttons = await page.$$eval("a.provider", (as) =>
        as.map((a) => {
          const c = getComputedStyle(a);
          return {
            text: a.textContent!.trim(),
            href: a.getAttribute("href"),
            color: c.color,
            background: c.backgroundColor,
            logo: a.querySelector("svg")?.getBoundingClientRect().width ?? 0,
          };
        })
      );
      expect(buttons.map((b) => [b.text, b.href])).toEqual([
        ["Continue with GitHub", "/auth/github?next=%2Fdocuments"],
        ["Continue with Google", "/auth/google?next=%2Fdocuments"],
      ]);
      for (const b of buttons) {
        expect(b.logo, `${scheme}, ${b.text}: its logo shows`).toBeGreaterThan(0);
        expect(b.color, `${scheme}, ${b.text}: its text shows on its background`).not.toBe(b.background);
      }
    }
    expect(await page.textContent("main h1")).toBe("Sign in to Erga");
    expect(await page.textContent("main")).not.toContain("same account");
    // After Cancel on a provider's page (the callback sends her back here): the page says so, above the same buttons.
    await page.goto(`${root}/auth/sign-in?next=%2Fdocuments&canceled`);
    expect((await page.innerText("main")).split("\n").filter(Boolean)).toEqual([
      "Sign in to Erga",
      "You canceled the sign-in attempt. Try again or choose another way.",
      "Continue with GitHub",
      "Continue with Google",
    ]);
  });

  test("signed out, a private document and an address with no document give the same page; the GitHub button signs in", async () => {
    // The same instructions and buttons for any address, whether a document exists there or not.
    const made = (await newDoc(root)).address;
    await page.context().addCookies([{ name: signedOutCookie(own), value: "1", url: root }]);
    // A fetcher may stop at the redirect, follow it, or read just the Markdown left after dropping scripts.
    const url = root + made + "?edit";
    const redirect = await page.request.get(url, { maxRedirects: 0 });
    expect(redirect.status()).toBe(302);
    expect(redirect.headers()["cache-control"]).toBe("no-store");
    const html = await (await page.request.get(url)).text();
    const markdown = await page.evaluate((source) => {
      const doc = new DOMParser().parseFromString(source, "text/html");
      // Pandoc reads main and keeps its styles and provider logos as raw HTML.
      const main = doc.querySelector("main")!;
      for (const el of main.querySelectorAll("script,template,noscript,[hidden]")) el.remove();
      for (const el of main.querySelectorAll("style,svg")) el.replaceWith(el.outerHTML);
      for (const code of main.querySelectorAll("code")) code.replaceWith("`" + code.textContent + "`");
      return main.textContent!;
    }, html);
    for (const body of [await redirect.text(), html, markdown.slice(0, 500)]) {
      expect(body).toContain("Erga document");
      expect(body).toContain(root + "/llms.txt");
      expect(body).toContain(`erga-bridge connect '${url}'`);
    }
    const shown = [];
    for (const address of [made, "/nobody/nothing-here"]) {
      await page.goto(`${root}${address}`);
      expect(path()).toBe("/auth/sign-in");
      expect((await page.innerText("main")).split("\n").filter(Boolean)).toEqual([
        `This is an Erga document. Agents, read ${root}/llms.txt to install the bridge, then run erga-bridge connect '${root}${address}'`,
        "Sign in to open this document",
        `${new URL(root).host}${address}`,
        "Continue with GitHub",
        "Continue with Google",
      ]);
      shown.push((await page.innerHTML("main")).replaceAll(address, "ADDRESS").replaceAll(encodeURIComponent(address), "ADDRESS"));
    }
    expect(shown[1]).toBe(shown[0]);
    // The help comes first in Markdown, but people see it below both sign-in buttons.
    const misplaced = [];
    for (const size of [{ width: 360, height: 740 }, page.viewportSize()!]) {
      await page.setViewportSize(size);
      const { helpTop, buttonsBottom } = await page.evaluate(() => ({
        helpTop: document.querySelector(".agent-help")!.getBoundingClientRect().top,
        buttonsBottom: Math.max(...Array.from(document.querySelectorAll("a.provider"), (a) => a.getBoundingClientRect().bottom)),
      }));
      if (helpTop < buttonsBottom) misplaced.push({ width: size.width, helpTop, buttonsBottom });
    }
    expect(misplaced, "help above or overlapping a sign-in button").toEqual([]);
    // The GitHub button signs in (local development's sign-in) and comes back to the address asked for.
    await page.click("a.provider.github");
    await page.waitForURL(`${root}/nobody/nothing-here`);
    expect((await corner(page)).state).toBe("in");
    expect((await runTool(root, "set_sign_in", { provider: "google", action: "off" })).status).toBe(200);
  });

  test("an admin lists a person by provider account before their first sign-in, makes her an admin, and takes that away", async () => {
    // The listed people, under Sign-in's option "Only these people" (as a server starts), and the admins.
    const PEOPLE = "section.signin .users-section",
      ADMINS = "section.admins";
    const add = async (list: string, provider: string, handle: string) => {
      await page.selectOption(`${list} form.add-user select[name=provider]`, provider);
      await page.fill(`${list} form.add-user input[name=handle]`, handle);
      await page.click(`${list} form.add-user button`);
    };
    const hint = () => page.textContent(`${PEOPLE} .hint`);
    const ann = (list: string) => `${list} ol.users > li[data-login="ann${id}"]`;
    // Listed by the dotted, tagged form of her Gmail address, she signs in with the plain one: one mailbox (email-key.ts).
    const annSignsIn = () => signIn(`provider=google&subject=a${id}&handle=ann${id}@gmail.com&email=ann${id}@gmail.com`);
    await page.goto(`${root}/admin/access?user=tester`);
    expect(await page.isChecked('input[name="sign-in"][value=people]')).toBe(true);
    // A Google account by its email: it waits among the listed people. Its row comes as every admin's does, by the
    // news; the add's own answer is slow (held in the page until the admin has gone on).
    // Trap: hold it in the page, not with page.route: a route that ends as the page asks again leaves that request
    // with no answer.
    await page.evaluate(() => {
      const real = window.fetch;
      const go = new Promise<void>((r) => ((window as unknown as { answer: () => void }).answer = r));
      let first = true;
      window.fetch = (async (...a: Parameters<typeof fetch>) => {
        const hold = first && String(a[0]).includes("/api/tools/set_user");
        if (hold) first = false;
        const r = await real(...a);
        if (hold) await go;
        return r;
      }) as typeof fetch;
    });
    await add(PEOPLE, "google", `ann.${id}+erga@gmail.com`);
    const waiting = `${PEOPLE} ol.users > li.waiting:has(.handle:text-is("ann.${id}+erga@gmail.com"))`;
    await page.locator(waiting).waitFor();
    // A GitHub login GitHub doesn't know: refused, in place.
    await add(PEOPLE, "github", `no-such-${id}`);
    await until(async () => (await hint())?.includes("GitHub has no account"), 5000, "an unknown login refused");
    // The admin types the next one, and only now the first add's answer comes: the refusal still shows, and what is
    // typed stays. The dev server's admin (DEV_LOGIN): already an admin, said, not refused.
    await page.fill(`${PEOPLE} form.add-user input[name=handle]`, "tester");
    const settled = page.waitForResponse((r) => r.url().includes("/api/news/rows") && r.url().includes("person"));
    await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
    await settled;
    expect(await hint()).toContain("GitHub has no account");
    expect(await page.inputValue(`${PEOPLE} form.add-user input[name=handle]`)).toBe("tester");
    await page.click(`${PEOPLE} form.add-user button`);
    await until(async () => (await hint()) == "tester is already an admin.", 5000, "tester is already an admin");
    // Ann's first sign-in, with that email verified: her account is a user and she can create documents right away.
    await annSignsIn();
    await join(`ann${id}`);
    expect(await makes()).toMatch(new RegExp(`^/ann${id}/`));
    await page.goto(`${root}/admin/access?user=tester`);
    expect(await page.$(waiting)).toBeNull();
    await page.locator(ann(PEOPLE)).waitFor();
    // Add admin, with her address in yet another spelling (googlemail.com, dotted): her row comes to the admins, and
    // stays among the people who may sign in, where nobody removes an admin. Remove among the admins: she is a listed person again.
    await add(ADMINS, "google", `an.n${id}@googlemail.com`);
    await page.locator(ann(ADMINS)).waitFor();
    await page.locator(`${ann(PEOPLE)} .remove:disabled`).waitFor();
    await page.hover(ann(ADMINS));
    await page.click(`${ann(ADMINS)} .remove`);
    await page.locator(`${ann(PEOPLE)} .remove:enabled`).waitFor();
    await page.locator(ann(ADMINS)).waitFor({ state: "detached" });
    // The last admin stays one: tester's Remove is off, and the row says why.
    expect(await page.isDisabled(`${ADMINS} ol.users > li[data-login="tester"] .remove`)).toBe(true);
  });

  test("Only people in this group: its members sign in as users; anyone else is refused, a listed person too, and the page says nothing of the group", async () => {
    const hint = () => page.textContent("#rules-hint");
    const group = async (kind: string, value: string) => {
      await page.selectOption("form.add-rule select[name=kind]", kind);
      await page.fill("form.add-rule input[name=value]", value);
      await page.press("form.add-rule input[name=value]", "Enter");
    };
    const groupSaved = (kind: string, value: string) =>
      until(
        async () =>
          (await markOf(page)) == "saved" &&
          (await runTool<{ group: { kind: string; value: string } | null }>(root, "people", {})).result?.group?.value == value &&
          (await page.inputValue("form.add-rule select[name=kind]")) == kind,
        5000,
        `the group ${value} saved`
      );
    // As a server starts: only the listed people sign in, and no group is set.
    await page.goto(`${root}/admin/access?user=tester`);
    expect(await page.isVisible("form.add-rule")).toBe(false);
    // The option's line, with the pointer: its fields show under it, and the choice saves by itself.
    const chosen = page.waitForResponse((r) => r.url().includes("/api/tools/set_access"));
    await page.click(".choice[data-rule=group] .choice-head");
    await chosen;
    await until(async () => (await page.isVisible("form.add-rule")) && (await markOf(page)) == "saved", 5000, "the group's option chosen");
    expect(await page.isVisible("section.signin .users-section")).toBe(false);
    expect(await page.inputValue("form.add-rule input[name=value]")).toBe("");
    // A Workspace is named by its domain: one that isn't is refused, in place.
    await group("workspace", "not a domain");
    await until(async () => (await hint())?.includes("isn't a domain"), 5000, "a bad domain refused");
    await group("workspace", "example.org");
    await groupSaved("workspace", "example.org");
    // The Organization name, under the group: a Share dialog names everyone on the server by the group until it is
    // typed; it saves by itself.
    const named = async () =>
      (await runTool<{ organization: { name: string | null } | null }>(root, "people", {})).result?.organization?.name;
    expect([await named(), await page.inputValue("#set-organization_name")]).toEqual(["example.org", ""]);
    await page.click("#set-organization_name");
    await page.keyboard.type("Example Org");
    await page.keyboard.press("Tab");
    await until(async () => (await named()) == "Example Org" && (await markOf(page)) == "saved", 5000, "the Organization name saved");

    // A Workspace account of example.org (the group): signs in as a user and makes a new document.
    await signIn(AMY(id));
    await join(`amy${id}`);
    expect(await makes()).toMatch(new RegExp(`^/amy${id}/`));
    // The same email domain with no Workspace is a personal account: refused. The page says how she signed in and what
    // to do, and nothing of who may join: no Workspace, no domain, no organization.
    await signIn(BOB(id));
    expect((await page.innerText("main")).split("\n").filter(Boolean)).toEqual([
      "You need permission to join",
      `You signed in with Google as bob.${id}@example.org. Ask an admin of this Erga server to add you, then sign in again. Or sign in with another account.`,
    ]);
    // Ann is a listed person, and not of the group: only the group's people sign in now.
    await signIn(`provider=google&subject=a${id}&handle=ann.${id}@example.net&email=ann.${id}@example.net`);
    expect(await page.innerText("main")).toContain("You need permission to join");
    // How a new account gets its username, on the Sign-in page. Until an admin chooses, each new person chooses, as
    // Amy did. The email prefix can't be chosen here: what it requires is under it. With the keys: Arrow up from "Users
    // choose" passes it, to "GitHub username", which saves by itself.
    const option = (rule: string) => `li.usernames input[value=${rule}]`;
    await page.goto(`${root}/admin/auth?user=tester`);
    expect(await page.isChecked(option("choose"))).toBe(true);
    expect(await page.isDisabled(option("email"))).toBe(true);
    expect(await page.innerText("li.usernames label:has(input[value=email]) .why")).toBe(
      "Requires either SSO, or OAuth with Google as the only provider, and access limited to a single Google Workspace."
    );
    await page.focus(option("choose"));
    await page.keyboard.press("ArrowUp");
    await until(async () => (await page.isChecked(option("github"))) && (await markOf(page)) == "saved", 5000, "the rule saved");
    // One group: a GitHub organization, typed in its place, is the group now.
    await page.goto(`${root}/admin/access?user=tester`);
    expect(await page.inputValue("form.add-rule input[name=value]")).toBe("example.org");
    expect(await page.inputValue("#set-organization_name")).toBe("Example Org");
    await group("github_org", "acme");
    await groupSaved("github_org", "acme");
    // A member of acme: signs in as a user (can make documents). GitHub is the one way in here (Google is off), so Erga
    // names her account by her login, and she is on her documents at once: no username step.
    await signIn(`provider=github&subject=${Date.now()}&handle=Dee-${id}&group=acme`);
    await until(() => path() == "/documents", 10_000, "dee's account made, with no username step");
    expect((await corner(page)).label).toBe(`You (dee-${id})`);
    expect(await makes()).toMatch(new RegExp(`^/dee-${id}/`));
    // Not a member: refused, with the same page.
    await signIn(`provider=github&subject=${Date.now() + 1}&handle=eve-${id}&group=other`);
    expect(await page.innerText("main")).toContain(`You signed in with GitHub as eve-${id}. Ask an admin of this Erga server to add you`);
    expect(await page.innerText("main")).not.toMatch(/acme|example\.org|organization|Workspace/);
    // Amy's Workspace is the group no more: she is refused.
    await signIn(AMY(id));
    expect(await page.innerText("main")).toContain("You need permission to join");
  });

  test("Only these people lists the accounts an admin listed, each with Remove; Let anyone sign in lets a refused person in", async () => {
    await page.goto(`${root}/admin/access?user=tester`);
    await page.click('input[name="sign-in"][value=people]');
    await until(
      async () => (await markOf(page)) == "saved" && (await page.isVisible("section.signin .users-section")),
      5000,
      "the people's option"
    );
    // Amy and Dee came in through their groups: no row. Ann is listed; tester, an admin, may sign in too.
    const logins = (list: string) =>
      page.$$eval(`${list} ol.users > li[data-login]`, (ls) => ls.map((l) => (l as HTMLElement).dataset.login));
    expect(await logins("section.signin")).toEqual([`ann${id}`, "tester"]);
    expect(await logins("section.admins")).toEqual(["tester"]);
    // Ann signs in again; off the list (her row's Remove), she is refused.
    await signIn(`provider=google&subject=a${id}&handle=ann.${id}@example.net&email=ann.${id}@example.net`);
    await until(() => path() == "/documents", 10_000, "Ann signs in");
    await page.goto(`${root}/admin/access?user=tester`);
    await page.evaluate(() => {
      window.confirm = () => true;
    });
    const ann = `section.signin ol.users > li[data-login="ann${id}"]`;
    await page.hover(ann);
    await page.click(`${ann} .remove`);
    await page.locator(ann).waitFor({ state: "detached" });
    await signIn(`provider=google&subject=a${id}&handle=ann.${id}@example.net&email=ann.${id}@example.net`);
    expect(await page.innerText("main")).toContain("You need permission to join");
    // Let anyone sign in: Bob (a personal account) and Amy can both sign in and make documents.
    await page.goto(`${root}/admin/access?user=tester`);
    const saved = page.waitForResponse((r) => r.url().includes("/api/tools/set_access"));
    await page.click('input[name="sign-in"][value=anyone]');
    await saved;
    await until(
      async () => (await page.isChecked('input[name="sign-in"][value=anyone]')) && (await markOf(page)) == "saved",
      5000,
      "Let anyone sign in saved"
    );
    await signIn(BOB(id));
    await join(`bob${id}`);
    expect(await makes()).toMatch(new RegExp(`^/bob${id}/`));
    await signIn(AMY(id));
    await until(() => path() == "/documents", 10_000, "Amy signs in");
  });

  // (Cut list, brought back.) The values are the pretend GitHub's app (dev/vite-plugin.ts), which its live check accepts.
  test("an app's values typed on the Sign-in page save by themselves; the secret shows as its last 4 characters, with Replace and Remove; the GitHub card shows its new state in place, with the message", async () => {
    const CARD = 'section.server[data-provider="github"]';
    await page.goto(`${root}/admin/auth?user=tester`);
    await page.waitForSelector(CARD);
    // The first card is the mode (the deploy's: OAuth here), then a card for each provider.
    expect(await page.$$eval("section.auth > section", (cs) => cs.map((c) => (c as HTMLElement).dataset.mode ?? c.className).join())).toBe(
      "oauth,provider,provider"
    );
    expect(await page.$$eval("section.server", (cs) => cs.map((c) => (c as HTMLElement).dataset.provider).join())).toBe("github,google");
    const card = () =>
      page.evaluate((sel) => {
        const c = document.querySelector(sel)!;
        return {
          state: c.getAttribute("data-state"),
          id: c.querySelector(".client-id")?.textContent ?? null,
          hint: c.querySelector(".hint")?.textContent ?? "",
          clear: !!c.querySelector("button.clear"),
          stayed: !!(window as unknown as { stayed?: boolean }).stayed,
        };
      }, CARD);
    const before = await card();
    // A mark on this window: still here after each change, so the card came again in place, not with a load.
    await page.evaluate(() => {
      (window as unknown as { stayed: boolean }).stayed = true;
    });
    // Google's switch, with the keys: with two providers on, a GitHub username is one person's no more, so the page asks
    // first, with what will happen. Escape: the switch goes back, and the rule stays.
    const google = 'section.provider[data-provider="google"] input[role=switch]';
    const asked = () =>
      page
        .locator("dialog.proceed p")
        .innerText({ timeout: 100 })
        .catch(() => "");
    const now = async () => [
      await page.isChecked(google),
      await page.$eval("li.usernames input:checked", (i) => (i as HTMLInputElement).value),
      await page.isDisabled("li.usernames input[value=github]"),
    ];
    await page.focus(google);
    await page.keyboard.press("Space");
    await soon(asked).toBe(
      "Usernames are assigned based on GitHub username, which requires GitHub to be the only provider. If you proceed, each new user will choose their own username."
    );
    await page.keyboard.press("Escape");
    await soon(async () => [...(await now()), await markOf(page)]).toEqual([false, "github", false, "saved"]);
    // Enter, on Proceed: Google is on, each new user chooses, and the GitHub username can't be chosen.
    await page.focus(google);
    await page.keyboard.press("Space");
    await soon(asked).not.toBe("");
    await page.keyboard.press("Enter");
    await soon(now).toEqual([true, "choose", true]);
    // Google off again asks nothing: no rule is set. The GitHub username again, for the sign-in below.
    await page.focus(google);
    await page.keyboard.press("Space");
    await soon(now).toEqual([false, "choose", false]);
    await page.focus("li.usernames input[value=choose]");
    await page.keyboard.press("ArrowUp");
    await until(async () => (await now())[1] == "github" && (await markOf(page)) == "saved", 5000, "the rule saved again");
    // No Save button. The Client ID alone waits for the secret (the gray circle); with both, they save when the
    // typing pauses.
    expect(await page.locator(`${CARD} button:text-is("Save")`).count()).toBe(0);
    await page.fill(`${CARD} input[name=clientId]`, "Iv1.mockgithubapp0");
    await page.focus(`${CARD} input[name=secret]`);
    expect(await markOf(page)).toBe("saving");
    await page.keyboard.insertText("mock-github-client-secret");
    await soon(card).toEqual({
      state: "working",
      id: "Iv1.mockgithubapp0",
      hint: "GitHub accepts the values, and sign-in uses them now. Sign in with them to check the callback URL.",
      clear: true,
      stayed: true,
    });
    // The secret shows as its last 4 characters only, with Replace and Remove; the form to set other values is closed
    // until Replace, and Escape in it, with nothing typed, closes it again. The page never has the secret.
    expect(await page.textContent(`${CARD} .masked`)).toBe("•••• cret");
    expect(await page.locator(`${CARD} .secret-row button`).allInnerTexts()).toEqual(["Replace", "Remove"]);
    expect(await page.isHidden(`${CARD} form.configure`)).toBe(true);
    expect(await page.content()).not.toContain("mock-github-client-secret");
    await page.click(`${CARD} .replace`);
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name)).toBe("clientId");
    await page.keyboard.press("Escape");
    expect(await page.isHidden(`${CARD} form.configure`)).toBe(true);
    // A sign-in with them, in another tab: the gate's sign-in, GitHub's page (the pretend one, as Ada), the gate's
    // callback, which trades the code and signs her in one time. Then her list shows, and the next page asks no sign-in.
    const tab = await page.context().newPage();
    await tab.goto(`${root}/_edge/sign-in?idp=github&next=/documents`);
    expect(new URL(tab.url()).pathname).toBe("/__github/login/oauth/authorize");
    await tab.click("#authorize");
    await until(() => new URL(tab.url()).pathname == "/documents", 10_000, "signed in, and at her documents");
    await soon(async () => (await corner(tab)).label).toBe("You (Ada)");
    expect((await tab.request.get(`${root}/documents/archived`, { maxRedirects: 0 })).status()).toBe(200);
    await tab.close();
    // A replacement still waits for Test sign-in. Local dev login gives this admin another way in.
    await page.click(`${CARD} .replace`);
    await page.fill(`${CARD} input[name=clientId]`, "Iv1.mockgithubapp0");
    await page.fill(`${CARD} input[name=secret]`, "mock-rotated-github-secret-1234");
    await page.keyboard.press("Tab");
    const pending = page.locator(`${CARD} .pending`);
    await soon(() => pending.locator(".test").count()).toBe(1);
    expect(await page.textContent(`${CARD} .masked`)).toBe("•••• cret");
    expect(await pending.innerText()).toContain("People may be unable to sign in with GitHub");
    await pending.getByRole("button", { name: "Save without test sign-in" }).click();
    await soon(() => page.textContent(`${CARD} .masked`)).toBe("•••• 1234");
    expect(await pending.count()).toBe(0);
    expect(await page.content()).not.toContain("mock-rotated-github-secret-1234");
    // Remove asks first: yes.
    await page.evaluate(() => {
      window.confirm = () => true;
    });
    await page.click(`${CARD} button.clear`);
    await soon(card).toEqual({ ...before, hint: "Cleared: sign-in uses the deploy's values.", stayed: true });
  });

  test("a new server's setup page (local development shows it with no link): one row is open at a time; GitHub's button makes the app at GitHub, and the row is done", async () => {
    const rows = () =>
      page.$$eval("ol.steps details", (ds) =>
        ds.map(
          (d) => `${(d as HTMLElement).dataset.step} ${(d as HTMLElement).dataset.state}${(d as HTMLDetailsElement).open ? " open" : ""}`
        )
      );
    await page.goto(`${root}/setup`);
    expect(await rows()).toEqual(["github next open", "google next", "admin waiting"]);
    // A click on a row's title opens it, and closes the row that was open.
    await page.click("details[data-step=google] summary");
    expect(await rows()).toEqual(["github next", "google next open", "admin waiting"]);
    await page.click("details[data-step=github] summary");
    // The button posts the app's manifest to GitHub (the pretend one); Create comes back here, and the server keeps the app.
    await page.click("details[data-step=github] button");
    expect(new URL(page.url()).pathname).toBe("/__github/settings/apps/new");
    await page.click("#create");
    await until(() => new URL(page.url()).pathname == "/setup", 10_000, "back on the setup page");
    expect(await rows()).toEqual(["github done", "google optional", "admin next open"]);
    expect(await page.content()).not.toContain("mock-github-client-secret");
  });
});

/** The pretend Google's answers: Amy, of the Workspace example.org (her group); Bob, a personal account with the same email domain. */
const AMY = (id: string) => `provider=google&subject=g${id}&handle=amy.${id}@example.org&email=amy.${id}@example.org&group=example.org`;
const BOB = (id: string) => `provider=google&subject=h${id}&handle=bob.${id}@example.org&email=bob.${id}@example.org`;

journey("a new person signs in, uses the account corner, signs out and signs in", () => {
  let page: Page, root: string;
  const sub = unique("g"),
    name = unique("nia");
  const PICTURE = "https://lh3.googleusercontent.com/a/nia";
  // (Her picture's address as Google's sign-in gives it: at the pages' size.)
  const signIn = () =>
    `${root}/auth/dev?provider=google&subject=${sub}&handle=${encodeURIComponent(`Nia.Ray.${sub}@example.com`)}&email=${encodeURIComponent(`nia.${sub}@example.com`)}&name=Nia&picture=${encodeURIComponent(`${PICTURE}=s64-c`)}&next=/documents`;
  const path = () => new URL(page.url()).pathname;
  /** Her document: its editor address (a path, with ?edit). */
  let at: string;
  const visible = (sel: string) =>
    page.evaluate((s) => {
      const el = document.querySelector(s);
      return !!el && getComputedStyle(el).visibility != "hidden" && getComputedStyle(el).opacity == "1";
    }, sel);

  test("the first sign-in asks for a username, checks it as it is typed, and makes the account", async ({ tab }) => {
    page = tab.page;
    root = s.root;
    await servePictures(page);
    await agentClosed(page);
    await page.setViewportSize({ width: 1100, height: 720 });
    await page.goto(signIn());
    expect(path()).toBe("/auth/username");
    // Offered from the provider's name, made valid.
    expect(await page.inputValue("#username")).toBe(`nia-ray-${sub}`);
    const hint = () => page.textContent("#username-hint");
    // A reserved name (shared/reserved-names.ts) is refused as it's typed, and sent anyway, by the server: the page
    // says why, and nothing is made. The agent's name, and Erga's own in any case.
    const sent = async () => {
      const back = page.waitForResponse((r) => {
        const at = new URL(r.url());
        return at.pathname == "/auth/username" && !at.searchParams.has("check") && r.request().method() == "GET";
      });
      await page.click("form.username button");
      return (await back).status();
    };
    const shown = async () => [path(), await page.inputValue("#username"), await hint()];
    await page.fill("#username", "agent");
    await soon(hint).toBe('"agent" is reserved: choose another.');
    expect(await sent()).toBe(400);
    await soon(shown).toEqual(["/auth/username", "agent", '"agent" is reserved: choose another.']);
    await page.fill("#username", "Admin");
    await soon(hint).toBe('"admin" is reserved: choose another.');
    expect(await sent()).toBe(400);
    await soon(shown).toEqual(["/auth/username", "admin", '"admin" is reserved: choose another.']);
    await page.fill("#username", "tester");
    await until(async () => (await hint())?.includes("taken"), 5000, "a name in use is refused as it's typed");
    // Sent anyway: the page says why, and nothing is made.
    await page.click("form.username button");
    await until(async () => path() == "/auth/username" && (await hint())?.includes("taken"), 5000, "the server refuses it too");
    await page.fill("#username", name);
    await until(async () => (await hint())?.includes("is free"), 5000, "a free name is free");
    await page.click("form.username button");
    await until(() => path() == "/documents", 10_000, "made, and on to where they were going");
    await soon(async () => (await corner(page)).label).toBe("You (Nia)");
  });

  test("on her documents list, her picture in the upper right opens her menu; Escape closes it; with no picture, her initial", async () => {
    let c = await corner(page);
    expect(c.state).toBe("in");
    expect(c.img).toBe(`${PICTURE}=s64-c`);
    expect(c.rect!.x + c.rect!.w).toBeGreaterThan(1100 - 24);
    expect(c.rect!.y).toBeLessThan(24);
    await clickOn(page, "[data-erga-account] button");
    c = await corner(page);
    expect(c.open).toBe(true);
    expect(c.who).toContain(name);
    // She is no admin: her menu has no admin pages. It ends with the way out.
    const links = c.links.map((l) => l.href);
    expect(links).toEqual(expect.arrayContaining(["/documents", "#settings", "#feedback"]));
    expect(links).not.toContain("/admin");
    expect(links.at(-1)).toBe("/auth/logout");
    await page.keyboard.press("Escape");
    await soon(async () => (await corner(page)).open).toBe(false);
    await page.evaluate(() => document.querySelector("[data-erga-account] img")?.dispatchEvent(new Event("error")));
    c = await corner(page);
    expect(c.img).toBeNull();
    expect(c.initial).toBe("N");
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("[data-erga-account] button")!).backgroundColor)).not.toBe(
      "rgba(0, 0, 0, 0)"
    );
  });

  test("dark, the menu opens; at phone width the corner fits clear of the page's header, and its menu stays on screen", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await clickOn(page, "[data-erga-account] button");
    expect((await corner(page)).open).toBe(true);
    await page.keyboard.press("Escape");
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 760 });
    const c = await corner(page);
    expect(c.rect!.x + c.rect!.w).toBeLessThanOrEqual(390 - 12);
    const overlaps = () =>
      page.evaluate(() => {
        const a = document.querySelector("[data-erga-account] button")!.getBoundingClientRect();
        return [...document.querySelectorAll("main header > *")].some((e) => {
          const b = e.getBoundingClientRect();
          return b.right > a.left && b.left < a.right && b.bottom > a.top && b.top < a.bottom;
        });
      });
    expect(await overlaps(), "overlaps the header").toBe(false);
    await clickOn(page, "[data-erga-account] button");
    expect(
      await page.evaluate(() => {
        const r = document.querySelector(".erga-account-menu")!.getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth;
      })
    ).toBe(true);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1100, height: 720 });
  });

  test("her new document is under her username; in its editor her picture, far right, opens the menu, which stays open", async () => {
    await page.goto(`${root}/new`);
    await until(() => path().startsWith(`/${name}/`), 10_000, "a new document under the username");
    at = await where(page);
    await editorUp(page);
    // Its controls fade in: wait for where they end.
    await soon(() =>
      page.evaluate(() => {
        const b = document.querySelector("#me .avatar")!,
          r = b.getBoundingClientRect();
        return [r.right > 1100 - 30 && r.top < 30, b.querySelector("img")?.getAttribute("src")];
      })
    ).toEqual([true, `${PICTURE}=s64-c`]);
    // A press on the picture is a click: the browser doesn't drag it away.
    expect(
      await page.evaluate(() => {
        const img = document.querySelector<HTMLImageElement>("#me .avatar img")!;
        return { img: img.draggable, imgDrag: getComputedStyle(img).getPropertyValue("-webkit-user-drag") };
      })
    ).toEqual({ img: false, imgDrag: "none" });
    await clickOn(page, "#me .avatar");
    const menu = () =>
      page.evaluate(() => ({
        hidden: document.getElementById("account")!.hidden,
        expanded: document.querySelector("#me .avatar")!.getAttribute("aria-expanded"),
        links: [...document.querySelectorAll<HTMLAnchorElement>("#account a:not([hidden])")].map((a) => a.getAttribute("href")),
      }));
    const open = await menu();
    expect([open.hidden, open.expanded]).toEqual([false, "true"]);
    expect(open.links).toEqual(expect.arrayContaining(["/documents", "#settings", "#feedback", "/auth/logout"]));
    expect(open.links).not.toContain("/admin");
    // Stays open: the same after the frames that follow the click.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
    expect((await menu()).hidden).toBe(false);
    await page.keyboard.press("Escape");
    await soon(() => page.evaluate(() => document.getElementById("account")!.hidden)).toBe(true);
    // The pencil beside it is on, and goes to the viewer.
    expect(
      await page.evaluate(() => {
        const e = document.getElementById("btn-edit")!;
        return { pressed: e.getAttribute("aria-pressed"), hidden: e.hidden, href: e.getAttribute("href") };
      })
    ).toEqual({ pressed: "true", hidden: false, href: plain(at) });
  });

  test("the owner adds someone in the Share card, sees them with their role and picture, and takes them off", async () => {
    // Someone with no account on this server (the shared server has an "ada" once another journey signs her in).
    const ada = unique("ada");
    const people = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("#sharing-list li")].map((li) => ({
          who: li.querySelector(".who")!.firstChild!.textContent,
          note: li.querySelector(".who small")?.textContent ?? null,
          role: li.querySelector("select")?.value ?? null,
          picture: li.querySelector(".face img")?.getAttribute("src") ?? null,
        }))
      );
    await clickOn(page, "#btn-share");
    await until(
      () => page.evaluate(() => !document.getElementById("sharing")!.hidden && !!document.querySelector("#sharing-list li")),
      5000,
      "the Share button opens who has the document"
    );
    await page.evaluate((ada) => {
      const f = document.getElementById("sharing-add") as HTMLFormElement;
      (f.elements.namedItem("who") as HTMLInputElement).value = ada;
      (f.elements.namedItem("role") as HTMLSelectElement).value = "viewer";
      f.requestSubmit();
    }, ada);
    // Not everyone may sign in here: the card has the row for everyone on the server.
    expect(await page.isVisible("#sharing-org")).toBe(true);
    // Each person shows their own picture, as the header's avatar does: the owner hers; ada, with no account, none.
    // The row shows at once, before the server answers; its answer adds that she can't sign in yet. (The step read the
    // row once, at whichever of the two it found: on GitHub's machine the answer came first, one run in 80.)
    await soon(async () => (await people()).slice(1)).toEqual([{ who: ada, note: "can't sign in yet", role: "viewer", picture: null }]);
    expect((await people())[0]).toMatchObject({ note: "you", picture: `${PICTURE}=s64-c` });
    await page.evaluate(
      (ada) =>
        (
          [...document.querySelectorAll("#sharing-list li")]
            .find((li) => li.querySelector(".who")!.firstChild!.textContent == ada)!
            .querySelector(".remove") as HTMLElement
        ).click(),
      ada
    );
    await soon(async () => (await people()).length).toBe(1);
    // The controls, left to right up to her avatar: full screen, the zoom, edit, then the editor's own out of it to its right
    // (document settings, share), share with an agent, Documents, and More, which shows only where they would not fit.
    // No new document (+): Pete never used it.
    expect(
      await page.evaluate(() => [...document.querySelectorAll(".chrome-top .icon-btn:not([hidden])")].map((e) => e.id).join(" "))
    ).toBe("btn-full btn-zoom btn-export btn-edit btn-settings btn-share btn-agent-share btn-documents btn-more");
    await page.keyboard.press("Escape");
  });

  test("the pencil switches between viewing and editing without a reload, the document where it was; one Back then goes to the page before the document", async () => {
    const h1 = async () =>
      (
        await inPage<number | null>(
          page,
          `document.querySelector("h1") ? Math.round(document.querySelector("h1").getBoundingClientRect().top) : null`
        )
      ).find((t) => t != null) ?? null;
    // Neither the document nor anything around it bounces past its ends (macOS's rubber band), so the controls never move.
    const still = `getComputedStyle(document.documentElement).overscrollBehaviorY`;
    const bounce = async () =>
      [(await page.evaluate(still)) as string, ...(await inFrames<string>(page, still)), ...(await inPage<string>(page, still))].filter(
        (v) => v != null
      );
    const editingTop = await until(h1, 5000, "the page shows in the editor");
    for (const v of await bounce()) expect(v, "editing, overscroll").toBe("none");
    await page.evaluate(() => {
      (window as any).__samePage = true;
    });
    await clickOn(page, "#btn-edit");
    await until(
      async () => (await where(page)) == plain(at) && (await visible(".erga-view-buttons")) && !(await visible("#erga-editor")),
      5000,
      "the pencil goes back to the viewer"
    );
    await until(async () => (await h1()) != null, 5000, "the viewer's page shows");
    const viewing = await bounce();
    expect(viewing.length).toBeGreaterThanOrEqual(3);
    for (const v of viewing) expect(v, "viewing, overscroll").toBe("none");
    expect(await visible(".erga-crumbs"), "viewing, the viewer's breadcrumbs").toBe(true);
    expect(await page.evaluate(() => document.getElementById("doc-title")!.checkVisibility()), "viewing, the editor's title").toBe(false);
    expect(await h1()).toBe(editingTop);
    await clickOn(page, ".erga-edit-button");
    await until(
      async () =>
        (await where(page)) == at &&
        (await visible("#erga-editor")) &&
        (await page.evaluate(() => document.getElementById("doc-title")!.checkVisibility())),
      5000,
      "the pencil goes back into the editor"
    );
    expect(await page.evaluate(() => (window as any).__samePage === true), "neither reloaded the page").toBe(true);
    await page.evaluate(() => history.back());
    // (Before, each press of the pencil was an entry of its own: Back went to the viewer, then to the editor.)
    await until(() => path() == "/documents", 5000, "one Back leaves the document, for the documents page");
  });

  test("the next sign-in asks for no username; Sign out leaves nobody signed in, and Sign in comes back to the same page", async () => {
    await page.goto(signIn());
    await until(() => path() == "/documents", 10_000, "no username step the second time");
    await soon(async () => (await corner(page)).label).toBe("You (Nia)");
    // (Sign-out loads the gate's sign-out on the documents' site, in a hidden frame of its page.)
    const gate: string[] = [];
    page.on("response", (r) => void (r.url().includes("/_edge/sign-out") && gate.push(`${r.status()} ${r.url()}`)));
    await clickOn(page, "[data-erga-account] button");
    await clickOn(page, `.erga-account-menu a[href="/auth/logout"]`);
    await until(() => path() == "/", 10_000, "signing out goes to the homepage");
    // Under parent-fetch, pages origins carry no gate cookies so sign-out skips accept.<pages>/_edge/sign-out.
    expect(gate).toEqual([]);
    expect((await page.context().cookies()).filter((c) => /^(erga|member)_\d+$/.test(c.name))).toEqual([]);
    // Signed out: a person in a circle, whose menu has only Sign in.
    await page.goto(`${root}/nobody-here`);
    let c = await corner(page);
    expect([c.state, c.label, c.img]).toEqual(["out", "Sign in", null]);
    await clickOn(page, "[data-erga-account] button");
    c = await corner(page);
    expect(c.open).toBe(true);
    expect(c.links).toEqual([{ text: "Sign in", href: "/auth/sign-in?next=%2Fnobody-here" }]);
    // Dark, on a phone, it opens too.
    await page.keyboard.press("Escape");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 390, height: 760 });
    await clickOn(page, "[data-erga-account] button");
    expect((await corner(page)).open).toBe(true);
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1100, height: 720 });
    await clickOn(page, ".erga-account-sign-in");
    await until(async () => (await corner(page)).state == "in", 10_000, "signed in again");
    expect(path()).toBe("/nobody-here");
  });
});
