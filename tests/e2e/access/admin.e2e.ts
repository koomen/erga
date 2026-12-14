// The admin pages: one journey of an admin (DEV_LOGIN, "tester"), on a server of this file's own, because it changes
// the list of users, the settings and the access rules of the whole server, and reads the whole server's counts.
// The path: the admin pages as one page. A link shows the next page in place, styled. Users, Settings, Access and the
// Changelog follow changes that an agent makes with an admin token, with no reload. Feedback sent from the account
// menu comes to the Feedback page, unresolved, where the admin resolves it and their agent reopens it; the page's switch
// turns Send feedback off and on. Deploy
// shows the server's own deploys: Deploy on a commit asks the server's deployer, played here by the deployer's own code,
// and its job shows as it runs. Analytics shows the day's counts. Then the
// editor (the admin pages' bars look as its bars, Send feedback works from a document, and the agent's feedback has the
// page's context while the setting feedback_context is on), and the pages in dark mode.
//
// A4, budget 8.5 s (tests/e2e/budget.ts). The risk it covers: An admin page does not save a setting, or shows old
// values; a setting is not on the page of what it governs; the Deploy page does not ask the deployer, or does not show
// its job, or says two things of a deployer with no token, or does not say the deployer's state, its code and its last
// update of it, or says "no release yet" of a commit whose release runs at GitHub. A feedback from the agent lacks the
// page, the keys or the HTML at the caret. An admin page draws a line between things (a rule, a row divider, a table
// line), wide or on a phone.
import * as Effect from "effect/Effect";
import { readControl, startOf, takeAsk, writeLook } from "../../../deploy/deployer/control";
import { openJob, writeSpec } from "../../../deploy/deployer/instance";
import { deployerSql } from "../helpers/deployer";
import { openEditor } from "../helpers/editor";
import { agentClosed, expect, journey, servers, settle, test, until, type Page } from "../helpers/fixtures";
import { hold } from "../helpers/hold";
import { joinRoom } from "../helpers/room";
import { runTool } from "../helpers/tools";
import { answered, say, script } from "../agent/panel";
import { editorUp, mint, newDoc, soon, unique } from "./access";
import { clickOn } from "../helpers/press";
import { markCard, markOf, marksSeen, markThere, watchMark } from "../helpers/save-mark";

// (The scripted model: the agent's pane is on the pages.)
// (It runs the release 222222222222: the Deploy page's live commit. Its deploy facts name a Worker, so it has a
// deployer to give a token: the dev server's pretend one, dev/vite-plugin.ts.)
const own = await servers.of("admin", {
  env: {
    ERGA_AGENT_MODEL: "script",
    ERGA_VERSION: "2".repeat(12),
    ERGA_DEPLOY: JSON.stringify({ account: "0123456789abcdef0123456789abcdef", worker: "erga" }),
  },
});

/** The buttons' bar's and the agent's glass, and their boxes, by the bar's selector in the page (the editor's, or an app page's). */
const looks = (page: Page, sel: string) =>
  page.evaluate((sel) => {
    const look = (s: string) => {
      const el = document.querySelector(s)!,
        c = getComputedStyle(el),
        r = el.getBoundingClientRect();
      return {
        background: c.backgroundImage + " " + c.backgroundColor,
        shadow: c.boxShadow,
        border: `${c.borderTopWidth} ${c.borderTopStyle} ${c.borderTopColor}`,
        radius: c.borderTopLeftRadius,
        blur: c.backdropFilter,
        box: [r.top, r.height].map((v) => Math.round(v * 2) / 2),
      };
    };
    const fab = document.querySelector(".agent-fab")!.getBoundingClientRect();
    return { right: look(sel), agent: look(".agent-glass"), fab: [fab.left, fab.width, fab.height] };
  }, sel);
const APP = ".erga-view-buttons";

