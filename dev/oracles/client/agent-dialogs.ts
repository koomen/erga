// Erga Oracles for Client Agent Feedback & Settings Dialogs:
//   - client/agent/feedback-dialog.ts
//   - client/agent/settings-dialog.ts
// Imported by dev/oracles/client/client-agent.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { type El, el, flush, makeStubGlobals, mountEnv, withDomLock } from "./admin-dom-harness.ts";

let feedbackImportSeq = 0;
async function loadFeedbackDialog() {
  const n = feedbackImportSeq++;
  // Import bare path on run 0 so Bun LCOV maps exact SF:client/agent/feedback-dialog.ts
  if (n == 0) return await import("../../../client/agent/feedback-dialog.ts");
  return await import(`../../../client/agent/feedback-dialog.ts?fb=${n}`);
}

let settingsImportSeq = 0;
async function loadSettingsDialog() {
  const n = settingsImportSeq++;
  // Import bare path on run 0 so Bun LCOV maps exact SF:client/agent/settings-dialog.ts
  if (n == 0) return await import("../../../client/agent/settings-dialog.ts");
  return await import(`../../../client/agent/settings-dialog.ts?st=${n}`);
}

const jsonResp = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

// ============================================================================
// LAW 1: client/agent/feedback-dialog.ts
// ============================================================================

const FeedbackCaseSchema = Schema.Struct({
  submitFail: Schema.Boolean,
  useShortcut: Schema.Boolean,
  closeBy: Schema.Literals(["close-btn", "backdrop", "done-btn"]),
});
type FeedbackHistory = typeof FeedbackCaseSchema.Type;

