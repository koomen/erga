// The Document LLM API: a page calls a model as its visitor (window.ergaLLM, agents/page-llm.ts): who may, and the
// limits. The owner turns the API on in Document settings, and the page's script gets the model's text. The admin's
// switch turns the API off for every document, and the daily spend limit stops all calls. Someone signed out, who
// reads a document by its share link, never calls its model: the call gets "sign_in", and the viewer shows one sign-in
// dialog, which comes back to the page. A published site's pages have the model for a visitor signed out, where the
// owner lets all viewers and the admin's switch for viewers who aren't signed in is on: from its own pages only, with
// the page's token, up to the visitor's hour. The model is the scripted one: no real model.
//
// The admin's settings and the day's use are the whole server's, and other files use the server before this one. So
// the spend limit's step reads the day's use first, and each journey puts the settings back at its end.
//
// P1, budget 5 s (tests/e2e/budget.ts). The risk it covers: A page spends the owner's model budget for a visitor who
// may not, or past the limit.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import {
  ask,
  askIn,
  call,
  haikuCost,
  siteWithEssay,
  newDoc,
  owner,
  pageLlmOf,
  resetSetting,
  row,
  toErga,
  upload,
  setting,
  signInOpen,
  signInState,
  signOut,
  status,
  tokenIn,
  usage,
  usd,
  useToday,
} from "./model";
import { clickInPage, clickOn } from "../helpers/press";

const s = await servers.main();

