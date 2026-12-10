// Deep behavioral & security checks for agents/page-llm.ts.
import { Effect, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import type { AgentConfig } from "../../../agents/models.ts";
import { capped, domainLlmApi, isPageLlmPath, pageLlmApi } from "../../../agents/page-llm.ts";
import { type CallState, PAGE_LLM_LIMITS } from "../../../server/directory/index.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import type { Platform } from "../../../server/platform.ts";
import { pageToken } from "../../../server/sites/index.ts";
import { hex, sha256 } from "../../../shared/bytes.ts";
import { DEFAULT_PAGE_LLM_MODEL, MODELS } from "../../../shared/models.ts";
import type { FixedHistory } from "../index.ts";
import { check } from "./models-checks.ts";

export type PageLlmDeepCase = "pagellm-helpers-decide-and-limits" | "pagellm-stream-prompts-and-accounting";

export const PAGELLM_DEEP_CASES: readonly FixedHistory<PageLlmDeepCase>[] = [
  { name: "pagellm-helpers-decide-and-limits", history: "pagellm-helpers-decide-and-limits" },
  { name: "pagellm-stream-prompts-and-accounting", history: "pagellm-stream-prompts-and-accounting" },
];

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function okSse(text: string, inTok = 10, outTok = 5): Response {
  return sseResponse([
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "m1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inTok, output_tokens: 1 },
        },
      },
    },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: outTok } },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

