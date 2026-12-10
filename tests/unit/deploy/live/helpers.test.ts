// `bun erga live` (deploy/live/helpers.ts, session.ts): the check pool, page traces and gotos.

import { expect, test } from "bun:test";
import {
  formatPageTrace,
  issuerLanding,
  liveConcurrency,
  maskLiveUrl,
  removeToken,
  runPool,
  traceOf,
  watchCallback,
  watchPage,
} from "../../../../deploy/live/helpers.ts";

test("live check pool bounds concurrency and removeToken removes by value safely under parallel runs", async () => {
  const tokens = ["t1", "t2", "t3"];
  removeToken(tokens, "t2");
  expect(tokens).toEqual(["t1", "t3"]);
  removeToken(tokens, "missing");
  expect(tokens).toEqual(["t1", "t3"]);

  let active = 0;
  let peak = 0;
  const done: number[] = [];
  const tasks = [0, 1, 2, 3, 4, 5].map((i) => async () => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    await Promise.resolve();
    done.push(i);
    active--;
  });
  await runPool(tasks, 2);
  expect(peak).toBe(2);
  expect(done.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  await runPool([], 3);
  expect(liveConcurrency(false)).toEqual({
    browserParallel: true,
    overlapOnceWithBrowsers: true,
    phase1Concurrency: 3,
    cleanupConcurrency: 6,
  });
  expect(liveConcurrency(true)).toEqual({
    browserParallel: true,
    overlapOnceWithBrowsers: true,
    phase1Concurrency: 3,
    cleanupConcurrency: 4,
  });

  const o = { origin: "https://app.example.com", issuer: "https://idp.example.com", doneAt: "/documents" };
  expect(issuerLanding("https://idp.example.com/authorize?state=x", o)).toBe("issuer");
  expect(issuerLanding("https://app.example.com/documents", o)).toBe("done");
  expect(issuerLanding("https://app.example.com/auth/username", o)).toBe("done");
  expect(issuerLanding("https://app.example.com/auth/oidc?next=/", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/oauth2/idpresponse?code=1", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/_edge/callback?code=1", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/documents", { origin: o.origin, issuer: o.issuer })).toBeNull();
});

test("live page trace records main-doc status, pending nav, request failures, page errors, and masks secrets", async () => {
  expect(maskLiveUrl("https://app.example.com/cb?code=abc&state=xyz&erga-pass=p1&t=tok&ok=1")).toBe(
    "https://app.example.com/cb?code=<masked>&state=<masked>&erga-pass=<masked>&t=<masked>&ok=1"
  );
  // A share link's token is after the "#", with or without a query before it; another page's fragment stays.
  expect(maskLiveUrl("goto https://app.example.com/s/#abc-DEF_123 tried twice")).toBe(
    "goto https://app.example.com/s/#<masked> tried twice"
  );
  expect(maskLiveUrl("https://app.example.com/s/?user=bob#abc-DEF_123")).toBe("https://app.example.com/s/?user=bob#<masked>");
  expect(maskLiveUrl("https://app.example.com/ada/doc#section-2")).toBe("https://app.example.com/ada/doc#section-2");
  expect(formatPageTrace(null, null)).toBe("");
  expect(
    formatPageTrace(
      {
        pendingDoc: { url: "https://pages.example.com/bob/doc/other.html", at: 1_000 },
        lastDoc: { url: "https://app.example.com/cy/doc", status: 200, cl: "141565" },
        reqFailed: [{ type: "document", url: "https://app.example.com/cy/doc", err: "The network connection was lost." }],
        pageErrors: ["ReferenceError: boom"],
      },
      { readyState: "complete", htmlLen: 38210, hasFrame: false, opacity: "0" },
      16_000
    )
  ).toBe(
    " (dom=complete/38210B/iframe=0, opacity=0, doc=200(141565B), pending=https://pages.example.com/bob/doc/other.html(15000ms), reqfail=[document https://app.example.com/cy/doc:The network connection was lost.], pageerr=[ReferenceError: boom])"
  );

  // Exercise watchPage and watchCallback with a minimal EventEmitter-like Page stub.
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const main = { id: "main" };
  const stub = {
    mainFrame: () => main,
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
    },
    innerText: async () => "fallback body",
  };
  const emit = (ev: string, arg: unknown) => {
    for (const fn of listeners.get(ev) ?? []) fn(arg);
  };
  const page = stub as unknown as Parameters<typeof watchPage>[0];
  const trace = watchPage(page);
  expect(watchPage(page)).toBe(trace);
  expect(traceOf(page)).toBe(trace);
  const cb = watchCallback(page, "https://app.example.com");
  expect(cb.failed()).toBe(false);

  const navReq = {
    isNavigationRequest: () => true,
    frame: () => main,
    url: () => "https://app.example.com/cy/doc?t=secret",
    resourceType: () => "document",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  };
  emit("request", navReq);
  expect(trace.pendingDoc?.url).toBe("https://app.example.com/cy/doc?t=<masked>");
  emit("response", {
    request: () => navReq,
    url: () => "https://app.example.com/cy/doc",
    status: () => 200,
    headers: () => ({ "content-length": "1234" }),
  });
  expect(trace.pendingDoc).toBeNull();
  expect(trace.lastDoc).toEqual({ url: "https://app.example.com/cy/doc", status: 200, cl: "1234" });

  // A request the browser has no answer to after UNANSWERED_MS shows in the trace: a stalled connection, named.
  const script = { isNavigationRequest: () => false, frame: () => main, url: () => "https://app.example.com/_erga/viewer.js?t=x" };
  const early = Date.now();
  emit("request", script);
  expect(formatPageTrace(trace, null, early + 4000)).not.toContain("unanswered");
  expect(formatPageTrace(trace, null, early + 20_000)).toMatch(
    /unanswered=1\(oldest \d+ms: https:\/\/app\.example\.com\/_erga\/viewer\.js\?t=<masked>\)/
  );
  emit("response", { request: () => script, url: () => script.url(), status: () => 200, headers: () => ({}) });
  expect(formatPageTrace(trace, null, early + 20_000)).not.toContain("unanswered");
  // A document whose connection was lost (WebKit's words) had no answer either: a stall, counted the same.
  const frameDoc = {
    isNavigationRequest: () => true,
    frame: () => ({}),
    url: () => "https://ab12cd34-cy.pages.example.net/cy/doc/index.html",
    resourceType: () => "document",
    failure: () => ({ errorText: "The network connection was lost." }),
  };
  emit("request", frameDoc);
  emit("requestfailed", frameDoc);
  expect(formatPageTrace(trace, null, early + 20_000)).toContain(
    "unanswered=1(connection lost: https://ab12cd34-cy.pages.example.net/cy/doc/index.html)"
  );
  trace.lost = [];
  trace.reqFailed.length = 0;

  emit("requestfailed", navReq);
  emit("pageerror", new Error("bad\nsecond line"));
  expect(trace.reqFailed).toEqual([{ type: "document", url: "https://app.example.com/cy/doc?t=<masked>", err: "net::ERR_ABORTED" }]);
  expect(trace.pageErrors).toEqual(["bad"]);

  emit("response", {
    request: () => navReq,
    url: () => "https://app.example.com/oauth2/idpresponse?code=secret",
    status: () => 500,
    headers: () => ({}),
    text: async () => "ALB 500 error",
  });
  expect(cb.failed()).toBe(true);
  await Promise.resolve();
  expect(await cb.detail()).toBe(" (callback 500: ALB 500 error)");

  // A page in another's markup (the CDN's own error page, 2026-12-10 21:28Z: its first 200 characters were all IE
  // comments) is read for its words, and the line names the CDN's ray, so the answer can be found in its logs.
  const html =
    '<!doctype html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]--> <head><title>example.com | 1001: DNS resolution error</title>' +
    "<style>body{margin:0}</style><script>var a=1;</script></head><body><h1>Error <span>1001</span></h1> <p>DNS resolution error</p></body></html>";
  emit("response", {
    request: () => navReq,
    url: () => "https://app.example.com/_edge/callback?code=secret",
    status: () => 409,
    headers: () => ({ "cf-ray": "8f00aa11bb22cc33-SJC" }),
    text: async () => html,
  });
  await Promise.resolve();
  expect(await cb.detail()).toBe(
    " (callback 409, ray 8f00aa11bb22cc33-SJC: example.com | 1001: DNS resolution error Error 1001 DNS resolution error)"
  );
});

test("a goto the browser aborts before any answer (Firefox's NS_ERROR_ABORT) is tried once more, and the check's line says so", async () => {
  const { gotoPage, withGotoNotes } = await import("../../../../deploy/live/session.ts");
  const fakePage = (errors: string[]) => {
    const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
    const main = {};
    let gotos = 0;
    const page = {
      mainFrame: () => main,
      frames: () => [],
      evaluate: async () => null,
      on: (ev: string, fn: (...a: unknown[]) => void) => void listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
      goto: async (url: string) => {
        const err = errors[gotos++];
        if (err == "answered") {
          const req = {
            isNavigationRequest: () => true,
            frame: () => main,
            url: () => url,
          };
          for (const fn of listeners.get("response") ?? [])
            fn({
              request: () => req,
              url: () => url,
              status: () => 200,
              headers: () => ({}),
            });
          throw new Error("page.goto: NS_ERROR_ABORT");
        }
        if (err) throw new Error(err);
      },
    };
    return {
      page: page as unknown as Parameters<typeof gotoPage>[0],
      gotos: () => gotos,
    };
  };
  const url = "https://app.example.com/bob/doc?t=secret";

  const aborted = fakePage(["page.goto: NS_ERROR_ABORT"]);
  const r = await withGotoNotes(async () => (await gotoPage(aborted.page, url), { ok: true, note: "frame ok" }));
  expect(aborted.gotos()).toBe(2);
  expect(r).toEqual({
    ok: true,
    note: "frame ok; goto https://app.example.com/bob/doc?t=<masked> tried twice: the browser aborted the first before any answer",
  });

  // Twice aborted: the check fails, as before.
  const twice = fakePage(["page.goto: NS_ERROR_ABORT", "page.goto: NS_ERROR_ABORT"]);
  await expect(gotoPage(twice.page, url)).rejects.toThrow(/NS_ERROR_ABORT/);
  // The server answered, or another error: never tried again.
  for (const errors of [["answered"], ["page.goto: Timeout 30000ms exceeded"]]) {
    const once = fakePage(errors);
    await expect(withGotoNotes(async () => (await gotoPage(once.page, url), { ok: true, note: "" }))).rejects.toThrow();
    expect(once.gotos()).toBe(1);
  }
  expect(await withGotoNotes(async () => ({ ok: true, note: "fine" }))).toEqual({ ok: true, note: "fine" });
});