journey("an admin on the admin pages", () => {
  let page: Page;
  const root = own?.root;
  /** The admin pages' bars and agent, in light mode. */
  let admin: Awaited<ReturnType<typeof looks>>;
  /** An agent with an admin token: a change made elsewhere. */
  let token: string;
  const agent = async <T = any>(name: string, args: Record<string, unknown> = {}) => {
    const r = await runTool<T>(root, name, args, { token });
    expect(r.status, `${name}: ${r.error}`).toBe(200);
    return r.result!;
  };
  const READERS = Array.from({ length: 12 }, (_, i) => `reader${String(i + 1).padStart(2, "0")}`);
  /** How many more times each of the last three readers opens the document: they are the most active, in this order. */
  const AGAIN = { reader12: 3, reader11: 2, reader10: 1 };
  const VIEWS = 12 + 3 + 2 + 1;
  /** Each of the last 7 days (UTC), as the server counted it. */
  const days = async () =>
    (await runTool(root, "analytics", { days: 7 })).result.days as { date: string; views: number; edits: number; activePeople: number }[];
  /**
   * The day of the first step, which has the views: by the server's clock, not the test's. It is the last day, but for
   * a run that goes past midnight (UTC): then it is the day before, and the last day has no views.
   */
  const theDay = async () => {
    const all = await days();
    return all.find((d) => d.views) ?? all.at(-1)!;
  };
  /** The feedback an admin's agent reads: the unresolved ones, or the resolved. */
  const feedback = async (status?: "resolved") =>
    (
      await agent<{
        feedback: {
          id: string;
          text: string;
          from: object | null;
          page: string | null;
          status: string;
          context?: { page: string; html: string; htmlFrom: number; line: number; keys: string };
        }[];
      }>("feedback", status ? { status } : {})
    ).feedback;
  /**
   * A link of the sidebar shows another admin page in place: its path, and what the page has. (`plain`: Playwright's
   * click, which adds no listener to the window: the first step counts the window's listeners.)
   */
  const go = async (path: string, shows: string, plain = false) => {
    const link = `.admin-side a[href="${path}"]`;
    await (plain ? page.click(link) : clickOn(page, link));
    await page.waitForSelector(shows);
  };
  /** The mark on this window is still here: the pages came in place, not with a load. */
  const stayed = () => page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed === true);
  /** A design token's colour on the page. */
  const tokenColour = (name: string) =>
    page.evaluate((name) => {
      const el = document.body.appendChild(document.createElement("i"));
      el.style.color = `var(${name})`;
      const c = getComputedStyle(el).color;
      el.remove();
      return c;
    }, name);
  /** Types the lines in the open feedback dialog with real keys, sends them, and closes the thanks. */
  const sendFeedback = async (lines: string[]) => {
    await page.waitForSelector("#erga-feedback[open] textarea");
    // The text box has the keys at once.
    expect(await page.evaluate(() => document.activeElement?.matches("#erga-feedback textarea"))).toBe(true);
    for (const [i, line] of lines.entries()) {
      if (i) await page.keyboard.press("Shift+Enter");
      await page.keyboard.type(line);
    }
    await clickOn(page, "#erga-feedback .send");
    await soon(() => page.evaluate(() => document.querySelector<HTMLElement>("#erga-feedback .thanks")!.innerText)).toContain(
      "Thanks, sent."
    );
    await clickOn(page, "#erga-feedback .done");
    await soon(() => page.evaluate(() => document.querySelector<HTMLDialogElement>("#erga-feedback")!.open)).toBe(false);
  };

  // A page shown in place once kept the first page's style: API keys showed its rows without their look.
  test("a link from one admin page to another shows the new page styled, in place", async ({ tab }) => {
    page = tab.page;
    tab.strict = true;
    token = await mint(root, null, { label: "Admin's agent", scope: "admin" });
    // For the Analytics step, later: twelve people read a shared document, and the admin edits it in its room (one
    // edit, counted when its version is cut: the last person who may edit leaves). Each reader opens it one time,
    // the oldest account first; then the last three open it again (AGAIN).
    const doc = await newDoc(root);
    expect((await runTool(root, "share_document", { document: doc.id, login: "*", role: "viewer" })).ok).toBe(true);
    const writer = await joinRoom(`${root}/d/${doc.id}`, "tester");
    writer.insertAfter("<p>", "Ship it. ");
    await until(
      async () => (await (await fetch(`${root}/d/${doc.id}/doc/index.html`)).text()).includes("Ship it."),
      5000,
      "the edit in the room"
    );
    writer.leave();
    const opens = async (login: string) => expect((await fetch(`${root}${doc.address}?user=${login}`)).status).toBe(200);
    for (const login of READERS) await opens(login);
    await Promise.all(Object.entries(AGAIN).flatMap(([login, n]) => Array.from({ length: n }, () => opens(login))));

    await page.setViewportSize({ width: 1200, height: 760 });
    await page.addInitScript(() => {
      if (window.top == window) (window as unknown as { __ergaTimescale?: number }).__ergaTimescale = 0.25;
    });
    await agentClosed(page);
    await page.goto(`${root}/admin/changes`);
    await settle(page);
    // The Changelog hears a change and asks for its row. The answer comes late: after the next page shows. It once
    // threw there (the Changelog's empty line is not on that page).
    const rows = await hold(page, { url: /\/api\/news\/rows/ });
    admin = await looks(page, APP);
    // The sidebar: each page is one thing an admin governs, with every setting of it. No Settings page, no Users page.
    expect(await page.locator("#admin-side a .label").allInnerTexts()).toEqual([
      "Analytics",
      "Sign-in",
      "Access",
      "Documents",
      "Agents and models",
      "Feedback",
      "Deploy",
      "Changelog",
      "About",
    ]);
    // A mark on this window, for the steps after: still here after the links, so the pages came in place.
    // Also check that SPA navigation adds no duplicate window press listeners or extra /api/news sockets.
    await page.evaluate(() => {
      const w = window as unknown as {
        stayed: boolean;
        __pressAdded: number;
        __newsPeak: number;
        __restoreSpy: () => void;
      };
      w.stayed = true;
      w.__pressAdded = 0;
      w.__newsPeak = 0;
      const newsSockets: WebSocket[] = [];
      const origAdd = window.addEventListener.bind(window);
      const OrigWS = window.WebSocket;
      window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type == "pointerdown") w.__pressAdded++;
        return origAdd(type, listener, opts);
      }) as typeof window.addEventListener;
      window.WebSocket = new Proxy(OrigWS, {
        construct(target, args: [string | URL, ...(string | string[])[]]) {
          const ws = new target(...args);
          if (String(args[0]).includes("/api/news")) {
            newsSockets.push(ws);
            w.__newsPeak = Math.max(w.__newsPeak, newsSockets.filter((s) => s.readyState < WebSocket.CLOSING).length);
          }
          return ws;
        },
      });
      w.__restoreSpy = () => {
        window.addEventListener = origAdd;
        window.WebSocket = OrigWS;
      };
    });
    await agent("set_setting", { key: "max_project_gb", value: 6 });
    await soon(() => rows.seen()).toBe(1);
    await go("/admin/agents", "li.provider .about", true);
    await rows.pass();
    await rows.end();
    expect(
      await page.evaluate(() => {
        const name = getComputedStyle(document.querySelector("li.provider .key")!),
          row = getComputedStyle(document.querySelector("ol.rows > li.provider")!);
        return { weight: name.fontWeight, row: row.display, columns: row.gridTemplateColumns.split(" ").length };
      })
    ).toEqual({ weight: "600", row: "grid", columns: 2 });
    await go("/admin/auth", ".switch .track", true);
    // A switch is the editor's blue when on and its grey when off (the app's tokens --caret and --rule).
    const colours = await page.evaluate(() => {
      // One switch, on and then off (in the page only: no change event, so nothing is sent), without its transition.
      const input = document.querySelector<HTMLInputElement>(".switch input:checked")!,
        track = input.nextElementSibling as HTMLElement;
      track.style.transition = "none";
      const on = getComputedStyle(track).backgroundColor;
      input.checked = false;
      const off = getComputedStyle(track).backgroundColor;
      input.checked = true;
      track.style.transition = "";
      return { width: getComputedStyle(track).width, on, off };
    });
    expect(colours).toEqual({ width: "34px", on: await tokenColour("--caret"), off: await tokenColour("--rule") });
    await go("/admin/access", "ol.users > li", true);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("ol.users > li")!).display)).toBe("grid");
    // The bars and the agent stay as they were, on the page that came in place.
    expect(await looks(page, APP)).toEqual(admin);
    expect(await stayed()).toBe(true);
    expect(
      await page.evaluate(() => {
        const w = window as unknown as { __pressAdded: number; __newsPeak: number; __restoreSpy: () => void };
        w.__restoreSpy();
        return { pressAdded: w.__pressAdded, newsPeak: w.__newsPeak };
      })
    ).toEqual({ pressAdded: 0, newsPeak: 1 });
    // Back, with the focus in the page that goes: it goes to the heading of the page that comes.
    await page.focus("main.admin-main :is(a[href], button, input, select)");
    await page.goBack();
    await expect
      .poll(() => page.evaluate(() => [location.pathname == "/admin/access", document.activeElement?.id]))
      .toEqual([false, "page-head"]);
    await page.goForward();
    await page.waitForSelector("ol.users > li");
  });

  test("the listed people and the admins follow an agent's changes as they are made: a person added, made an admin, removed", async () => {
    // The same lists all along: a reload, even in place, would make them again without this mark.
    const marks = () =>
      page.evaluate(() => [...document.querySelectorAll<HTMLElement>("ol.users")].map((l) => l.dataset.mark ?? "").join());
    await page.evaluate(() => {
      for (const l of document.querySelectorAll<HTMLElement>("ol.users")) l.dataset.mark = "same";
    });
    const login = unique("u");
    /** Their rows as shown (someone added who hasn't signed in yet): each one's live key and its list (an admin is in both), or "" when there's none. */
    const row = () =>
      page.evaluate(
        (login) =>
          [...document.querySelectorAll<HTMLElement>("ol.users > li")]
            .filter((li) => li.querySelector<HTMLElement>(".title")!.textContent == login)
            .map((li) => `${li.dataset.live} ${li.closest("section.admins") ? "admin" : "user"}`)
            .join(),
        login
      );
    const added = await agent<{ person: { person: number } }>("set_user", {
      action: "add",
      provider: "github",
      handle: login,
      role: "user",
    });
    const person = added.person.person;
    await soon(row).toBe(`person:${person} user`);
    await agent("set_user", { action: "role", person, role: "admin" });
    await soon(row).toBe(`person:${person} user,person:${person} admin`);
    // Someone who waits comes after every account in the list, as the page shows them when it loads.
    const after = () =>
      page.evaluate((person) => {
        const li = document.querySelector<HTMLElement>(`ol.users > li[data-person="${person}"]`)!;
        const rows = [...li.parentElement!.children];
        return rows.slice(rows.indexOf(li)).every((r) => r.hasAttribute("data-person")) && rows.some((r) => r.hasAttribute("data-login"));
      }, person);
    expect(await after()).toBe(true);
    await agent("set_user", { action: "remove", person });
    await soon(row).toBe("");
    expect(await marks()).toBe("same,same");
  });

  test("Documents, Agents and models and Access follow an agent's changes: a setting's value, No limit, the group, who can sign in, the public switch", async () => {
    await go("/admin/documents", 'li[data-live="setting:delete_docs_after_hours"]');
    const hours = () =>
      page.evaluate(
        () => document.querySelector<HTMLInputElement>('li[data-live="setting:delete_docs_after_hours"] input[name=value]')!.value
      );
    expect(await hours()).not.toBe("7");
    // A number has no spin buttons.
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("#set-max_file_mb")!).appearance)).toBe("textfield");
    await agent("set_setting", { key: "delete_docs_after_hours", value: 7 });
    await soon(hours).toBe("7");
    // Agents: the daily token limit. The admin picks "No limit" and saves, and the server has no limit; the agent's
    // reset brings the default back to the page.
    const tokens = 'li[data-live="setting:agent_daily_tokens"]';
    await go("/admin/agents", tokens);
    const limit = async () =>
      (await agent<{ settings: { key: string; value: unknown }[] }>("settings")).settings.find((e) => e.key == "agent_daily_tokens")!.value;
    // (No Save button: the choice saves as it changes.)
    await page.selectOption(`${tokens} select.mode`, { label: "No limit" });
    await soon(limit).toBe(null);
    await agent("set_setting", { key: "agent_daily_tokens", reset: true });
    await soon(() => page.evaluate((s) => document.querySelector<HTMLSelectElement>(`${s} select.mode`)!.value, tokens)).toBe("after");

    // Access: the group the agent sets shows in its field; who can sign in and sharing publicly, set by the agent, show so.
    await go("/admin/access", "ol.users > li");
    const org = unique("org");
    const group = () => page.inputValue("form.add-rule input[name=value]");
    /** As the page shows them: who can sign in (the chosen option, whose fields alone show), and public sharing. */
    const access = () =>
      page.evaluate(() => {
        const rule = document.querySelector<HTMLInputElement>('input[name="sign-in"]:checked')!.value;
        const open = [...document.querySelectorAll<HTMLElement>(".choice")].filter(
          (c) => c.querySelector(".choice-body")?.getClientRects().length
        );
        const pub = document.getElementById("public-sharing") as HTMLInputElement;
        return `${rule} ${open.map((c) => c.dataset.rule).join()} ${pub.checked ? "on" : "off"}`;
      });
    await agent("set_access", { action: "group", kind: "github_org", value: org });
    await soon(group).toBe(org);
    // Local development starts with only the listed people signing in, and public sharing on. The two change independently.
    expect(await access()).toBe("people people on");
    await agent("set_access", { action: "sign_in", rule: "anyone" });
    await soon(access).toBe("anyone  on");
    await agent("set_access", { action: "public", on: false });
    await soon(access).toBe("anyone  off");
    await agent("set_access", { action: "sign_in", rule: "group" });
    await soon(access).toBe("group group off");
    await agent("set_access", { action: "public", on: true });
    await soon(access).toBe("group group on");
    // While the person is in the group's field, a group set elsewhere waits; it shows as the focus leaves the field.
    const other = unique("org");
    await page.focus("form.add-rule input[name=value]");
    await agent("set_access", { action: "group", kind: "github_org", value: other });
    await soon(() => page.evaluate(() => document.querySelector<HTMLElement>("ol.signin-state li")!.dataset.value)).toBe(other);
    expect(await group()).toBe(org);
    await page.keyboard.press("Tab");
    await soon(group).toBe(other);
    await agent("set_access", { action: "sign_in", rule: "people" });
    await soon(access).toBe("people people on");
    expect(await stayed()).toBe(true);
  });

  test("a setting saves by itself, with no Save button: the mark is the circle, then the check; a refused value stays in its field, with the red x and Try again", async () => {
    const row = 'li[data-live="setting:max_file_mb"]',
      field = `${row} input[name=value]`;
    await go("/admin/documents", row);
    const onServer = async () =>
      (await agent<{ settings: { key: string; value: unknown }[] }>("settings")).settings.find((e) => e.key == "max_file_mb")!.value;
    expect(await page.locator('main button:text-is("Save")').count()).toBe(0);
    // Before a change there is no mark.
    expect(await markOf(page)).toBe("saved");
    expect(await markThere(page)).toBe(false);
    await watchMark(page);
    // Typed with real keys: the circle at the first key; saved when the typing pauses, with the focus still in the field.
    await page.click(field);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("6");
    expect(await markOf(page)).toBe("saving");
    await soon(onServer).toBe(6);
    await soon(() => markOf(page)).toBe("saved");
    expect(await marksSeen(page)).toEqual(["saving", "saved"]);
    expect(await page.evaluate((f) => document.activeElement == document.querySelector(f), field)).toBe(true);
    // The server refuses the next save. The focus leaves the field: the red x, the reason under the field, and the
    // person's value still in it; the server keeps the old one.
    await page.route(
      "**/api/tools/set_setting*",
      // (An answer that refuses, with no failed request: the browser logs none.)
      (route) => route.fulfill({ json: { ok: false, error: "The server is busy: try again." } }),
      { times: 1 }
    );
    await page.keyboard.type("4");
    await page.keyboard.press("Tab");
    await soon(() => markOf(page)).toBe("error");
    // The mark is left of the buttons' bar: it touches the bar's left side.
    expect(
      await page.evaluate(() => {
        const m = document.querySelector("#save-state .save-mark")!.getBoundingClientRect(),
          bar = document.querySelector(".erga-view-buttons")!.getBoundingClientRect();
        return m.width > 0 && Math.abs(bar.left - m.right) <= 1;
      })
    ).toBe(true);
    expect(await page.inputValue(field)).toBe("64");
    expect(await page.innerText(`${row} .hint`)).toBe("The server is busy: try again.");
    expect(await onServer()).toBe(6);
    // A click on the red x: its card says what failed, in place. Try again saves the value.
    expect(await markCard(page)).toBeNull();
    await clickOn(page, "#save-state .save-mark");
    await soon(() => markCard(page)).toBe(
      "Largest file not saved\n\nThe server is busy: try again. The field keeps your value.\n\nTry again"
    );
    await clickOn(page, "#save-card .save-retry");
    await soon(onServer).toBe(64);
    await soon(() => markOf(page)).toBe("saved");
    expect(await page.innerText(`${row} .hint`)).toBe("");
    await agent("set_setting", { key: "max_file_mb", reset: true });
    await soon(() => page.inputValue(field)).not.toBe("64");
  });

  test("the Changelog shows each change at the top as it is made", async () => {
    await go("/admin/changes", "ol.changes > li");
    const top = () => page.evaluate(() => document.querySelector<HTMLElement>("ol.changes > li")!.innerText);
    const other = unique("u");
    await agent("set_user", { action: "add", provider: "github", handle: other, role: "user" });
    await soon(top).toContain(other);
    // The group's change says which group was added.
    const group = unique("org");
    await agent("set_access", { action: "group", kind: "github_org", value: group });
    await soon(top).toContain(`${group} added`);
  });

  test("Send feedback in the account menu: type, Send, thanks; the Feedback page lists it with the sender's name, unresolved; Resolve saves by itself and moves it to Resolved; the agent reopens it", async () => {
    await clickOn(page, "[data-erga-account] button");
    await clickOn(page, "#erga-account-menu a[href='#feedback']");
    await page.waitForSelector("#erga-feedback[open]");
    // The menu closes behind it.
    expect(await page.evaluate(() => document.getElementById("erga-account-menu")!.hidden)).toBe(true);
    expect(await page.textContent("#erga-feedback")).toContain("Your text goes to this server's admins, who see that it is from you.");
    const first = `The documents list should sort by name, and keep the order I chose ${Date.now()}`,
      text = `${first}\nAnd remember it.`;
    await sendFeedback(text.split("\n"));

    // The admins' Feedback page: the text and the page it came from, under Unresolved, with who sent it; nothing is resolved.
    await go("/admin/feedback", `.feedback li:has-text("${first}")`);
    const lists = () =>
      page.evaluate(() => {
        const rows = (status: string) =>
          [...document.querySelectorAll<HTMLElement>(`.feedback[data-status=${status}] > li`)].map((li) => ({
            // (The words, also of a row in the closed list.)
            text: li.querySelector(".text")!.textContent,
            page: li.querySelector(".page")?.textContent,
            from: li.querySelector(".from .name")!.textContent,
            button: li.querySelector("button")!.textContent,
          }));
        const resolved = document.querySelector<HTMLDetailsElement>("details.resolved")!;
        return {
          unresolved: rows("unresolved"),
          none: document.querySelector<HTMLElement>(".feedback-lists .changes-empty")!.offsetWidth > 0,
          resolved: resolved.offsetWidth
            ? { line: resolved.querySelector("summary")!.innerText, open: resolved.open, rows: rows("resolved") }
            : null,
        };
      });
    expect(await lists()).toEqual({
      unresolved: [{ text, page: "/admin/changes", from: "tester", button: "Resolve" }],
      none: false,
      resolved: null,
    });
    // The admin's agent reads the same, with who sent it.
    const [sent] = await feedback();
    expect([sent.text, sent.page, sent.status]).toEqual([text, "/admin/changes", "unresolved"]);
    expect(sent.from).toEqual({ login: "tester", name: "tester" });

    // Resolve: it saves by itself (the save mark), and the message goes under Resolved, which is closed until a click.
    await watchMark(page);
    await clickOn(page, ".feedback[data-status=unresolved] button.resolve");
    await soon(lists).toEqual({
      unresolved: [],
      none: true,
      resolved: { line: "Resolved (1)", open: false, rows: [{ text, page: "/admin/changes", from: "tester", button: "Reopen" }] },
    });
    await soon(() => markOf(page)).toBe("saved");
    expect(await marksSeen(page)).toEqual(["saving", "saved"]);
    expect(await feedback()).toEqual([]);
    expect(await feedback("resolved")).toEqual([{ ...sent, status: "resolved" }]);
    await clickOn(page, "details.resolved summary");
    await page.waitForSelector(".feedback[data-status=resolved] button.resolve:visible");

    // The admin's agent says that it is not resolved after all: the page, shown again, has it under Unresolved.
    expect(await agent<object>("set_feedback", { id: sent.id, status: "unresolved" })).toEqual(sent);
    await go("/admin/changes", "ol.changes");
    await go("/admin/feedback", `.feedback[data-status=unresolved] li:has-text("${first}")`);
    expect(await lists()).toEqual({
      unresolved: [{ text, page: "/admin/changes", from: "tester", button: "Resolve" }],
      none: false,
      resolved: null,
    });
    expect(await stayed()).toBe(true);
  });

  test("the Feedback page's switch: off, a signed-in person has no Send feedback and the server takes no message; on again, it is back", async () => {
    // (The Feedback page is open, from the step before.) A click on the switch saves it, with no Save button.
    const flip = async () => {
      const saved = page.waitForResponse((r) => r.url().includes("/api/tools/set_setting"));
      await clickOn(page, "li[data-key=feedback] .switch .track");
      await saved;
    };
    expect(await page.isChecked("#set-feedback")).toBe(true);
    await flip();
    // The page of someone signed in who is no admin, as the server gives it: their account menu has no Send feedback.
    const list = async () => (await fetch(`${root}/documents?user=reader01`)).text();
    const off = await list();
    expect(off).toContain('<a href="#settings">Settings</a>');
    expect(off).not.toContain("#feedback");
    const refused = await runTool(root, "send_feedback", { text: "Not now" }, { user: "reader01" });
    expect([refused.status, refused.error]).toEqual([403, "Feedback is off on this server."]);
    // The admin's page: the switch is off, and the message kept before stays.
    expect(await page.isChecked("#set-feedback")).toBe(false);
    expect(await page.locator(".feedback li").count()).toBe(1);
    // On again: the link is back in that person's page (the editor's menu sends feedback, two steps on).
    await flip();
    expect(await list()).toContain('<a href="#feedback">Send feedback</a>');
    expect(await stayed()).toBe(true);
  });

  test("Deploy: a commit whose release runs at GitHub says so, with a link to its run; with no token the row waits for one and each control is off; with one, Deploy on a commit asks the server's deployer; its job shows as it runs and when it ends, with its log; the deployer's status says its state, its code and its last update of it; the switch sets auto-deploy, and the row and the token's section say the same; About has the repository, the branch, the commit and its release", async () => {
    const sql = deployerSql(own!);
    const run = Effect.runPromise;
    const sha = (n: number) => String(n).repeat(40);
    // The instance's spec, and its deployer's look at GitHub: the head has a release, and the server runs the commit before it.
    await run(
      writeSpec(sql, {
        repo: "github.com/example/erga",
        branch: "main",
        target: {
          kind: "cloudflare",
          account: "0123456789abcdef0123456789abcdef",
          worker: "erga",
          database: "erga",
          app: { kind: "domain", zoneName: "example.com", hostname: "example.com" },
          pages: { kind: "zone", zoneName: "example-pages.com" },
        },
        settings: {},
        secrets: [],
      })
    );
    const at = Date.now();
    const released = [3, 2, 1].map((n) => ({
      sha: sha(n),
      title: `Change ${n}`,
      at: at - (4 - n) * 3_600_000,
      release: "released" as const,
    }));
    // A newer commit has no release yet: GitHub (a pretend one, for the tab's life) builds it since 3 minutes.
    const commits = [{ sha: sha(4), title: "Change 4", at: at - 240_000, release: "none" as const }, ...released];
    const buildJob = {
      name: "build",
      status: "in_progress",
      conclusion: null,
      started_at: new Date(at - 200_000).toISOString(),
      html_url: "https://github.com/example/erga/actions/runs/7/job/8",
    };
    const jobsOf = (url: string) => (url.includes(`/example/erga/commits/${sha(4)}/check-runs`) ? [buildJob] : []);
    await page.route(/^https:\/\/api\.github\.com\//, (r) => r.fulfill({ json: { check_runs: jobsOf(r.request().url()) } }));
    await run(writeLook(sql, { head: sha(4), error: null, commits }));
    // (Auto-deploy for every commit, as a machine sets it: bun erga track --auto-deploy commits.)
    await run(sql("UPDATE deploy_control SET auto = 1, auto_mode = 'commits' WHERE id = 1", []));
    await go("/admin/deploy", `.ops-view .row[data-sha="${sha(3)}"]`);
    const text = (selector: string) => page.evaluate((s) => document.querySelector<HTMLElement>(s)?.innerText ?? "", selector);
    // The page asked GitHub from the browser: the row says that the release runs, and links to its run.
    await soon(() => text(`.row[data-sha="${sha(4)}"] .deps`)).toBe("release running 3m");
    expect(await page.getAttribute(`.row[data-sha="${sha(4)}"] .deps a`, "href")).toBe("https://github.com/example/erga/actions/runs/7");
    // The deployer holds no token yet. The page says one thing: the row waits for a token, with the saved mode still
    // marked, and its control, Deploy and Roll back are off. The token's section says what a token starts.
    const row = () =>
      page.evaluate(() => ({
        says: document.querySelector<HTMLElement>('[data-control="auto-mode"] .desc')!.innerText,
        saved: document.querySelector<HTMLElement>('#auto-deploy [aria-checked="true"]')!.innerText,
        off: document.querySelectorAll("#auto-deploy button:disabled, .ops-view :is([data-deploy], [data-rollback]):disabled").length,
        token: document.querySelector<HTMLElement>("#token-live")!.innerText,
      }));
    expect(await row()).toEqual({
      says: "Add a token below. Will deploy every commit on main.",
      saved: "Every commit",
      // (The three modes, Deploy on two rows, and Roll back.)
      off: 6,
      token: "No token set. Once set, auto-deploys every commit on main.",
    });
    // The section "Deployer" says the same of its state, and which code it runs: an older release's than the server's.
    const status = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("#deployer-live dd")].map((d) => `${d.dataset.status}: ${d.innerText}`)
      );
    const CODE = ["code: 111111111111 (server runs 222222222222)", "update: Never (installed manually)"];
    expect(await status()).toEqual(["state: Waiting for token", "look: Just now", ...CODE]);
    // A person pastes a token, with real keys. The deployer takes it: the page comes back with each control on, and
    // the row and the section say what the saved mode does.
    await clickOn(page, '.deployer-token input[name="token"]');
    await page.keyboard.type("a-token-for-the-worker");
    await page.keyboard.press("Enter");
    await page.waitForSelector('#token-live [data-deployer="ready"]');
    expect(await row()).toEqual({
      says: "Deploys every commit on main.",
      saved: "Every commit",
      off: 0,
      token: "Token set. Auto-deploys every commit on main.",
    });
    expect(await status()).toEqual(["state: Ready", "look: Just now", ...CODE]);
    // (The token's form loaded the page: the window's mark goes on it again.)
    await page.evaluate(() => void ((window as unknown as { stayed: boolean }).stayed = true));
    expect(await text(`.row[data-sha="${sha(2)}"] .dep.live`)).toContain("live");
    // The head's Deploy asks first; its answer goes to the deployer, which has no address: the page says that it waits.
    // (The press comes after the page's script is up: the row says GitHub's answer again. Before that, Deploy does
    // nothing. The script came some 5 ms before the press: on a busy machine the press was first, 4 gate runs in a day.)
    await soon(() => text(`.row[data-sha="${sha(4)}"] .deps`)).toBe("release running 3m");
    await clickOn(page, `.row[data-sha="${sha(3)}"] [data-deploy]`);
    await soon(() => text(".confirm:popover-open")).toContain("Deploy 3333333 Change 3 to");
    await clickOn(page, ".confirm [data-go]");
    await soon(() => text(".job.running")).toContain("requested by tester");
    // The deployer's look: it takes the lock with the ask's job, takes the ask, and deploys. The page follows by itself.
    const ask = (await run(readControl(sql)))!.ask!;
    expect(ask).toMatchObject({ kind: "deploy", sha: sha(3), by: "tester" });
    const job = await run(openJob(sql, startOf(ask)));
    expect(await run(takeAsk(sql, ask))).toBe(true);
    job.commit(sha(3));
    job.line("Worker: done");
    expect(await job.end({ at: "done" })).toBeNull();
    // (After its deploy, the deployer gives itself the release's deployer code, and says so: the pretend one, as told.)
    const renewed = { at: Date.now(), version: sha(3).slice(0, 12), why: null };
    await fetch(`${own!.root}/__deployer`, { method: "PUT", body: JSON.stringify({ version: renewed.version, renewed }) });
    await soon(() => text("a.job.ok"), 5000).toContain("from the app, by tester");
    await clickOn(page, "a.job.ok");
    await soon(() => text(".logs")).toContain("Worker: done");
    // The 3-way auto-deploy control saves by itself, and the deployer reads it at its next look.
    await clickOn(page, 'a.tab[href="/admin/deploy"]');
    await page.waitForSelector("#auto-deploy");
    // The status follows the deployer: its code is the release that it deployed, by its own update.
    await soon(async () => (await status()).slice(2)).toEqual([
      "code: 333333333333 (server runs 222222222222)",
      "update: Just now (333333333333)",
    ]);
    await clickOn(page, '#auto-deploy [data-auto-mode="releases"]');
    await soon(async () => (await run(readControl(sql)))?.autoMode).toBe("releases");
    // The row and the token's section follow the mode, at the click and after the page draws itself again.
    const each = "tagged releases (vX.Y.Z) of the repository.";
    await soon(row).toMatchObject({ says: `Deploys ${each}`, saved: "Releases only", token: `Token set. Auto-deploys ${each}` });
    await clickOn(page, '#auto-deploy [data-auto-mode="off"]');
    await soon(async () => (await run(readControl(sql)))?.autoMode).toBe("off");
    await soon(row).toMatchObject({
      says: "Manual only.",
      token: "Token set. Auto-deploy is off.",
    });
    // About, the last link of the sidebar: the spec's repository and branch, the commit that the server runs (as the
    // deployer's look saw it), and the release tag that GitHub (the pretend one) has at that commit.
    await go("/admin/about", ".server dl");
    const about = (await text(".server dl")).split("\n").map((line) => line.trim());
    expect(about.slice(0, 7)).toEqual(["Repository", "github.com/example/erga", "Branch", "main", "Commit", "222222222222", "Change 2"]);
    expect(about.slice(-2)).toEqual(["Release", "v0.2.0"]);
    expect(await page.getAttribute('[data-about="release"] a', "href")).toBe("https://github.com/example/erga/releases/tag/v0.2.0");
    expect(await stayed()).toBe(true);
  });

  // Pete, 2026-12-13: "Redesign admin pages to get rid of all of the horizontal lines." Space, bands and the type's
  // weight make the structure (client/styles/admin.css); a border is a control's or nothing.
  test("no admin page draws a line between things: no rule, row divider or table line, wide or on a phone", async () => {
    const before = page.viewportSize()!;
    /** Each element in the page that draws a line: an hr, a chart's line, or a top or bottom border with no side border. */
    const lines = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("main.admin-main, main.admin-main *, .admin-side, .admin-side *")].flatMap((el) => {
          const c = getComputedStyle(el),
            r = el.getBoundingClientRect(),
            drawn = (side: string) =>
              parseFloat(c.getPropertyValue(`border-${side}-width`)) > 0 && c.getPropertyValue(`border-${side}-style`) != "none";
          const what = `${location.pathname} ${el.tagName.toLowerCase()}${[...el.classList].map((k) => `.${k}`).join("")}`;
          // (A chart's line has no height.)
          if (el.tagName == "line") return [`${what}: line`];
          if (!r.width || !r.height || c.visibility == "hidden") return [];
          if (el.tagName == "HR") return [`${what}: hr`];
          return (["top", "bottom"] as const).filter((s) => drawn(s) && !drawn("left")).map((s) => `${what}: border-${s}`);
        })
      );
    const found: string[] = [];
    /** The page as it is, wide and on a phone: a resize, not a second visit. */
    const both = async () => {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 800 });
        found.push(...(await lines()).map((l) => `${width}: ${l}`));
      }
    };
    for (const path of await page.$$eval(".admin-side a", (as) => as.map((a) => a.getAttribute("href")!))) {
      await go(path, `.admin-side a[href="${path}"][aria-current="page"]`);
      await both();
    }
    // The Deploy page's other tabs: the jobs' history, and a job's log.
    await go("/admin/deploy", ".ops-view");
    for (const tab of ["history", "logs"]) {
      await clickOn(page, `.ops-view a.tab[href*="${tab}"]`);
      await page.waitForSelector(`.ops-view a.tab[href*="${tab}"][aria-selected="true"]`);
      await both();
    }
    await page.setViewportSize(before);
    expect(found).toEqual([]);
    expect(await stayed()).toBe(true);
  });

  // (Cut list, brought back.) The counts are those of the first step: nothing after it opened or edited a document.
  test("Analytics: the day's people, views and edits, the lists ten at a time with Load more, 7 days in place; nobody else sees the page", async () => {
    // The counts land after each answer, and the edit when its version is cut: the admin is the 13th active person.
    await soon(theDay, 10_000).toMatchObject({ views: VIEWS, edits: 1, activePeople: 13 });
    const { date } = await theDay();
    await go("/admin", "[data-chart]");
    expect(await page.locator(".admin-side a[aria-current=page]").innerText()).toBe("Analytics");
    const big = (chart: string) => page.locator(`[data-chart="${chart}"] [data-big]`).innerText();
    // The people of the page's last day (that day's 13; past midnight, the new day's); the views and edits of all its days.
    const last = await page.locator("#chart-people-svg > g[data-date]").last().getAttribute("data-date");
    const people = (await days()).find((d) => d.date == last)!.activePeople;
    expect([await big("people"), await big("views"), await big("edits")]).toEqual([String(people), String(VIEWS), "1"]);
    expect(await page.locator("#chart-views-svg > g").count()).toBe(30);
    expect(await page.locator(`#chart-views-svg > g[data-date="${date}"] title`).textContent()).toMatch(new RegExp(`: ${VIEWS} views$`));
    // The most active: reader12 first, with 4 views; then by name. Ten, then the other three with Load more.
    const logins = (list: string) =>
      page.locator(`ol.people-rows[data-list="${list}"] > li`).evaluateAll((lis) => lis.map((li) => (li as HTMLElement).dataset.login));
    const more = (list: string) => page.locator(`button.more[data-list="${list}"]`);
    const active = await logins("active");
    expect(active.slice(0, 3)).toEqual(["reader12", "reader11", "reader10"]);
    expect(active.length).toBe(10);
    expect(await page.locator('ol.people-rows[data-list="active"] > li[data-login="reader12"] [data-n="views"]').innerText()).toBe(
      "4 views"
    );
    await more("active").click();
    await soon(async () => (await logins("active")).length).toBe(13);
    const all = await logins("active");
    expect(all.slice(0, 10)).toEqual(active);
    expect(all.slice(10)).toEqual(["reader08", "reader09", "tester"]);
    expect(await more("active").isHidden()).toBe(true);
    // The newest: the readers, the last first; Load more brings the first two and the admin.
    const newest = await logins("newest");
    expect(newest).toEqual(READERS.slice(2).reverse());
    await more("newest").click();
    await soon(() => logins("newest")).toEqual([...newest, "reader02", "reader01", "tester"]);
    expect(await more("newest").isHidden()).toBe(true);
    // 7 days: seven bars, in place.
    await page.locator('nav.range a:text("7 days")').click();
    await soon(() => page.locator("#chart-views-svg > g").count()).toBe(7);
    expect(new URL(page.url()).search).toBe("?days=7");
    expect(await page.locator('nav.range a[aria-current="page"]').innerText()).toBe("7 days");
    expect(await stayed()).toBe(true);
    // A reader is no admin: no page, and no numbers for their agent.
    expect((await fetch(`${root}/admin?user=reader01`)).status).toBe(404);
    expect((await runTool(root, "analytics", {}, { user: "reader01" })).ok).toBe(false);
  });

  // The admin pages' bars once had the glass for a coloured page: untinted, with the full shadow.
  test("the admin pages' bars and agent have the editor's look on a white document; the editor's avatar menu sends feedback too; with the context on, the agent's feedback has the page, the keys and the HTML at the caret", async ({
    tab,
  }) => {
    // (Before the editor opens: its page tells the agent's panel that the server asks for the context.)
    await agent("set_setting", { key: "feedback_context", value: true });
    const ed = await openEditor(tab, own, "top/white");
    await editorUp(page);
    const editor = await looks(page, ".chrome-top");
    // A white document's glass: tinted.
    expect(editor.right.background).toContain("0.035");
    expect(admin).toEqual(editor);
    await clickOn(page, "#me .avatar");
    await clickOn(page, "#account-feedback");
    const text = `From the editor ${Date.now()}`;
    await sendFeedback([text]);
    await soon(async () => (await feedback()).map((f) => f.text)).toContain(text);
    // The person presses keys in the page, then asks their agent to send one: it has where they were and what they
    // pressed, and the admin's agent reads it with the feedback. (The dialog's has none: tests/unit/agents/feedback.test.ts.)
    await ed.clickEnd("h1");
    await ed.press("Enter");
    await page.keyboard.type("- Milk");
    await ed.press("Enter");
    await ed.press("Tab");
    await ed.idle();
    await ed.openAgent();
    const told = `Tab moved my bullet ${Date.now()}`;
    await say(page, script("Tell the admins.", [{ tool: "documents", args: { op: "send_feedback", text: told } }, { text: "Sent." }]));
    await answered(page, "Sent.");
    const sent = (await feedback()).find((f) => f.text == told)!;
    const at = new URL(ed.address).pathname;
    expect(sent.page).toBe(at);
    expect(sent.context).toMatchObject({
      page: at,
      file: "index.html",
      keys: "Enter 'type:- Milk' Enter Tab",
      view: expect.stringMatching(/^\d+×\d+ CSS pixels, light mode$/),
      problems: [],
    });
    // The HTML is the source at the caret: the new bullet, under the heading.
    const lines = sent.context!.html.split("\n");
    expect(lines[sent.context!.line - sent.context!.htmlFrom]).toContain("<li>");
    expect(sent.context!.html).toContain("<li>Milk");
  });

  test("in dark mode: dark glass on the bars, the switch's circle in the page's colour, and a link in the editor's link colour", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`${root}/admin/auth`);
    await page.waitForSelector(".switch .track");
    await settle(page);
    const dark = await looks(page, APP);
    expect(dark.right.background).not.toContain("0.035");
    expect(dark.right.border).toContain("rgba(255, 255, 255, 0.12)");
    const bg = await tokenColour("--bg");
    expect(bg).toBe("rgb(24, 24, 27)");
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".switch .track")!, "::after").backgroundColor)).toBe(bg);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>("main.admin-main .steps a")!).color)).toBe(
      await tokenColour("--link")
    );
  });
});