journey("a document's page calls the model: its owner, the admin's limits, then someone signed out by its share link", () => {
  /** The document's tab, and the admin's tab on the Agents and models page (the same browser). */
  let page: Page, admin: Page;
  let doc: Awaited<ReturnType<typeof newDoc>>;
  test.afterAll(async () => {
    for (const key of [
      "document_llm_api",
      "document_llm_daily_usd",
      "document_llm_guests",
      "document_llm_max_tokens",
      "signed_out_links",
      "voice_pause_seconds",
    ])
      await resetSetting(s, key);
  });

  test("off at first; the owner turns it on in Document settings, and the page's script gets the model's text", async ({ tab }) => {
    page = tab.page;
    doc = await newDoc(s);
    await page.goto(`${doc.address}?edit`); // page load 1: the editor, with the page in its frame
    expect(await status(page)).toEqual({ on: false, model: null, signedIn: true });
    expect((await ask(page, "Hi")).code).toBe("off");
    // The owner ticks it in Document settings: Haiku, as it starts.
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready"))).toBe(true);
    await clickOn(page, "#btn-settings");
    // Advanced comes right after Sharing, closed: Template and Viewer settings are under its row.
    await page.locator("#ds-sharing + #ds-adv summary").waitFor();
    expect(await page.locator("#ds-llm-on").isVisible()).toBe(false);
    await page.locator("#ds-adv summary").click();
    await page.locator("#ds-llm-on").waitFor();
    // Make this a template: a tick makes the document the owner's own template, on the server.
    await expect.poll(() => page.locator("#ds-template-on").isEnabled()).toBe(true);
    await page.locator("#ds-template-on").click();
    await expect.poll(() => owner(s, "template_document", { document: doc.id })).toMatchObject({ is_template: true });
    // The owner is an admin: the box under it adds the document to the standard templates, after the question; the
    // tick taken off takes it off again.
    await page.locator("#ds-standard-on").click();
    expect((await page.locator("#ds-standard-ask").innerText()).replace(/\s+/g, " ")).toBe(
      "Everyone on this server will be able to copy this document, now and after later edits. Add for everyone Cancel"
    );
    expect((await owner<{ standard: boolean }>(s, "template_document", { document: doc.id })).standard).toBe(false);
    await page.locator("#ds-standard-add").click();
    await expect.poll(() => owner(s, "template_document", { document: doc.id })).toMatchObject({ standard: true });
    await page.locator("#ds-standard-on").click();
    await expect.poll(() => owner(s, "template_document", { document: doc.id })).toMatchObject({ standard: false });
    // For anyone who may edit: Clone this document, as a reader's Clone in the bar (the bars have no New menu).
    await expect.poll(() => page.locator("#ds-clone-link").isVisible()).toBe(true);
    expect(await page.locator("#ds-clone-link").evaluate((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      "Clone this document",
      `/new?from=${doc.id}`,
    ]);
    expect(await page.locator("#ds-llm-on").isChecked()).toBe(false);
    expect((await page.locator("#ds-llm").innerText()).trim()).toBe("Viewers have access to the Document LLM API");
    expect(await page.locator("#ds-llm-model").inputValue()).toBe("haiku");
    // Who may call it: only while it is on; signed-in viewers, as it starts.
    expect(await page.locator("#ds-llm-who").isVisible()).toBe(false);
    await page.locator("#ds-llm-on").click();
    await expect.poll(() => pageLlmOf(s, doc.id)).toMatchObject({ on: true, model: "haiku", who: "signed_in" });
    await expect.poll(() => page.locator("#ds-llm-who").isVisible()).toBe(true);
    expect(await page.locator("#ds-llm-who").inputValue()).toBe("signed_in");
    await page.locator("#ds-llm-who").selectOption("all");
    await expect.poll(() => pageLlmOf(s, doc.id)).toMatchObject({ on: true, model: "haiku", who: "all" });
    expect(await status(page)).toEqual({ on: true, model: "Haiku 5.5", signedIn: true });
    expect(await ask(page, '@script [{"text": "Hello from the model."}]')).toEqual({ text: "Hello from the model." });
    // Off again: "off". Then on, for the steps after.
    await owner(s, "share_document", { document: doc.id, llm_api: false });
    expect((await ask(page, "Hi")).code).toBe("off");
    await owner(s, "share_document", { document: doc.id, llm_api: true });
    expect(await pageLlmOf(s, doc.id)).toMatchObject({ on: true, who: "all" });
  });

  test("the admin's section: the API's switch turns it off for every document; the daily spend limit stops the calls at today's estimated cost; the view shows the use; 0 turns them off", async () => {
    // Today's use so far on this server: the calls of the step before, and other files'. All were Haiku's.
    const before = await useToday(s);
    const cost = haikuCost(before.inputTokens, before.outputTokens);
    expect(before.costUsd, "today's calls were all Haiku's").toBe(Math.round(cost * 1000) / 1000);
    // The admin page: the limit, $5 at first.
    admin = await page.context().newPage();
    await admin.goto(`${s.root}/admin/agents`); // page load 2: the Agents and models page, in a tab of its own
    // The section, with no secret of the deploy's on this page.
    const section = admin.locator("section.llm-api");
    expect((await section.innerText()).split(/\s*\n\s*/).slice(0, 4)).toEqual([
      "Document LLM API",
      "An LLM API that users can expose to their documents.",
      "Enable Document LLM API",
      "Users can turn on the API for specific documents.",
    ]);
    expect(await admin.locator(".deploy-secrets, [data-env=SECRETS_KEY]").count()).toBe(0);
    const limit = row(admin, "document_llm_daily_usd");
    // The switch, off: its other settings go, and the document's script gets "off"; on again, they are back.
    const enable = admin.locator("#set-document_llm_api");
    await enable.click();
    await expect.poll(() => setting(s, "document_llm_api")).toBe(false);
    expect([await limit.isVisible(), await admin.locator("li.llm-models").isVisible()]).toEqual([false, false]);
    expect(await ask(page, "Hi")).toMatchObject({ code: "off", message: "This server's admin turned the Document LLM API off." });
    await enable.click();
    await expect.poll(() => setting(s, "document_llm_api")).toBe(true);
    expect(await limit.locator(".key").innerText()).toBe("Document LLM API daily spend limit");
    expect(await limit.locator("input[name=value]").inputValue()).toBe("5");
    expect(await limit.locator(".unit").innerText()).toBe("US$");
    // The most tokens for an answer: 4096 at first; a new value saves as the focus leaves its field.
    const most = row(admin, "document_llm_max_tokens");
    expect((await most.locator(".about").innerText()).split(/\s*\n\s*/)).toEqual([
      "Most tokens for an answer",
      "The same for every model. A document's script can ask for less, never more.",
    ]);
    expect([await most.locator("input[name=value]").inputValue(), await most.locator(".unit").innerText()]).toEqual(["4096", "tokens"]);
    await most.locator("input[name=value]").fill("2000");
    await most.locator("input[name=value]").blur();
    await expect.poll(() => setting(s, "document_llm_max_tokens")).toBe(2000);
    // Voice Mode, on the same page: the pause before a voice turn is sent, 1 second at first, in tenths.
    expect(await admin.locator("#voice-mode-head").innerText()).toBe("Voice Mode");
    const pause = row(admin, "voice_pause_seconds");
    expect([await pause.locator("input[name=value]").inputValue(), await pause.locator(".unit").innerText()]).toEqual(["1", "seconds"]);
    await pause.locator("input[name=value]").fill("1.5");
    await pause.locator("input[name=value]").blur();
    await expect.poll(() => setting(s, "voice_pause_seconds")).toBe(1.5);
    expect(await usage(admin)).toContain(`Today: ${usd(cost)} of the daily limit of $5.00 (${before.limitUsed})`);
    // The admin sets the next cent above today's cost. With no cost before, that is one cent: what 20,000 of Haiku
    // 5.5's output tokens cost ($0.50 for a million).
    const to = (Math.floor(cost * 100 + 1e-6) + 1) / 100;
    const tokens = Math.ceil((to - cost) * 2_000_000 - 1e-6) + (cost > 0 ? 1 : 0);
    // (No Save button: the value saves as the focus leaves its field.)
    await limit.locator("input[name=value]").fill(String(to));
    await limit.locator("input[name=value]").blur();
    await expect.poll(() => setting(s, "document_llm_daily_usd")).toBe(to);
    // One call that uses all of it; the next gets "limit".
    expect(await ask(page, `@script [{"text": "One.", "tokens": ${tokens}}]`)).toEqual({ text: "One." });
    const stopped = await ask(page, '@script [{"text": "Two."}]');
    expect(stopped.code).toBe("limit");
    expect(stopped.message).toContain("spend limit for today");
    // The view: one call more, its tokens and cost, all of the limit, and the document (two calls: one in the step before).
    await admin.reload(); // page load 3
    const shown = await usage(admin);
    expect(shown).toContain(`Today: ${usd(to)} of the daily limit of $${to.toFixed(2)} (100%)`);
    expect(shown).toContain("The calls stop until midnight UTC.");
    expect(shown.split(/\s*\n\s*/).slice(0, 2)).toEqual(["Document LLM API Usage", expect.stringMatching(/^This Month \w+ \d{4}, UTC$/)]);
    // This month's documents, each with its spend, and the total.
    const n = (x: number) => x.toLocaleString("en-US");
    expect(await admin.locator(".use-docs thead th").allInnerTexts()).toEqual([
      "Document",
      "Calls",
      "Input tokens",
      "Output tokens",
      "Spend",
    ]);
    expect(await admin.locator(".use-docs tfoot :is(th, td)").allInnerTexts()).toEqual([
      "Total",
      n(before.calls + 1),
      n(before.inputTokens),
      n(before.outputTokens + tokens),
      usd(to),
    ]);
    const mine = admin.locator(".use-docs tbody tr", { has: admin.locator(`a[href^="${doc.path}"]`) });
    expect((await mine.locator("td").allInnerTexts()).join(" ")).toBe(`2 0 ${n(tokens)} ${usd(haikuCost(0, tokens))}`);
    // The admin's agent reads the same.
    expect(await useToday(s)).toMatchObject({
      calls: before.calls + 1,
      inputTokens: before.inputTokens,
      outputTokens: before.outputTokens + tokens,
      costUsd: to,
      limitUsd: to,
      limitUsed: "100%",
    });
    // 0: no call runs.
    await limit.locator("input[name=value]").fill("0");
    await limit.locator("input[name=value]").blur();
    await expect.poll(() => setting(s, "document_llm_daily_usd")).toBe(0);
    await admin.reload(); // page load 4
    expect(await usage(admin)).toContain("No call runs (daily spend limit $0).");
    expect(await status(page)).toMatchObject({ on: false });
    expect((await ask(page, "Hi")).code).toBe("off");
    // The limit of the start again, for the steps after.
    await resetSetting(s, "document_llm_daily_usd");
    expect(await status(page)).toMatchObject({ on: true });
  });

  test("the admin's switch for viewers who aren't signed in saves as it is clicked; someone signed in is no such viewer", async () => {
    const guests = admin.locator("#set-document_llm_guests");
    expect(await row(admin, "document_llm_guests").locator(".key").innerText()).toBe("Unauthenticated viewers can access Document LLM API");
    expect(await guests.isChecked()).toBe(true);
    await guests.click();
    await expect.poll(() => setting(s, "document_llm_guests")).toBe(false);
    expect(await ask(page, '@script [{"text": "Hello, Ada."}]')).toEqual({ text: "Hello, Ada." });
    await guests.click();
    await expect.poll(() => setting(s, "document_llm_guests")).toBe(true);
    await admin.close();
  });

  test("someone signed out reads the document by its share link: each call of the model gets sign_in, and the viewer shows one sign-in dialog, which comes back to the page", async () => {
    // (Signed out, a document opens by its share link alone, where the admin lets that: the Access page's switch.)
    await owner(s, "set_access", { action: "signed_out", on: true });
    const { link } = await owner<{ link: string }>(s, "share_document", { document: doc.id, login: "/s", role: "viewer" });
    await signOut(page, s);
    await page.goto(link); // page load 5: the viewer, signed out
    await expect.poll(() => new URL(page.url()).pathname).toBe(doc.path);
    expect(await status(page)).toEqual({ on: false, model: null, signedIn: false });
    const frame = page.frameLocator("#frame");
    // Three calls at once: each gets sign_in, and the viewer (not the page) shows one dialog.
    const codes = await frame
      .locator("body")
      .evaluate(() =>
        Promise.all([1, 2, 3].map(() => window.ergaLLM!.ask({ messages: [{ role: "user", content: "Hi" }] }).catch((e) => e.code)))
      );
    expect(codes).toEqual(["sign_in", "sign_in", "sign_in"]);
    const open = {
      hosts: 1,
      open: true,
      choices: [["Continue with GitHub", `/auth/github?next=${encodeURIComponent(doc.path)}`]],
    };
    await expect.poll(() => signInState(page)).toEqual(open);
    // Escape closes it; so do its close button and a click outside it.
    await page.keyboard.press("Escape");
    await expect.poll(() => signInOpen(page)).toBe(false);
    expect((await ask(page, "Hi")).code).toBe("sign_in");
    await expect.poll(() => signInState(page)).toEqual(open);
    await page.locator("erga-sign-in").getByRole("button", { name: "Close" }).click();
    await expect.poll(() => signInOpen(page)).toBe(false);
    // The page's own Sign in button: ergaLLM.signIn() shows the same dialog.
    await frame.locator("body").evaluate(() => {
      const b = document.body.appendChild(document.createElement("button"));
      b.id = "sign-in-test";
      b.textContent = "Sign in";
      b.onclick = () => window.ergaLLM!.signIn();
    });
    await clickInPage(page, frame.locator("#sign-in-test"));
    await expect.poll(() => signInOpen(page)).toBe(true);
    await page.mouse.click(5, page.viewportSize()!.height - 5);
    await expect.poll(() => signInOpen(page)).toBe(false);
    // Continue with GitHub: Erga's sign-in, which comes back to the same page and place. (The journey ends at the
    // request: the sign-in itself does not load.)
    await clickInPage(page, frame.locator("#sign-in-test"));
    await expect.poll(() => signInOpen(page)).toBe(true);
    await page.route("**/auth/github*", (route) => route.abort("aborted"));
    const signIn = page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).pathname == "/auth/github");
    await page.locator("erga-sign-in a.provider.github").click();
    expect(new URL((await signIn).url()).searchParams.get("next")).toBe(doc.path);
  });
});

