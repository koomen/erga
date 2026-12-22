// `bun erga live` (deploy/live/helpers.ts, session.ts): the check pool, page traces and gotos.

import { expect, test } from "bun:test";
import {
  albLanding,
  formatPageTrace,
  issuerLanding,
  liveConcurrency,
  longestPause,
  maskLiveUrl,
  oldestWaiting,
  pauseNote,
  probeAddress,
  removeToken,
  runPool,
  stallNote,
  traceOf,
  watchCallback,
  watchPage,
} from "../../../../deploy/live/helpers.ts";

test("two AWS tabs: only a main page 401 on the callback permits the manual recovery check", () => {
  const origin = "https://app.example.com";
  const callback = origin + "/oauth2/idpresponse?code=example";
  const seen = (url: string, status: number) => ({ url, status, cl: "" });
  expect(albLanding(origin, callback, seen(callback, 401))).toBe("callback 401");
  expect(albLanding(origin, callback, seen(callback, 403))).toBe("callback 403");
  expect(albLanding(origin, callback, seen(origin + "/documents", 401))).toBeNull();
  expect(albLanding(origin, callback, seen("https://other.example.com/oauth2/idpresponse", 401))).toBeNull();
  expect(albLanding(origin, origin + "/documents", seen(origin + "/documents", 200))).toBe("Documents 200");
});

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
  // A value goes whole, with its hyphens, dots and escapes; a line's words after its address stay, and a masked line stays as it is.
  expect(maskLiveUrl("https://app.example.com/cb?code=ab-c_d.e~f%2Bg&ok=1")).toBe("https://app.example.com/cb?code=<masked>&ok=1");
  const line = 'goto "https://app.example.com/cb?code=<masked>&next=/" tried twice';
  expect(maskLiveUrl('goto "https://app.example.com/cb?code=abc&next=/" tried twice')).toBe(line);
  expect(maskLiveUrl(line)).toBe(line);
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
    " (dom=complete/38210B/iframe=0, opacity=0, doc=200(141565B), pending=https://pages.example.com/bob/doc/other.html(15000ms), reqfail=1[document app.example.com/cy/doc:The network connection was lost.], pageerr=[ReferenceError: boom])"
  );

  // Many failed requests with long addresses: three, each cut, and how many more, so the line's end survives its cut.
  const long = `https://pages.example.com/${"x".repeat(200)}.js?v=${"y".repeat(100)}`;
  const many = formatPageTrace(
    {
      pendingDoc: null,
      lastDoc: null,
      reqFailed: Array.from({ length: 7 }, () => ({ type: "script", url: long, err: "NS_BINDING_ABORTED" })),
      pageErrors: ["E"],
    },
    null,
    0
  );
  expect(many).toMatch(
    /^ \(reqfail=7\[(script pages\.example\.com\/x{41}…:NS_BINDING_ABORTED; ){2}script pages\.example\.com\/x{41}…:NS_BINDING_ABORTED; \+4\], pageerr=\[E\]\)$/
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
  const { gotoPage, withCheckNotes } = await import("../../../../deploy/live/session.ts");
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
  const r = await withCheckNotes(async () => (await gotoPage(aborted.page, url), { ok: true, note: "frame ok" }));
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
    await expect(withCheckNotes(async () => (await gotoPage(once.page, url), { ok: true, note: "" }))).rejects.toThrow();
    expect(once.gotos()).toBe(1);
  }
  expect(await withCheckNotes(async () => ({ ok: true, note: "fine" }))).toEqual({ ok: true, note: "fine" });
});

// 2026-12-10 23:01Z and 2026-12-11 00:22Z: Firefox had no answer for 20-30 s; the Worker had answered in ms, or was
// never asked. At a stall the check asks the same address again, from the runner and from a fresh context of the
// same browser, and says whose stall it was.
test("a stall's note says whose it was: the browser's, one connection's, or the server's", () => {
  const trace = { pendingDoc: null, lastDoc: null, reqFailed: [], pageErrors: [], waiting: new Map() };
  trace.waiting.set({}, { url: "https://app.example.com/_erga/viewer.js?t=<masked>", at: 1000 });
  trace.waiting.set({}, { url: "https://app.example.com/late.js", at: 20_000 });
  expect(oldestWaiting(trace, 21_000)?.url).toBe("https://app.example.com/_erga/viewer.js?t=<masked>");
  expect(oldestWaiting(trace, 5000)).toBeNull();
  // The probe never asks the stalled address again: a sign-in callback's one-time code, a share link's token.
  expect(probeAddress("https://app.example.com/_edge/callback?state=s1&code=c1")).toBe("https://app.example.com/api/health");
  expect(probeAddress("https://app.example.com/s/?t=x#tok")).toBe("https://app.example.com/api/health");
  expect(probeAddress("https://ab12cd34-cy.pages.example.net/cy/doc/index.html?erga-pass=p")).toBe(
    "https://ab12cd34-cy.pages.example.net/api/health"
  );
  const ok = { status: 200, ms: 40 };
  const ok2 = { status: 302, ms: 90 };
  expect(stallNote({ name: "firefox", runner: ok, browser: null, same: null, script: { ms: 3 } })).toBe(
    "stall=firefox(health: runner 200 in 40ms, fresh firefox none in 5s; / in its context none in 5s; its script in 3ms)"
  );
  // 2026-12-11 00:22Z and 01:37Z: the Worker answered the goto in 220-300 ms; that page stayed at about:blank. A page
  // of the stalled one's own context (its cookies, its service worker) tells it from the browser's.
  expect(stallNote({ name: "firefox", runner: ok, browser: ok2, same: null, script: null })).toBe(
    "stall=context(health: runner 200 in 40ms, fresh firefox 302 in 90ms; / in its context none in 5s; its script none in 5s)"
  );
  expect(stallNote({ name: "firefox", runner: ok, browser: ok2, same: ok, script: { ms: 3 } })).toBe(
    "stall=connection(health: runner 200 in 40ms, fresh firefox 302 in 90ms; / in its context 200 in 40ms; its script in 3ms)"
  );
  expect(stallNote({ name: "webkit", runner: null, browser: null, same: null, script: { ms: 3 } })).toBe(
    "stall=server(health: runner none in 5s, fresh webkit none in 5s; / in its context none in 5s; its script in 3ms)"
  );
});