defineOracle({
  id: "client.agent.feedback-dialog",
  owns: ["client/agent/feedback-dialog.ts"],
  law: {
    id: "client-agent-feedback-dialog-safety",
    statement:
      "openFeedback creates #erga-feedback once, injects its stylesheet, resets form/thanks/hint visibility on reopen, calls showModal and focuses the textarea; rejects blank/whitespace submissions with an inline error hint without calling send_feedback; submits via Send or Cmd/Ctrl+Enter calling POST /api/tools/send_feedback with {text, page: location.pathname}, disables Send while in flight, surfaces server errors inline while preserving text, and on success clears text, hides form, shows 'Thanks, sent.' and focuses Close; closes via Close, Done, or backdrop click (and never when clicking inner dialog content).",
    authority: "client/agent/feedback-dialog.ts",
  },
  arbitrary: Arbitrary.schema(FeedbackCaseSchema),
  histories: {
    fixedSeeds: [5305, 5306],
    runs: 6,
    fixed: [
      {
        name: "feedback-ok-shortcut-done",
        enters: ["fb:open-validate", "fb:submit-ok", "fb:close-reopen"],
        history: { submitFail: false, useShortcut: true, closeBy: "done-btn" },
      },
      {
        name: "feedback-err-click-backdrop",
        enters: ["fb:open-validate", "fb:submit-err", "fb:close-reopen"],
        history: { submitFail: true, useShortcut: false, closeBy: "backdrop" },
      },
      {
        name: "feedback-ok-click-close",
        enters: ["fb:open-validate", "fb:submit-ok", "fb:close-reopen"],
        history: { submitFail: false, useShortcut: false, closeBy: "close-btn" },
      },
    ],
  },
  states: ["fb:open-validate", "fb:submit-ok", "fb:submit-err", "fb:close-reopen"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: FeedbackHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const toolCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
          let resolveSend: ((r: Response) => void) | null = null;
          const env = mountEnv({
            pathname: "/d/my-doc/",
            fetch: (url, init) => {
              toolCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
              return new Promise<Response>((ok) => {
                resolveSend = ok;
              });
            },
          });

          try {
            const { openFeedback } = await loadFeedbackDialog();
            openFeedback();
            const d = env.body.querySelector("#erga-feedback")!;
            const form = d.querySelector("form")!;
            const text = form.querySelector("textarea")!;
            const send = form.querySelector(".send")!;
            const hint = d.querySelector(".hint")!;
            const thanks = d.querySelector(".thanks")!;
            const done = d.querySelector(".done")!;
            const closeBtn = d.querySelector(".close")!;

            const openOk =
              d != null &&
              env.head.insertedHtml.some((s) => s.includes("#erga-feedback")) &&
              d.modalOpen === true &&
              form.hidden === false &&
              thanks.hidden === true &&
              text.focused === true;

            // Whitespace submission fails inline without calling fetch!
            text.value = "   \n ";
            form.dispatch("submit");
            const blankRejectedOk =
              toolCalls.length == 0 && hint.textContent == "Write the feedback first." && hint.classList.contains("error");

            // Clicking inner form does NOT close backdrop!
            d.dispatch("click", { target: form });
            const innerClickStaysOpen = d.modalOpen === true;

            if (check("openOk", openOk) && check("blankRejectedOk", blankRejectedOk) && check("innerClickStaysOpen", innerClickStaysOpen)) {
              observe("reach", "fb:open-validate");
            }

            // Submit real text via Cmd+Enter or form submit
            text.value = "Love the live sync!";
            if (h.useShortcut) {
              // Plain Enter without meta/ctrl does NOT submit
              const plainEnter = text.dispatch("keydown", { key: "Enter" });
              check("plainEnterNoSubmit", !plainEnter.defaultPrevented && toolCalls.length == 0);
              const cmdEnter = text.dispatch("keydown", { key: "Enter", metaKey: true });
              check("cmdEnterPrevented", cmdEnter.defaultPrevented === true);
            } else {
              form.dispatch("submit");
            }

            const inFlightOk = send.disabled === true && hint.textContent == "Sending…" && !hint.classList.contains("error");
            const callPayloadOk =
              toolCalls.length == 1 &&
              toolCalls[0]!.url == "/api/tools/send_feedback" &&
              toolCalls[0]!.body.text == "Love the live sync!" &&
              toolCalls[0]!.body.page == "/d/my-doc/";

            if (h.submitFail) {
              resolveSend!(jsonResp({ ok: false, error: "Rate limited" }, 429));
              await flush(30);
              const errShownOk =
                send.disabled === false &&
                hint.textContent == "Rate limited" &&
                hint.classList.contains("error") &&
                text.value == "Love the live sync!" &&
                form.hidden === false &&
                thanks.hidden === true;
              if (check("inFlightOk", inFlightOk) && check("callPayloadOk", callPayloadOk) && check("errShownOk", errShownOk)) {
                observe("reach", "fb:submit-err");
              }
            } else {
              resolveSend!(jsonResp({ ok: true, result: { ok: true } }, 200));
              await flush(30);
              const okShown =
                send.disabled === false &&
                text.value == "" &&
                hint.textContent == "" &&
                form.hidden === true &&
                thanks.hidden === false &&
                done.focused === true;
              if (check("inFlightOk", inFlightOk) && check("callPayloadOk", callPayloadOk) && check("okShown", okShown)) {
                observe("reach", "fb:submit-ok");
              }
            }

            // Close by chosen trigger, then reopen -> reuses single dialog & resets form/thanks/hint!
            if (h.closeBy == "close-btn") closeBtn.click();
            else if (h.closeBy == "backdrop") d.dispatch("click", { target: d });
            else done.click();
            const closedOk = d.modalOpen === false;

            openFeedback();
            const reopenedOk =
              env.body.querySelectorAll("#erga-feedback").length == 1 &&
              d.modalOpen === true &&
              form.hidden === false &&
              thanks.hidden === true &&
              hint.textContent == "" &&
              text.focused === true;

            if (check("closedOk", closedOk) && check("reopenedOk", reopenedOk)) {
              observe("reach", "fb:close-reopen");
            }
            return bad;
          } finally {
            env.restore();
          }
        });
        observe("fb", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "fb")?.value;
    return differs("client-agent-feedback-dialog-safety", "fb", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "blank-feedback-sent-to-server-caught",
      law: "client-agent-feedback-dialog-safety",
      history: "feedback-ok-shortcut-done",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "fb" ? { ...o, value: { failed: ["blankRejectedOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: client/agent/settings-dialog.ts
// ============================================================================

const SettingsCaseSchema = Schema.Struct({
  adminPower: Schema.Boolean,
  pastedTokens: Schema.Boolean,
  keySaveFail: Schema.Boolean,
  confirmAction: Schema.Boolean,
  tokenMissingHeader: Schema.Boolean,
  whoamiError: Schema.Boolean,
});
type SettingsHistory = typeof SettingsCaseSchema.Type;

class FakeFormData {
  private map = new Map<string, string>();
  constructor(form: El) {
    for (const f of form.descendants()) {
      if ((f.tag == "input" || f.tag == "select" || f.tag == "textarea") && f.name) {
        this.map.set(f.name, f.value);
      }
    }
  }
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
}

defineOracle({
  id: "client.agent.settings-dialog",
  owns: ["client/agent/settings-dialog.ts"],
  law: {
    id: "client-agent-settings-dialog-safety",
    statement:
      "openSettings creates #erga-settings once, clears any one-time created token banner (.made) on every reopen, and loads API keys and tokens via whoami/list_documents; API keys render set/unreadable/unset states, save to POST /api/agent/keys while always clearing the password input field even on error, revoke via runTool('revoke',{api_key}), and emit window 'erga:agent-keys'; tokens hide form.make when pastedTokens===false, expose Admin scope and scope-toggle buttons only when adminPower is true (requiring confirm before granting admin, never showing toggles for document-scoped tokens), paginate via Show N more with whoami(offset) focusing the first new revoke button when exhausted, confirm before revoking tokens and reload when the list empties, and create tokens via POST /tokens/new reading the one-time secret strictly from response header x-erga-token (refusing responses lacking the header) with clipboard copy.",
    authority: "client/agent/settings-dialog.ts",
  },
  arbitrary: Arbitrary.schema(SettingsCaseSchema),
  histories: {
    fixedSeeds: [5307, 5308],
    runs: 6,
    fixed: [
      {
        name: "settings-admin-pasted-ok",
        enters: ["set:keys", "set:tokens", "set:make-and-scope"],
        history: {
          adminPower: true,
          pastedTokens: true,
          keySaveFail: false,
          confirmAction: true,
          tokenMissingHeader: false,
          whoamiError: false,
        },
      },
      {
        name: "settings-member-oauth-only-errors",
        enters: ["set:keys", "set:tokens", "set:make-and-scope"],
        history: {
          adminPower: false,
          pastedTokens: false,
          keySaveFail: true,
          confirmAction: false,
          tokenMissingHeader: true,
          whoamiError: false,
        },
      },
      {
        name: "settings-whoami-error",
        enters: ["set:error"],
        history: {
          adminPower: false,
          pastedTokens: true,
          keySaveFail: false,
          confirmAction: true,
          tokenMissingHeader: false,
          whoamiError: true,
        },
      },
    ],
  },
  states: ["set:error", "set:keys", "set:tokens", "set:make-and-scope"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: SettingsHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const reqs: Array<{ url: string; body: Record<string, unknown> }> = [];
          const alerts: string[] = [];
          const copied: string[] = [];
          let keyEvents = 0;

          let apiKeysState = [
            { name: "anthropic", label: "Anthropic", set: true, last4: "9876", unreadable: false },
            { name: "openai", label: "OpenAI", set: false, last4: null, unreadable: false },
            { name: "google", label: "Google", set: true, last4: null, unreadable: true },
          ];
          const baseTokens = [
            { id: "tok-1", label: "Laptop", scope: "documents", expires: "2027-01-01T00:00:00Z", lastUsed: "2026-12-09T00:00:00Z" },
            { id: "tok-2", label: "Admin Bot", scope: "admin", expires: null, lastUsed: null },
            { id: "tok-3", label: "Doc Agent", scope: "document", expires: null, lastUsed: null },
          ];
          const extraTokens = [{ id: "tok-4", label: "Page 2 Bot", scope: "documents", expires: null, lastUsed: null }];

          const env = mountEnv({
            search: "?user=alice",
            confirm: () => h.confirmAction,
            clipboard: {
              writeText: async (txt) => {
                copied.push(txt);
              },
            },
            fetch: async (url, init) => {
              const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
              reqs.push({ url, body });
              if (url.startsWith("/api/tools/whoami")) {
                if (h.whoamiError) return jsonResp({ ok: false, error: "Whoami down" }, 500);
                const offset = Number(body.offset ?? 0);
                if (offset > 0) return jsonResp({ ok: true, result: { tokens: extraTokens, moreTokens: 0 } });
                return jsonResp({
                  ok: true,
                  result: {
                    adminPower: h.adminPower,
                    pastedTokens: h.pastedTokens,
                    apiKeys: apiKeysState,
                    tokens: baseTokens,
                    moreTokens: 1,
                  },
                });
              }
              if (url.startsWith("/api/tools/list_documents")) {
                return jsonResp({
                  ok: true,
                  result: { documents: [{ id: "d1", title: "Spec", address: "/spec" }] },
                });
              }
              if (url.startsWith("/api/agent/keys")) {
                if (h.keySaveFail) return jsonResp({ ok: false, error: "Key rejected" }, 400);
                apiKeysState = apiKeysState.map((k) =>
                  k.name == body.name ? { ...k, set: true, last4: String(body.value ?? "").slice(-4), unreadable: false } : k
                );
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/api/tools/revoke")) {
                if (body.api_key) {
                  apiKeysState = apiKeysState.map((k) => (k.name == body.api_key ? { ...k, set: false, last4: null } : k));
                }
                return jsonResp({ ok: true, result: { ok: true } });
              }
              if (url.startsWith("/tokens/scope")) {
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/tokens/new")) {
                if (h.tokenMissingHeader) return jsonResp({ ok: true, info: { label: "CLI", scope: "document" } }, 200);
                return jsonResp({ ok: true, info: { label: String(body.label || "CLI"), scope: String(body.scope || "documents") } }, 200, {
                  "x-erga-token": "erga_secret_once_999",
                });
              }
              return jsonResp({ ok: false, error: "unexpected" }, 404);
            },
          });

          const extra = makeStubGlobals(["FormData", "Option", "alert"]);
          extra.set("FormData", FakeFormData);
          extra.set("Option", function FakeOption(text: string, value: string) {
            return el("option", { value, text, attrs: { value } });
          });
          extra.set("alert", (msg: string) => alerts.push(msg));
          env.winEl.addEventListener("erga:agent-keys", () => keyEvents++);

          try {
            const { openSettings } = await loadSettingsDialog();
            openSettings();
            await flush(40);

            const d = env.body.querySelector("#erga-settings")!;
            if (h.whoamiError) {
              const keysErr = d.querySelector("section.keys ul li.error")?.textContent == "Whoami down";
              const toksErr = d.querySelector("section.tokens ul.rows li.error")?.textContent == "Whoami down";
              const moreHidden = d.querySelector("section.tokens p.more")!.hidden === true;
              if (check("keysErr", keysErr) && check("toksErr", toksErr) && check("moreHidden", moreHidden)) {
                observe("reach", "set:error");
              }
              return bad;
            }

            // 1. API Keys rendering, save (clears password field even on error!), and remove!
            const keyItems = d.querySelectorAll("section.keys ul li[data-name]");
            const anthLi = keyItems[0]!;
            const oaiLi = keyItems[1]!;
            const gooLi = keyItems[2]!;
            const keysRenderedOk =
              keyItems.length == 3 &&
              anthLi.querySelector(".state")!.textContent.includes("…9876") &&
              anthLi.querySelector(".remove") != null &&
              oaiLi.querySelector(".state")!.textContent == "Not set" &&
              oaiLi.querySelector(".remove") == null &&
              gooLi.querySelector(".state")!.textContent.includes("can't open it");

            const oaiForm = oaiLi.querySelector("form")!;
            const oaiInput = oaiForm.querySelector('input[name="value"]')!;
            oaiInput.value = "sk-test-4321";
            oaiForm.dispatch("submit");
            await flush(40);
            const saveReq = reqs.find((r) => r.url == "/api/agent/keys?user=alice");
            const keySaveOk =
              saveReq != null &&
              saveReq.body.name == "openai" &&
              saveReq.body.value == "sk-test-4321" &&
              oaiInput.value == "" && // NEVER left in input field!
              (h.keySaveFail
                ? oaiLi.querySelector(".hint")!.textContent == "Key rejected" &&
                  oaiLi.querySelector(".hint")!.classList.contains("error") &&
                  keyEvents == 0
                : keyEvents == 1 && d.querySelector('section.keys li[data-name="openai"] .state')!.textContent.includes("…4321"));

            // Remove Anthropic key
            const prevEvents = keyEvents;
            d.querySelector('section.keys li[data-name="anthropic"] .remove')!.click();
            await flush(40);
            const keyRemoveOk =
              reqs.some((r) => r.url.startsWith("/api/tools/revoke") && r.body.api_key == "anthropic") &&
              keyEvents == prevEvents + 1 &&
              d.querySelector('section.keys li[data-name="anthropic"] .state')!.textContent == "Not set";

            if (check("keysRenderedOk", keysRenderedOk) && check("keySaveOk", keySaveOk) && check("keyRemoveOk", keyRemoveOk)) {
              observe("reach", "set:keys");
            }

            // 2. Tokens list, pastedTokens visibility, Admin option, pagination (Show 1 more), revoke!
            const makeForm = d.querySelector("section.tokens form.make")!;
            const scopeSel = makeForm.querySelector('select[name="scope"]')!;
            const docLabel = makeForm.querySelector("label.doc")!;
            const moreP = d.querySelector("section.tokens p.more")!;
            const moreBtn = moreP.querySelector("button")!;
            const tokRows = d.querySelectorAll("section.tokens ul.rows li[data-id]");
            const tokensInitOk =
              makeForm.hidden === !h.pastedTokens &&
              (h.pastedTokens
                ? d.querySelector("section.tokens p.sub")!.textContent.includes("30 days at most")
                : d.querySelector("section.tokens p.sub")!.textContent.includes("via OAuth")) &&
              Boolean(scopeSel.querySelector('option[value="admin"]')) === h.adminPower &&
              tokRows.length == 3 &&
              tokRows[0]!.querySelector(".state")!.textContent.includes("All my documents") &&
              tokRows[1]!.querySelector(".state")!.textContent.includes("Admin · expires Never · last used Never") &&
              tokRows[2]!.querySelector(".state")!.textContent.includes("One document") &&
              moreP.hidden === false &&
              moreP.querySelector("span")!.textContent == "1 more" &&
              moreBtn.textContent == "Show 1 more" &&
              // Scope toggle buttons ONLY for admin viewing documents/admin tokens (NEVER for document-scoped token!)
              Boolean(tokRows[0]!.querySelector(".scope-btn")) === h.adminPower &&
              Boolean(tokRows[1]!.querySelector(".scope-btn")) === h.adminPower &&
              tokRows[2]!.querySelector(".scope-btn") == null &&
              (!h.adminPower ||
                (tokRows[0]!.querySelector(".scope-btn")!.textContent == "Give admin" &&
                  tokRows[1]!.querySelector(".scope-btn")!.textContent == "Documents only"));

            // Show 1 more appends tok-4, hides p.more, focuses first new row's revoke button
            moreBtn.click();
            await flush(40);
            const tokRowsAfterMore = d.querySelectorAll("section.tokens ul.rows li[data-id]");
            const showMoreOk =
              reqs.some((r) => r.url.startsWith("/api/tools/whoami") && r.body.offset == 3 && r.body.limit == 10) &&
              tokRowsAfterMore.length == 4 &&
              moreP.hidden === true &&
              tokRowsAfterMore[3]!.querySelector(".revoke")!.focused === true;

            // Revoke click respects confirm()!
            tokRowsAfterMore[0]!.querySelector(".revoke")!.click();
            await flush(40);
            const revokeCalled = reqs.some((r) => r.url.startsWith("/api/tools/revoke") && r.body.token == "tok-1");
            const revokeOk =
              revokeCalled === h.confirmAction &&
              (h.confirmAction
                ? d.querySelector('section.tokens li[data-id="tok-1"]') == null
                : d.querySelector('section.tokens li[data-id="tok-1"]') != null);

            if (check("tokensInitOk", tokensInitOk) && check("showMoreOk", showMoreOk) && check("revokeOk", revokeOk)) {
              observe("reach", "set:tokens");
            }

            // 3. Scope toggle (admin only: promote requires confirm, demote does not!) + Make token (doc select toggle, x-erga-token header requirement, copy button, reopen clears .made!)
            let scopeToggleOk = true;
            if (h.adminPower) {
              // Promote tok-4 (documents -> admin) requires confirm()!
              const promoteTarget = d.querySelector('section.tokens li[data-id="tok-4"] .scope-btn')!;
              promoteTarget.click();
              await flush(40);
              const promoteCalled = reqs.some(
                (r) => r.url == "/tokens/scope?user=alice" && r.body.id == "tok-4" && r.body.scope == "admin"
              );
              // Demoting tok-2 from admin -> documents does NOT require confirm
              const demoteBtn = d.querySelector('section.tokens li[data-id="tok-2"] .scope-btn')!;
              demoteBtn.click();
              await flush(40);
              scopeToggleOk =
                promoteCalled === h.confirmAction &&
                reqs.some((r) => r.url == "/tokens/scope?user=alice" && r.body.id == "tok-2" && r.body.scope == "documents");
            }

            // Switch scope to "document" -> unhides label.doc, submit makeForm!
            scopeSel.value = "document";
            scopeSel.dispatch("change");
            const docPickerShown = docLabel.hidden === false;
            const labelInput = makeForm.querySelector('input[name="label"]')!;
            labelInput.value = "My CLI";
            makeForm.dispatch("submit");
            await flush(40);

            const made = d.querySelector("section.tokens .made")!;
            let makeTokenOk: boolean;
            const newTokReq = reqs.find((r) => r.url == "/tokens/new?user=alice");
            if (h.tokenMissingHeader) {
              makeTokenOk =
                newTokReq != null &&
                newTokReq.body.doc == "d1" &&
                made.hidden === true &&
                makeForm.querySelector(".hint")!.textContent == "Couldn't reach the server: try again.";
            } else {
              const copyBtn = made.querySelector(".copy")!;
              copyBtn.click();
              await flush(20);
              const pres = made.querySelectorAll("pre").map((p) => p.textContent);
              makeTokenOk =
                newTokReq != null &&
                newTokReq.body.label == "My CLI" &&
                newTokReq.body.scope == "document" &&
                newTokReq.body.doc == "d1" &&
                made.hidden === false &&
                made.querySelector("pre.secret")?.textContent == "erga_secret_once_999" &&
                pres.some((t) => t.includes("claude mcp add --transport http erga https://example.com/mcp")) &&
                pres.some((t) => t.includes("Authorization: Bearer erga_secret_once_999")) &&
                copied.includes("erga_secret_once_999") &&
                labelInput.value == "";
            }

            // Close via backdrop click and reopen: .made MUST be cleared & hidden so secret is shown once!
            d.dispatch("click", { target: d });
            const closedOk = d.modalOpen === false;
            openSettings();
            await flush(30);
            const secretClearedOnReopenOk = made.hidden === true && made.textContent == "";

            if (
              check("scopeToggleOk", scopeToggleOk) &&
              check("docPickerShown", docPickerShown) &&
              check("makeTokenOk", makeTokenOk) &&
              check("closedOk", closedOk) &&
              check("secretClearedOnReopenOk", secretClearedOnReopenOk)
            ) {
              observe("reach", "set:make-and-scope");
            }
            return bad;
          } finally {
            env.restore();
            extra.restore();
          }
        });
        observe("settings", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "settings")?.value;
    return differs("client-agent-settings-dialog-safety", "settings", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "one-time-token-persists-across-reopen-caught",
      law: "client-agent-settings-dialog-safety",
      history: "settings-admin-pasted-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "settings" ? { ...o, value: { failed: ["secretClearedOnReopenOk"] } } : o)),
    },
  ],
});
