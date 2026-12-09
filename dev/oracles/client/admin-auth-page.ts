// Oracle for client/admin/auth.ts (`/admin/auth`): unknown-state sessionStorage retry backoff + onLeave cancel,
// provider switch autosave + 428 proceeds (on->off and off->on), copy button 1500 ms reset, replace/Escape form toggle,
// app credentials autosave (ready/input/focusout/submit/stop/refresh), discard, and clear + `/force/` confirmation retry.
// Imported by dev/oracles/client/client-admin.oracle.test.ts.

import { Schema } from "effect";
import adminAuth from "../../../client/admin/auth.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

const AuthScenarioSchema = Schema.Literals(["retryTimerAndSwitch", "cardFormDiscardAndClear"]);
type AuthScenario = typeof AuthScenarioSchema.Type;

function makeProviderSection(
  provider: "github" | "google",
  opts: {
    checked?: boolean;
    state?: string;
    withRow?: boolean;
    withForm?: boolean;
    withAriaLabel?: boolean;
    withProviderHint?: boolean;
    withCardHint?: boolean;
  } = {}
): El {
  const secretRow = el("div", { className: "secret-row" }, [el("button", { type: "button", className: "replace", text: "Replace" })]);
  const cid = el("input", { className: "input", name: "clientId", value: "" });
  const sec = el("input", { className: "input", name: "secret", value: "" });
  const form = el("form", { className: "configure", action: "/admin/auth", hidden: !!opts.withRow }, [cid, sec]);
  const copyBtn = el("button", { type: "button", className: "copy", text: "Copy", data: { copy: `https://example.com/cb/${provider}` } });
  const discardBtn = el("button", { type: "button", className: "discard" });
  const clearBtn = el("button", { type: "button", className: "clear" });
  const cardKids: El[] = [copyBtn];
  if (opts.withRow) cardKids.push(secretRow);
  if (opts.withForm !== false) cardKids.push(form);
  cardKids.push(discardBtn, clearBtn);
  if (opts.withCardHint !== false) cardKids.push(el("p", { className: "hint" }));
  const card = el("section", { className: "server", data: { provider, state: opts.state ?? "ok" } }, cardKids);
  const header = el("header", {}, [
    el("input", {
      type: "checkbox",
      checked: opts.checked ?? false,
      data: { provider },
      attrs: opts.withAriaLabel === false ? undefined : { "aria-label": `${provider} sign-in` },
    }),
  ]);
  const secKids: El[] = [header];
  if (opts.withProviderHint !== false) secKids.push(el("p", { className: "provider-hint" }));
  secKids.push(card);
  return el("section", { className: "provider", data: { live: `auth:${provider}`, sort: provider } }, secKids);
}