// 2026-12-10 23:01Z and 2026-12-11 00:22Z: the run of one server sent nothing for 8-16 s, all its browsers at once.
// The run's own 250 ms tick measures how long its event loop stopped, and a check's line says so.
test("a check's line says how long the run itself was paused while it ran", () => {
  const pauses = [
    { at: 10_000, ms: 300 },
    { at: 30_000, ms: 16_200 },
    { at: 60_000, ms: 2000 },
  ];
  expect(longestPause(pauses, 0, 12_000)).toBe(300);
  expect(longestPause(pauses, 20_000, 25_000)).toBe(16_200);
  expect(longestPause(pauses, 31_000, 50_000)).toBe(0);
  expect(longestPause(pauses, 0, 70_000)).toBe(16_200);
  expect(pauseNote(300)).toBe("");
  expect(pauseNote(16_200)).toBe("run paused 16.2s");
});

// 2026-12-11 01:37Z: the first stall after the probe landed had no `stall=` on its line: the line is cut at 300
// characters (short), and the note came after the long unanswered address. It comes first now.
test("a stalled goto's line keeps its stall note within the cut", async () => {
  const { gotoPage, short } = await import("../../../../deploy/live/session.ts");
  // Bound to 127.0.0.1, not every address: a port that is ours on all of them can still be another server's on
  // 127.0.0.1, which then answers (2026-12-11, the merger's gate: "runner 400 in 2ms").
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const origin = `http://127.0.0.1:${server.port}`;
  const url = `${origin}/bob/live-check-firefox-2026-12-11t01-37-935966-with-a-long-enough-address`;
  const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
  const main = {};
  const page = {
    mainFrame: () => main,
    frames: () => [{ url: () => "about:blank", innerText: async () => "" }],
    evaluate: async () => ({ readyState: "complete", htmlLen: 39, hasFrame: false, opacity: null }),
    context: () => ({ browser: () => null }),
    on: (ev: string, fn: (...a: unknown[]) => void) => void listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
    goto: async (u: string) => {
      const req = { isNavigationRequest: () => true, frame: () => main, url: () => u };
      for (const fn of listeners.get("request") ?? []) fn(req);
      for (const w of traceOf(page as never)?.waiting?.values() ?? []) w.at -= 31_098;
      if (traceOf(page as never)?.pendingDoc) traceOf(page as never)!.pendingDoc!.at -= 31_098;
      throw new Error("page.goto: Timeout 30000ms exceeded.\nCall log: navigating");
    },
  };
  try {
    const line = await gotoPage(page as never, url).then(
      () => "",
      (e) => short(e)
    );
    expect(line).toMatch(
      /stall=browser\(health: runner 200 in \d+ms, fresh browser none in 5s; \/ in its context none in 5s; its script in \d+ms\)/
    );
    expect(line).toContain("unanswered=1");
  } finally {
    server.stop(true);
  }
});

test("a live run's telemetry row names each timed check with the seconds it took", async () => {
  const { checkSeconds, pass, timed } = await import("../../../../deploy/live/session.ts");
  const r = await timed(async () => pass("fine"));
  expect(r).toMatchObject({ ok: true, note: "fine" });
  expect(r.sec).toBeGreaterThanOrEqual(0);
  expect(
    checkSeconds([
      { check: "A cold link", browser: "firefox", ok: true, note: "", sec: 2.5 },
      { check: "Offline reload", browser: "", ok: false, note: "no frame", sec: 20.1 },
      { check: "Attach-self 1/7", browser: "", ok: true, note: "" },
    ])
  ).toEqual({ "A cold link (firefox)": 2.5, "Offline reload": 20.1 });
});