journey("a published site's model, for a visitor signed out", () => {
  let home: string;
  // The Erga domain is the whole server's: the files after this one get the default homepage there again.
  test.afterAll(async () => void (await toErga(s)));

  test("it refuses a call from elsewhere, without its page's token, or over the visitor's hour", async () => {
    home = await siteWithEssay(s);
    const token = await tokenIn(s, "/essays/essay.html");
    expect(token).toBeTruthy();
    expect(await tokenIn(s, "/")).toBeTruthy();
    const ip = { "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 250)}` };
    // From the page: answered.
    expect(await call(s, { document: home, token }, ip)).toEqual({ status: 200, text: "Hi." });
    // From another site: Origin, or the browser's Sec-Fetch-Site.
    expect((await call(s, { document: home, token }, { ...ip, Origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await call(s, { document: home, token }, { ...ip, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    // No token, or one that is not this server's.
    expect(await call(s, { document: home }, ip)).toMatchObject({ status: 403, error: "Reload this page to use the Document LLM API." });
    expect((await call(s, { document: home, token: token!.replace(/\.[\w-]+$/, ".AAAA") }, ip)).status).toBe(403);
    expect((await call(s, { document: home, token: "AAAA.AAAA" }, ip)).status).toBe(403);
    // Signed-in viewers only (share_document llm_api_who): sign_in, even from the page.
    await owner(s, "share_document", { document: home, llm_api_who: "signed_in" });
    expect(await call(s, { document: home, token }, ip)).toMatchObject({ status: 401, code: "sign_in" });
    await owner(s, "share_document", { document: home, llm_api_who: "all" });
    // The admin's switch for viewers who aren't signed in, off: sign_in, also where the owner lets all viewers.
    await owner(s, "set_setting", { key: "document_llm_guests", value: false });
    expect(await call(s, { document: home, token }, ip)).toMatchObject({ status: 401, code: "sign_in" });
    await resetSetting(s, "document_llm_guests");
    // Another document's model: never signed out, also one shared with everyone on the server and open to all viewers.
    const other = await upload(s, { "index.html": "<h1>Other</h1>" });
    await owner(s, "share_document", { document: other, llm_api: true, llm_api_who: "all" });
    await owner(s, "share_document", { document: other, login: "*", role: "viewer" });
    expect(await call(s, { document: other, token }, ip)).toMatchObject({ status: 401, code: "sign_in" });
    // Users can't share by link: the published site is public all the same, and its visitors still call the model.
    await owner(s, "set_setting", { key: "public_sharing", value: false });
    expect(await call(s, { document: home, token }, ip)).toEqual({ status: 200, text: "Hi." });
    await owner(s, "set_setting", { key: "public_sharing", value: true });
    // One answer that used the visitor's whole hour (PAGE_LLM_LIMITS.guest.tokens: 30,000); then "limit".
    const long = { document: home, token, messages: [{ role: "user", content: '@script [{"text": "Long.", "tokens": 30000}]' }] };
    expect(await call(s, long, ip)).toEqual({ status: 200, text: "Long." });
    expect(await call(s, { document: home, token }, ip)).toMatchObject({ status: 429, code: "limit" });
    // Another visitor (another IP address) still may.
    expect(await call(s, { document: home, token }, { "x-forwarded-for": "198.51.100.7" })).toEqual({ status: 200, text: "Hi." });
  });

  test("every page of the published site has ergaLLM, which answers where the document's API is on", async ({ tab }) => {
    const p = tab.page;
    await owner(s, "share_document", { document: home, llm_api: false });
    await signOut(p, s);
    await p.goto(`${s.root}/`); // page load 1: the published page
    expect(await p.locator("h1").textContent()).toBe("Home with an essay");
    expect((await askIn(p, "Hi")).code).toBe("off");
    await p.goto(`${s.root}/essays/essay.html`); // page load 2: a page in a folder
    expect(await p.locator("h1").textContent()).toBe("The essay");
    // Before the page's own scripts.
    expect(await p.evaluate(() => (window as unknown as { early: boolean }).early)).toBe(true);
    expect(await p.evaluate(() => window.ergaLLM!.status())).toEqual({ on: false, model: null, signedIn: false });
    expect((await askIn(p, "Hi")).code).toBe("off");
    await owner(s, "share_document", { document: home, llm_api: true });
    expect(await askIn(p, '@script [{"text": "Hello from the essay."}]')).toEqual({ text: "Hello from the essay." });
    await p.goto(`${s.root}/`); // page load 3: the published page again
    expect(await askIn(p, '@script [{"text": "Hello from home."}]')).toEqual({ text: "Hello from home." });
  });
});