async function callRoute(route: typeof pageLlmApi, req: Request, platform: Platform) {
  const res = toWeb(
    await Effect.runPromise(
      route.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
        Effect.provideService(CurrentPlatform, platform)
      )
    )
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

export async function runPageLlmDeepCase(kind: PageLlmDeepCase): Promise<boolean> {
  const realFetch = globalThis.fetch;
  const baseCfg: AgentConfig = {
    own: {},
    server: { anthropic: Redacted.make("sk-ant") },
    mode: "server",
    off: [],
    model: "haiku",
    effort: "medium",
  };

  let fetchResponder: (body: Record<string, unknown>) => Response = () => okSse("Hi");
  const seenFetchBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const raw = await req.text();
    const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    seenFetchBodies.push(parsed);
    return fetchResponder(parsed);
  }) as unknown as typeof fetch;

  const makePlat = (
    o: {
      domains?: string[];
      liveDocId?: string | null;
      session?: { login: string; name: string } | null;
      setting?: { on: boolean; model: string; who: "signed_in" | "all" };
      models?: string[];
      guestsOn?: boolean;
      maxTokens?: number;
      mineUsed?: { requests: number; tokens: number };
      guestsUsed?: { requests: number; tokens: number };
      allUsed?: { requests: number; tokens: number };
      agentSettingsFn?: () => Promise<AgentConfig | { missing: string }>;
      onGet?: (id: string) => void;
      onConfigGet?: (k: string) => void;
      onUsedByGuests?: () => void;
      onStart?: (a: { login: string; docId: string; model: string; reserved: number; budget: number }) => string | null;
      onWrite?: (id: string, st: CallState) => void;
    } = {}
  ) =>
    ({
      secret: "test-secret",
      deploy: { domains: o.domains ?? [] },
      edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
      site: () => ({
        served: async () =>
          o.liveDocId
            ? {
                same: false,
                served: {
                  page: {
                    gen: "g1",
                    docId: o.liveDocId,
                    address: "/ada/notes",
                    before: "",
                    after: "",
                    files: ["index.html"],
                    site: { redirects: [] },
                    at: 1,
                    version: 1,
                  },
                  bars: false,
                },
              }
            : null,
      }),
      signIn: { mode: "gate" },
      sessionOf: async () => (o.session === undefined ? { login: "ada", name: "Ada" } : o.session),
      agentSettings: () => (o.agentSettingsFn ? o.agentSettingsFn() : Promise.resolve(baseCfg)),
      directory: {
        get: async (id: string) => {
          o.onGet?.(id);
          return id ? { id, owner: "ada", slug: "notes", test: false } : null;
        },
        access: async () => "owner",
        config: {
          get: async (k: string) => {
            o.onConfigGet?.(k);
            if (k === "document_llm_api") return true;
            if (k === "document_llm_daily_usd") return 10;
            if (k === "document_llm_models") return o.models ?? ["haiku", "sonnet", DEFAULT_PAGE_LLM_MODEL];
            if (k === "document_llm_max_tokens") return o.maxTokens ?? 512;
            if (k === "document_llm_guests") return o.guestsOn ?? false;
            return false;
          },
        },
        pageLlm: {
          setting: async () => o.setting ?? { on: true, model: "haiku", who: "signed_in" },
          used: async (_at: number, login?: string) =>
            login ? (o.mineUsed ?? { requests: 0, tokens: 0 }) : (o.allUsed ?? { requests: 0, tokens: 0 }),
          usedByGuests: async () => {
            o.onUsedByGuests?.();
            return o.guestsUsed ?? { requests: 0, tokens: 0 };
          },
          start: async (a: { login: string; docId: string; model: string; reserved: number; budget: number }) =>
            o.onStart ? o.onStart(a) : "call-1",
          write: async (id: string, st: CallState) => o.onWrite?.(id, st),
        },
      },
    }) as unknown as Platform;

  try {
    if (kind === "pagellm-helpers-decide-and-limits") {
      // 1. isPageLlmPath & capped() exact boundaries
      check(
        isPageLlmPath("/api/llm") === true &&
          isPageLlmPath("/api/llm/") === false &&
          capped(undefined, 500) === 500 &&
          capped(120, 500) === 120 &&
          capped(0, 500) === 1 &&
          capped(999, 500) === 500 &&
          capped(12.9, 500) === 12,
        "isPageLlmPath and capped() enforce exact bounds"
      );

      // 2. status: non-default setting.model ("sonnet"), missing ?document passes "" (not undefined), missing cfg / no-key cfg turns status off
      const seenDocIds: unknown[] = [];
      const rSonnetStatus = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm?document=doc1"),
        makePlat({ setting: { on: true, model: "sonnet", who: "signed_in" } })
      );
      const rNoQueryDoc = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm"),
        makePlat({ onGet: (id) => seenDocIds.push(id) })
      );
      const rMissingCfgStatus = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm?document=doc1"),
        makePlat({ agentSettingsFn: async () => ({ missing: "none" }) })
      );
      const rNoKeyStatus = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm?document=doc1"),
        makePlat({ agentSettingsFn: async () => ({ ...baseCfg, server: {} }) })
      );
      check(
        rSonnetStatus.status === 200 &&
          rSonnetStatus.body?.on === true &&
          rSonnetStatus.body?.model === MODELS.sonnet.label &&
          rNoQueryDoc.status === 200 &&
          rNoQueryDoc.body?.on === false &&
          seenDocIds[0] === "" &&
          rMissingCfgStatus.body?.on === false &&
          rNoKeyStatus.body?.on === false,
        "status returns chosen model label, normalizes missing query.document to '', and marks off when cfg missing or key absent"
      );

      // 3. Exact method/origin/domain/guest/Sec-Fetch-Site error JSON texts & guest "off" (when doc off, NOT unseen -> 403 off, not 401 sign_in!)
      const tok = await pageToken("test-secret", "doc1", Date.now());
      const rBadOrig = await callRoute(pageLlmApi, new Request("https://erga.example/api/llm", { method: "POST", body: "{}" }), makePlat());
      const rBadMethod = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm", { method: "DELETE", headers: { Origin: "https://erga.example" } }),
        makePlat()
      );
      const rDomainOther = await callRoute(
        domainLlmApi,
        new Request("https://docs.example/_erga/api/llm", {
          method: "POST",
          headers: { Origin: "https://docs.example", "Content-Type": "application/json" },
          body: JSON.stringify({ document: "doc2", messages: [{ role: "user", content: "hi" }], token: tok }),
        }),
        makePlat({ domains: ["docs.example"], liveDocId: "doc1", session: null, guestsOn: true })
      );
      const rGuestDocOff = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm", {
          method: "POST",
          headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
          body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
        }),
        makePlat({ session: null, guestsOn: true, setting: { on: false, model: "haiku", who: "all" } })
      );
      const rGuestSignIn = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm", {
          method: "POST",
          headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
          body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
        }),
        makePlat({ session: null, guestsOn: false, setting: { on: true, model: "haiku", who: "all" } })
      );
      const guestSite = { domains: ["docs.example"], liveDocId: "doc1", session: null, guestsOn: true };
      const guestAsk = (p: Platform, headers: Record<string, string> = {}) =>
        callRoute(
          domainLlmApi,
          new Request("https://docs.example/_erga/api/llm", {
            method: "POST",
            headers: { Origin: "https://docs.example", "Content-Type": "application/json", ...headers },
            body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
          }),
          p
        );
      const rGuestCrossSite = await guestAsk(makePlat({ ...guestSite, setting: { on: true, model: "haiku", who: "all" } }), {
        "Sec-Fetch-Site": "cross-site",
      });
      // At the server's own address nobody signed out opens a document: no guest there, whatever the settings say.
      const rGuestHere = await callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm", {
          method: "POST",
          headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
          body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
        }),
        makePlat({ session: null, guestsOn: true, setting: { on: true, model: "haiku", who: "all" } })
      );
      check(
        rBadOrig.status === 403 &&
          rBadOrig.body?.error === "Forbidden" &&
          rBadOrig.body?.code === "error" &&
          rBadMethod.status === 405 &&
          rBadMethod.body?.error === "GET or POST" &&
          rBadMethod.body?.code === "error" &&
          rDomainOther.status === 403 &&
          rDomainOther.body?.error === "This site's pages call only its own model." &&
          rGuestDocOff.status === 403 &&
          rGuestDocOff.body?.code === "off" &&
          rGuestSignIn.status === 401 &&
          rGuestSignIn.body?.error === "Sign in to use this document's LLM API." &&
          rGuestCrossSite.status === 403 &&
          rGuestCrossSite.body?.error === "Forbidden" &&
          rGuestHere.status === 401 &&
          rGuestHere.body?.code === "sign_in",
        "method/origin/domain/guest/Sec-Fetch-Site return exact status, code, and error text"
      );

      // 4. Per-visitor vs per-guest rate limits, signed-in skipping usedByGuests(), config key names, unknown IP hash, and mid-request cfg loss
      let guestUsedCalls = 0;
      const cfgKeys: string[] = [];
      const postAsk = (p: Platform, body: Record<string, unknown> = { document: "doc1", messages: [{ role: "user", content: "hi" }] }) =>
        callRoute(
          pageLlmApi,
          new Request("https://erga.example/api/llm", {
            method: "POST",
            headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
          p
        );
      // Signed-in AT guest.requests (below visitor.requests) MUST SUCCEED, pass budget=10 to start(), and NOT call usedByGuests!
      const seenBudgets: number[] = [];
      const rVisitorUnder = await postAsk(
        makePlat({
          mineUsed: { requests: PAGE_LLM_LIMITS.guest.requests, tokens: 0 },
          onUsedByGuests: () => guestUsedCalls++,
          onConfigGet: (k) => cfgKeys.push(k),
          onStart: (a) => {
            seenBudgets.push(a.budget);
            return "c-vis";
          },
        })
      );
      // Signed-in AT visitor.requests MUST 429!
      const rVisitorOver = await postAsk(makePlat({ mineUsed: { requests: PAGE_LLM_LIMITS.visitor.requests, tokens: 0 } }));
      // Guest AT guest.requests (below visitor.requests) MUST 429!
      const rGuestOver = await guestAsk(
        makePlat({
          ...guestSite,
          setting: { on: true, model: "haiku", who: "all" },
          mineUsed: { requests: PAGE_LLM_LIMITS.guest.requests, tokens: 0 },
        })
      );
      // Guest with NO IP header hashes literal "unknown" (not "")
      const seenLogins: string[] = [];
      await guestAsk(
        makePlat({
          ...guestSite,
          setting: { on: true, model: "haiku", who: "all" },
          onStart: (a) => {
            seenLogins.push(a.login);
            return "c-ip";
          },
        })
      );
      const expectedUnknownIp = `ip:${hex((await sha256("unknown")).slice(0, 8))}`;

      // Race: agentSettings() returns valid cfg in decide() (call 1), then { missing, model: "script" } or key-less cfg in askHandler (call 2)!
      let settingsCall = 0;
      const rCfgLostMissing = await postAsk(
        makePlat({
          agentSettingsFn: async () =>
            ++settingsCall === 1 ? baseCfg : ({ missing: "gone", model: "script" } as unknown as { missing: string }),
        })
      );
      settingsCall = 0;
      const rCfgLostKey = await postAsk(
        makePlat({
          agentSettingsFn: async () => (++settingsCall === 1 ? baseCfg : { ...baseCfg, server: {} }),
        })
      );
      check(
        rVisitorUnder.status === 200 &&
          seenBudgets[0] === 10 &&
          guestUsedCalls === 0 &&
          cfgKeys.includes("document_llm_daily_usd") &&
          cfgKeys.includes("document_llm_max_tokens") &&
          rVisitorOver.status === 429 &&
          rVisitorOver.body?.code === "limit" &&
          String(rVisitorOver.body?.error ?? "").includes("hour's limit") &&
          rGuestOver.status === 429 &&
          rGuestOver.body?.code === "limit" &&
          seenLogins[0] === expectedUnknownIp &&
          rCfgLostMissing.status === 403 &&
          rCfgLostMissing.body?.code === "off" &&
          rCfgLostKey.status === 403 &&
          rCfgLostKey.body?.code === "off",
        "visitor vs guest limits, usedByGuests skip, config keys, unknown IP hash, and mid-request cfg loss are enforced"
      );
      return true;
    }

    // pagellm-stream-prompts-and-accounting
    const postAsk = (p: Platform, body: Record<string, unknown>) =>
      callRoute(
        pageLlmApi,
        new Request("https://erga.example/api/llm", {
          method: "POST",
          headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        p
      );

    // 1. Outbound prompt includes system & user message text; omits system when absent; successful SSE writes exact "answered" state with input/output tokens!
    const writes: CallState[] = [];
    seenFetchBodies.length = 0;
    fetchResponder = () => okSse("Hello world", 17, 9);
    const rWithSys = await postAsk(makePlat({ onWrite: (_id, st) => writes.push(st) }), {
      document: "doc1",
      system: "SYS-PROMPT",
      messages: [{ role: "user", content: "USER-Q" }],
      max_tokens: 77,
    });
    const rNoSys = await postAsk(makePlat({ onWrite: (_id, st) => writes.push(st) }), {
      document: "doc1",
      messages: [{ role: "user", content: "ONLY-USER" }],
    });
    const sysReq = seenFetchBodies[0]!;
    const noSysReq = seenFetchBodies[1]!;
    const stOk = writes[0]!;
    check(
      rWithSys.status === 200 &&
        rWithSys.body?.text === "Hello world" &&
        JSON.stringify(sysReq).includes("SYS-PROMPT") &&
        JSON.stringify(sysReq).includes("USER-Q") &&
        sysReq.max_tokens === 77 &&
        rNoSys.status === 200 &&
        noSysReq.system === undefined &&
        JSON.stringify(noSysReq).includes("ONLY-USER") &&
        stOk.state === "finished" &&
        stOk.used.input === 17 &&
        stOk.used.output === 9,
      "askHandler forwards system/messages/capped max_tokens and writes exact finished token usage"
    );

    // 2. Truncated SSE stream (no message_delta/message_stop -> finished=false!) fails 502 with "ended before it finished" and writes state="failed"!
    writes.length = 0;
    fetchResponder = () =>
      sseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "m2",
              type: "message",
              role: "assistant",
              model: "claude-haiku-5-5",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          },
        },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } } },
      ]);
    const rTrunc = await postAsk(makePlat({ onWrite: (_id, st) => writes.push(st) }), {
      document: "doc1",
      messages: [{ role: "user", content: "hi" }],
    });
    check(
      rTrunc.status === 502 && String(rTrunc.body?.error ?? "").includes("ended before it finished") && writes[0]?.state === "failed",
      "truncated SSE stream returns 502 and writes failed call state"
    );

    // 3. Mid-stream SSE error event fails 502 with provider message and writes state="failed"!
    writes.length = 0;
    fetchResponder = () =>
      sseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "m3",
              type: "message",
              role: "assistant",
              model: "claude-haiku-5-5",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          },
        },
        {
          event: "error",
          data: { type: "error", request_id: "req_1", error: { type: "overloaded_error", message: "provider overloaded now" } },
        },
        {
          event: "error",
          data: { type: "error", request_id: "req_2", error: { type: "api_error", message: "second error ignored" } },
        },
      ]);
    const rStreamErr = await postAsk(makePlat({ onWrite: (_id, st) => writes.push(st) }), {
      document: "doc1",
      messages: [{ role: "user", content: "hi" }],
    });
    check(
      rStreamErr.status === 502 &&
        String(rStreamErr.body?.error ?? "").includes("provider overloaded now") &&
        writes[0]?.state === "failed",
      "mid-stream SSE error event returns 502 with provider message and writes failed call state"
    );
    return true;
  } finally {
    globalThis.fetch = realFetch;
  }
}