async function runAuthScenario(scenario: AuthScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "retryTimerAndSwitch") {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    } as unknown as Storage;

    // 1) tries=0 -> 5000ms, cancelled by onLeave before firing
    {
      const env = mountEnv({ storage });
      try {
        const auth = el("section", { className: "auth", data: { liveKind: "auth", liveView: "auth", liveAt: String(BASE_NOW) } }, [
          makeProviderSection("github", { state: "unknown" }),
        ]);
        env.body.append(makeSaveStateEl(), auth);
        adminAuth();
        checkEq(bad, "unknown-tries-0-schedules-5000ms", env.clock.pendingDurations().includes(5000), true);
        env.leave();
        await env.clock.advance(6000);
        checkEq(bad, "onLeave-cancels-retry-timer", [env.reloadCalls.length, store.get("erga:admin-auth-retries") ?? null], [0, null]);
      } finally {
        env.restore();
      }
    }

    // 2) tries=1 -> 10000ms fires reload and stores "2"
    {
      store.set("erga:admin-auth-retries", "1");
      const env = mountEnv({ storage });
      try {
        const auth = el("section", { className: "auth", data: { liveKind: "auth", liveView: "auth", liveAt: String(BASE_NOW) } }, [
          makeProviderSection("github", { state: "unknown" }),
        ]);
        env.body.append(makeSaveStateEl(), auth);
        adminAuth();
        checkEq(bad, "unknown-tries-1-schedules-10000ms", env.clock.pendingDurations().includes(10000), true);
        await env.clock.advance(10000);
        checkEq(bad, "unknown-tries-1-reloads-and-bumps", [env.reloadCalls, store.get("erga:admin-auth-retries")], [["ergaAdmin"], "2"]);
      } finally {
        env.restore();
      }
    }

    // 3) tries=3 -> removes retry key and schedules no reload
    {
      store.set("erga:admin-auth-retries", "3");
      const env = mountEnv({ storage });
      try {
        const auth = el("section", { className: "auth", data: { liveKind: "auth", liveView: "auth", liveAt: String(BASE_NOW) } }, [
          makeProviderSection("github", { state: "unknown" }),
        ]);
        env.body.append(makeSaveStateEl(), auth);
        adminAuth();
        await env.clock.advance(30000);
        checkEq(bad, "unknown-tries-3-stops-and-clears-key", [env.reloadCalls.length, store.has("erga:admin-auth-retries")], [0, false]);
      } finally {
        env.restore();
      }
    }

    // 4) Storage throwing + provider switch (with and without aria-label / provider-hint / form) + 428 cancel on both ON & OFF
    const throwingStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
    const rowReqs: string[] = [];
    let modalDecision: "cancel" | "proceed" = "cancel";
    let nextStatus = 428;
    let nextErr = "Usernames change";
    let returnGithubRow = false;
    const templates = new Map<string, () => El>([["@auth:github-ok", () => makeProviderSection("github", { checked: true, state: "ok" })]]);
    const env = mountEnv({
      storage: throwingStorage,
      templates,
      onShowModal: (d) => queueMicrotask(() => d.close(modalDecision == "proceed" ? "proceed" : "")),
      fetch: async (url, init) => {
        const s = String(url);
        if (s.startsWith("/api/news/rows")) {
          rowReqs.push(s);
          const rows = returnGithubRow && s.includes("auth%3Agithub") ? { "auth:github": { html: "@auth:github-ok", sort: "github" } } : {};
          return new Response(JSON.stringify({ rows }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        toolCalls.push({ name: s.split("/").pop()!, args: body });
        if (nextStatus != 200 && !body.proceed) {
          const st = nextStatus;
          if (st != 428) nextStatus = 200;
          return new Response(JSON.stringify({ error: nextErr }), { status: st });
        }
        return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      },
    });
    try {
      const saveEl = makeSaveStateEl();
      const gh = makeProviderSection("github", { checked: false, state: "ok" });
      const go = makeProviderSection("google", {
        checked: true,
        state: "ok",
        withAriaLabel: false,
        withForm: false,
        withProviderHint: false,
      });
      const auth = el("section", { className: "auth", data: { liveKind: "auth", liveView: "auth", liveAt: String(BASE_NOW) } }, [gh, go]);
      env.body.append(saveEl, auth);
      adminAuth();

      const box = gh.querySelector(":scope > header input[data-provider]")!;
      const pHint = gh.querySelector(".provider-hint")!;

      // 428 Cancel when turning ON reverts checked to false
      box.checked = true;
      box.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "switch-428-cancel-on-reverts-false",
        [box.checked, pHint.textContent, box.hasAttribute("aria-invalid"), toolCalls[0]],
        [false, "", false, { name: "set_sign_in", args: { provider: "github", action: "on" } }]
      );

      // 428 Proceed succeeds & refreshes auth:github + auth:google
      modalDecision = "proceed";
      box.checked = true;
      box.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "switch-428-proceed-refreshes-both",
        [box.checked, toolCalls.at(-1), rowReqs.at(-1)?.includes("auth%3Agithub") && rowReqs.at(-1)?.includes("auth%3Agoogle")],
        [true, { name: "set_sign_in", args: { provider: "github", action: "on", proceed: true } }, true]
      );

      // 428 Cancel when turning OFF reverts checked BACK to true!
      modalDecision = "cancel";
      nextStatus = 428;
      box.checked = false;
      box.dispatch("change");
      await flush(30);
      checkEq(bad, "switch-428-cancel-off-reverts-true", [box.checked, pHint.textContent], [true, ""]);

      // Turning off with 400 error: sets red .provider-hint, aria-invalid, save-card label ("github sign-in"), NO refresh
      const reqsBeforeErr = rowReqs.length;
      nextStatus = 400;
      nextErr = "Last enabled provider";
      box.checked = false;
      box.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "switch-off-error-shows-hint-label-no-refresh",
        [
          toolCalls.at(-1),
          pHint.textContent,
          pHint.classList.contains("error"),
          box.hasAttribute("aria-invalid"),
          saveCardTitles(saveEl).some((t) => t.includes("github sign-in")),
          rowReqs.length - reqsBeforeErr,
        ],
        [{ name: "set_sign_in", args: { provider: "github", action: "off" } }, "Last enabled provider", true, true, true, 0]
      );

      // Live replacement of github provider clears stale auth:github:on error via mark.set(key, "saved")
      gh.removeAttribute("data-unsaved");
      returnGithubRow = true;
      env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "auth:github", v: 1 }] }) });
      await flush(30);
      checkEq(bad, "live-provider-rewire-resets-save-mark", saveEl.dataset.at, "saved");

      // Provider with no aria-label falls back to "Sign-in" label and tolerates missing .provider-hint + missing form.configure
      const goBox = go.querySelector(":scope > header input[data-provider]")!;
      nextStatus = 400;
      nextErr = "Cannot disable";
      goBox.checked = false;
      goBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "switch-fallback-label-and-missing-hint",
        [saveCardTitles(saveEl).some((t) => t.includes("Sign-in")), goBox.hasAttribute("aria-invalid")],
        [true, true]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // cardFormDiscardAndClear
  const copied: string[] = [];
  let clipFail = false;
  const posts: { url: string; body: Record<string, string> }[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const rowReqs: string[] = [];
  const confirmQueue: boolean[] = [];
  let nextPostResp: () => Response = () => new Response(JSON.stringify({ result: { message: "Saved GitHub app." } }), { status: 200 });
  let nextToolResp: () => Response = () => new Response(JSON.stringify({ result: { message: "Cleared." } }), { status: 200 });
  let nextGithubTemplate = "@auth:github";
  const templates = new Map<string, () => El>([
    ["@auth:github", () => makeProviderSection("github", { checked: true, withRow: true })],
    ["@auth:github-no-hint", () => makeProviderSection("github", { checked: true, withRow: true, withCardHint: false })],
  ]);

  const env = mountEnv({
    templates,
    confirm: () => confirmQueue.shift() ?? true,
    clipboard: {
      writeText: async (text) => {
        if (clipFail) throw new Error("no clip");
        copied.push(text);
      },
    },
    fetch: async (url, init) => {
      const s = String(url);
      if (s.startsWith("/api/news/rows")) {
        rowReqs.push(s);
        return new Response(JSON.stringify({ rows: { "auth:github": { html: nextGithubTemplate, sort: "github" } } }), { status: 200 });
      }
      if (s == "/admin/auth") {
        const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
        posts.push({ url: s, body: params });
        return nextPostResp();
      }
      toolCalls.push({ name: s.split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return nextToolResp();
    },
  });

  try {
    const saveEl = makeSaveStateEl();
    const gh = makeProviderSection("github", { checked: true, withRow: true });
    const go = makeProviderSection("google", { checked: false, withRow: false });
    const auth = el("section", { className: "auth", data: { liveKind: "auth", liveView: "auth", liveAt: String(BASE_NOW) } }, [gh, go]);
    env.body.append(saveEl, auth);
    adminAuth();

    const ghCard = gh.querySelector("section.server")!;
    const copyBtn = ghCard.querySelector("button.copy")!;
    const secretRow = ghCard.querySelector(".secret-row")!;
    const replaceBtn = secretRow.querySelector(".replace")!;
    const form = ghCard.querySelector("form.configure")!;
    const cid = form.elements.namedItem("clientId")!;
    const sec = form.elements.namedItem("secret")!;
    const cardHint = ghCard.querySelector(".hint")!;

    // 1) Copy button copies dataset.copy, shows "Copied", resets after 1500ms; catches clipboard error
    copyBtn.dispatch("click");
    await flush();
    const duringCopy = [copied[0], copyBtn.textContent];
    await env.clock.advance(1500);
    const afterCopy = copyBtn.textContent;
    clipFail = true;
    copyBtn.dispatch("click");
    await flush();
    checkEq(
      bad,
      "copy-button-and-reset",
      [duringCopy, afterCopy, copyBtn.textContent],
      [["https://example.com/cb/github", "Copied"], "Copy", "Copy"]
    );

    // 2) Replace opens form and focuses clientId; non-Escape key even when empty does NOT close; Escape with text keeps open; Escape when empty closes
    replaceBtn.dispatch("click");
    checkEq(bad, "replace-opens-form", [secretRow.hidden, form.hidden, cid.focused], [true, false, true]);

    form.dispatch("keydown", { key: "Enter" });
    checkEq(bad, "enter-when-empty-keeps-form-open", [form.hidden, secretRow.hidden], [false, true]);

    cid.value = "  id-1  ";
    form.dispatch("keydown", { key: "Escape" });
    checkEq(bad, "escape-with-text-keeps-form-open", [form.hidden, secretRow.hidden], [false, true]);

    cid.value = "   ";
    form.dispatch("keydown", { key: "Escape" });
    checkEq(bad, "escape-when-empty-closes-form", [form.hidden, secretRow.hidden, replaceBtn.focused], [true, false, true]);

    // Escape on Google form (which has NO .secret-row) does NOT hide form
    const goCard = go.querySelector("section.server")!;
    const goForm = goCard.querySelector("form.configure")!;
    goForm.dispatch("keydown", { key: "Escape" });
    checkEq(bad, "escape-without-secret-row-keeps-form-open", goForm.hidden, false);

    // 3) App form autosave: partial field waits, internal focusout ignored, external focusout saves -> error marks both inputs,
    //    sets data-unsaved on section.provider, and uses "The GitHub app's values" save-card label!
    replaceBtn.dispatch("click");
    cid.value = "  cid-123  ";
    form.dispatch("input");
    await env.clock.advance(2000);
    form.dispatch("focusout", { relatedTarget: sec });
    await flush(30);
    checkEq(bad, "partial-app-waits-and-internal-focusout-ignored", posts.length, 0);

    nextPostResp = () => new Response(JSON.stringify({ error: "Secret required" }), { status: 400 });
    form.dispatch("focusout", { relatedTarget: copyBtn });
    await flush(30);
    checkEq(
      bad,
      "external-focusout-error-marks-inputs-row-and-label",
      [
        posts[0]?.body,
        cardHint.textContent,
        cardHint.classList.contains("error"),
        cid.hasAttribute("aria-invalid"),
        sec.hasAttribute("aria-invalid"),
        gh.hasAttribute("data-unsaved"),
        saveCardTitles(saveEl).some((t) => t.includes("The GitHub app's values")),
      ],
      [{ do: "save", provider: "github", clientId: "cid-123", secret: "" }, "Secret required", true, true, true, true, true]
    );

    // Clearing clientId back to "" reverts read() to "" == saved -> clears hint to "" (not null) without POST
    cid.value = "";
    form.dispatch("focusout", { relatedTarget: copyBtn });
    await flush(30);
    checkEq(
      bad,
      "clearing-app-inputs-clears-error-to-empty-string",
      [posts.length, cardHint.textContent === "", cid.hasAttribute("aria-invalid")],
      [1, true, false]
    );

    // Typing BOTH clientId and secret triggers debounced autosave via `input` event (kills "input" and ready() checks)
    cid.value = "  cid-123  ";
    sec.value = "  sec-xyz  ";
    nextPostResp = () => new Response(JSON.stringify({ result: { message: "Saved GitHub app." } }), { status: 200 });
    form.dispatch("input");
    await env.clock.advance(900);
    await flush(40);
    const refreshedHint = auth.querySelector('section.server[data-provider="github"] .hint')!;
    checkEq(
      bad,
      "input-debounce-saves-and-refreshes-both-providers",
      [
        posts[1]?.body,
        refreshedHint.textContent,
        refreshedHint.classList.contains("error"),
        rowReqs.at(-1)?.includes("auth%3Agithub") && rowReqs.at(-1)?.includes("auth%3Agoogle"),
      ],
      [{ do: "save", provider: "github", clientId: "cid-123", secret: "sec-xyz" }, "Saved GitHub app.", false, true]
    );

    // Google card submit failure uses "The Google app's values" save-card label, and live refresh resets appKey via mark.set
    const goCid = goForm.elements.namedItem("clientId")!;
    const goSec = goForm.elements.namedItem("secret")!;
    goCid.value = "g-id";
    goSec.value = "g-sec";
    nextPostResp = () => new Response(JSON.stringify({ error: "Google invalid" }), { status: 400 });
    const goSub = goForm.dispatch("submit");
    await flush(30);
    checkEq(
      bad,
      "google-submit-uses-google-label-and-prevents-default",
      [goSub.defaultPrevented, saveCardTitles(saveEl).some((t) => t.includes("The Google app's values"))],
      [true, true]
    );
    // Clear Google inputs so mark returns to saved
    goCid.value = "";
    goSec.value = "";
    goForm.dispatch("submit");
    await flush(30);

    // 4) Discard button on refreshed card: Cancel no-ops, OK runs set_sign_in discard + refreshes, error shows red hint
    const ghCard2 = auth.querySelector('section.server[data-provider="github"]')!;
    confirmQueue.push(false, true, true, true);
    const callsBeforeDisc = toolCalls.length;
    ghCard2.querySelector("button.discard")!.dispatch("click");
    await flush();
    checkEq(
      bad,
      "discard-cancel-no-call",
      [toolCalls.length - callsBeforeDisc, env.confirms.at(-1)?.includes("Discard the new values")],
      [0, true]
    );

    nextToolResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    ghCard2.querySelector("button.discard")!.dispatch("click");
    await flush(40);
    const ghHint3 = auth.querySelector('section.server[data-provider="github"] .hint')!;
    checkEq(
      bad,
      "discard-ok-updates-hint",
      [toolCalls.at(-1), ghHint3.textContent],
      [{ name: "set_sign_in", args: { provider: "github", action: "discard" } }, "Discarded: sign-in keeps the values in use."]
    );

    // Discard when refreshed card lacks .hint tolerates missing hint cleanly
    const ghCard3 = auth.querySelector('section.server[data-provider="github"]')!;
    nextGithubTemplate = "@auth:github-no-hint";
    ghCard3.querySelector("button.discard")!.dispatch("click");
    await flush(40);
    nextGithubTemplate = "@auth:github";

    const ghCard4 = auth.querySelector('section.server[data-provider="github"]')!;
    nextToolResp = () => new Response(JSON.stringify({ error: "Nothing pending" }), { status: 400 });
    // Restore card with hint first via live ws
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "auth:github", v: 2 }] }) });
    await flush(30);
    const ghCard5 = auth.querySelector('section.server[data-provider="github"]')!;
    const ghHint5 = ghCard5.querySelector(".hint")!;
    ghCard5.querySelector("button.discard")!.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "discard-error-shows-red-hint",
      [ghHint5.textContent, ghHint5.classList.contains("error"), ghCard4 != ghCard5],
      ["Nothing pending", true, true]
    );

    // 5) Clear button on Google card: Cancel no-ops; "Clearing…" shown synchronously; OK with message AND without message;
    //    non-force error; /force/ Cancel; /force/ OK with message & without message; /force/ err2
    const goHint = goCard.querySelector(".hint")!;
    const goClear = goCard.querySelector("button.clear")!;
    confirmQueue.push(false, true, true, true, true, false, true, true, true, true, true, true);

    const callsBeforeClr = toolCalls.length;
    goClear.dispatch("click");
    await flush();
    checkEq(
      bad,
      "clear-cancel-no-call-and-prompt-text",
      [toolCalls.length - callsBeforeClr, env.confirms.at(-1)?.includes("Remove the values set on this page?")],
      [0, true]
    );

    // Clear ok WITH message + synchronous "Clearing…" check
    nextToolResp = () => new Response(JSON.stringify({ result: { message: "Back to deploy." } }), { status: 200 });
    goClear.dispatch("click");
    const clearingText = goHint.textContent;
    await flush(40);
    checkEq(
      bad,
      "clear-ok-with-message-and-clearing-status",
      [clearingText, toolCalls.at(-1), goHint.textContent],
      ["Clearing…", { name: "set_sign_in", args: { provider: "google", action: "clear" } }, "Back to deploy."]
    );

    // Clear ok WITHOUT message -> "" (never undefined)
    nextToolResp = () => new Response(JSON.stringify({ result: {} }), { status: 200 });
    goClear.dispatch("click");
    await flush(40);
    checkEq(bad, "clear-ok-no-message", goHint.textContent === "", true);

    // Clear non-force error -> no second confirm, red hint
    const confirmsBeforeNonForce = env.confirms.length;
    nextToolResp = () => new Response(JSON.stringify({ error: "Server busy" }), { status: 500 });
    goClear.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "clear-non-force-error",
      [env.confirms.length - confirmsBeforeNonForce, goHint.textContent, goHint.classList.contains("error")],
      [1, "Server busy", true]
    );

    // Clear /force/ error -> second confirm Cancel -> red hint, no force retry
    const callsBeforeForceCancel = toolCalls.length;
    nextToolResp = () => new Response(JSON.stringify({ error: "Use force to clear active provider" }), { status: 400 });
    goClear.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "clear-force-cancel-no-retry",
      [toolCalls.length - callsBeforeForceCancel, env.confirms.at(-1)?.includes("Clear anyway?"), goHint.textContent],
      [1, true, "Use force to clear active provider"]
    );

    // Clear /force/ error -> second confirm OK -> retries with force: true and shows message
    let forceStep = 0;
    nextToolResp = () =>
      ++forceStep == 1
        ? new Response(JSON.stringify({ error: "Pass force to clear" }), { status: 400 })
        : new Response(JSON.stringify({ result: { message: "Forced clear done." } }), { status: 200 });
    goClear.dispatch("click");
    await flush(40);
    checkEq(
      bad,
      "clear-force-ok-retries-and-shows-message",
      [toolCalls.at(-1), goHint.textContent, goHint.classList.contains("error")],
      [{ name: "set_sign_in", args: { provider: "google", action: "clear", force: true } }, "Forced clear done.", false]
    );

    // Clear /force/ error -> second confirm OK with NO message -> "" (never undefined)
    let forceStepEmpty = 0;
    nextToolResp = () =>
      ++forceStepEmpty == 1
        ? new Response(JSON.stringify({ error: "Pass force" }), { status: 400 })
        : new Response(JSON.stringify({ result: {} }), { status: 200 });
    goClear.dispatch("click");
    await flush(40);
    checkEq(bad, "clear-force-ok-no-message", goHint.textContent === "", true);

    // Clear /force/ error -> second retry fails (err2) -> shows red err2 hint
    let forceStep2 = 0;
    nextToolResp = () =>
      ++forceStep2 == 1
        ? new Response(JSON.stringify({ error: "Needs force" }), { status: 400 })
        : new Response(JSON.stringify({ error: "Force rejected" }), { status: 500 });
    goClear.dispatch("click");
    await flush(40);
    checkEq(bad, "clear-force-err2-shows-red-hint", [goHint.textContent, goHint.classList.contains("error")], ["Force rejected", true]);
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: AuthScenario }, { scenario: AuthScenario }, null>({
  id: "client.admin.auth-page",
  owns: ["client/admin/auth.ts"],
  law: {
    id: "client.admin.auth-page.law",
    statement:
      "adminAuth schedules bounded sessionStorage retries on unknown server cards (cancelled on view leave), wires provider switches with 428 proceeds, copy 1500ms reset, replace/Escape form toggle, app credential autosave, discard, and clear with /force/ retry.",
    authority: "client/admin/auth.ts",
  },
  histories: {
    fixed: [
      { name: "retry-timer-and-switch", history: { scenario: "retryTimerAndSwitch" } },
      { name: "card-form-discard-and-clear", history: { scenario: "cardFormDiscardAndClear" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runAuthScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.auth-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-clear-force-not-retrying",
      law: "client.admin.auth-page.law",
      difference: /clear-force-ok-retries-and-shows-message/,
      history: "card-form-discard-and-clear",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["clear-force-ok-retries-and-shows-message: got []"] } : o)),
    },
  ],
  determinism: true,
});
