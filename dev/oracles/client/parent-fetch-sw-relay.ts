// Oracle (Part 2: port relay, streaming, timeouts, multi-client isolation, stale LOADER_CACHE refresh)
// for client/inline/parent-fetch-sw.ts.
// Imported by dev/oracles/client/parent-fetch-offline-laws.ts.

import { LOADER_CACHE } from "../../../shared/offline.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import {
  checkEq,
  DEC,
  ENC,
  type FakeClient,
  type FakePort,
  LOADER_PATH,
  makeFakePort,
  mountParentFetchSw,
  PAGES,
  settled,
  settleMicro,
} from "./parent-fetch-sw-protocol.ts";

type RelayScenario =
  | "portBindReplaceAndNavConsume"
  | "multiClientDropAndBoundOrphanIsolation"
  | "needPortThrottleWaiterAndAskedAtReset"
  | "singleShotRepliesAndMessageGuards"
  | "chunkedStreamPullCancelAndIdle"
  | "ackDeadlineRetryStaleLoaderAndBye";

async function runRelayScenario(scenario: RelayScenario): Promise<string[]> {
  const bad: string[] = [];
  const bind = (sw: ReturnType<typeof mountParentFetchSw>, client: FakeClient, ports: FakePort[]) =>
    sw.fire("message", {
      data: { type: "erga-pf-port" },
      source: { id: client.id, url: client.url, postMessage: (m: unknown) => client.posted.push(m) },
      ports,
    });

  if (scenario == "portBindReplaceAndNavConsume") {
    const clients: FakeClient[] = [
      { id: "c1", url: `${PAGES}/ada/notes/`, posted: [] },
      { id: "c-other", url: `${PAGES}/ada/notes/`, posted: [] },
    ];
    const sw = mountParentFetchSw({ clients });
    try {
      const p1 = makeFakePort("p1");
      const ack1 = makeFakePort("ack1");
      await bind(sw, clients[0]!, [p1, ack1]);
      checkEq(bad, "ack1", ack1.sent, ["ok"]);
      await bind(sw, clients[0]!, [p1]);
      checkEq(bad, "same-port-stays-open", p1.closed, false);

      const p2 = makeFakePort("p2", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          p2.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("from-p2").buffer });
        }
      });
      const r1 = sw.dispatchFetch({ url: `${PAGES}/ada/notes/a.txt`, clientId: "c1" });
      await settleMicro(16);
      checkEq(bad, "p1-received-fetch", (p1.sent[0] as { type?: string })?.type, "erga-pf-fetch");
      await bind(sw, clients[0]!, [p2]);
      checkEq(bad, "p1-closed-on-replace", p1.closed, true);
      checkEq(
        bad,
        "p1-got-bye",
        p1.sent.some((m) => (m as { type?: string })?.type == "erga-pf-bye"),
        true
      );
      const res1 = await settled(r1.responded!, "retried-on-p2");
      checkEq(bad, "retried-on-p2", [res1.status, await settled(res1.text(), "r1-text")], [200, "from-p2"]);

      // Bind a second fresh port pFresh on c-other; nav from bound c1 uses p2 and must NOT consume fresh[scope]==pFresh.
      const pFresh = makeFakePort("pFresh", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pFresh.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("from-fresh").buffer });
        }
      });
      await bind(sw, clients[1]!, [pFresh]);
      const navBound = await settled(
        sw.dispatchFetch({ url: `${PAGES}/ada/notes/nav-bound.html`, mode: "navigate", destination: "iframe", clientId: "c1" }).responded!,
        "nav-bound"
      );
      checkEq(bad, "nav-bound-uses-p2", [navBound.status, await settled(navBound.text(), "nb-t")], [200, "from-p2"]);
      checkEq(bad, "nav-flag-true", (p2.sent.at(-1) as { navigate?: boolean })?.navigate, true);

      // Fresh port pFresh is still unconsumed; frame nav with resultingClientId consumes pFresh and binds c-next.
      const navRes = await settled(
        sw.dispatchFetch({ url: `${PAGES}/ada/notes/next.html`, mode: "navigate", destination: "iframe", resultingClientId: "c-next" })
          .responded!,
        "nav-fresh"
      );
      checkEq(bad, "nav-used-fresh-port", [navRes.status, await settled(navRes.text(), "nav-text")], [200, "from-fresh"]);

      const nav2Res = await settled(
        sw.dispatchFetch({ url: `${PAGES}/ada/notes/third.html`, mode: "navigate", destination: "iframe" }).responded!,
        "nav2-loader"
      );
      checkEq(
        bad,
        "fresh-consumed-second-nav-loader",
        [nav2Res.status, await settled(nav2Res.text(), "nav2-text")],
        [200, "net:/erga-loader"]
      );

      const subRes = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/style.css`, clientId: "c-next" }).responded!, "sub-bound");
      checkEq(bad, "resultingClientId-bound", [subRes.status, await settled(subRes.text(), "sub-text")], [200, "from-fresh"]);
    } finally {
      sw.restore();
    }
    return bad;
  }

  if (scenario == "multiClientDropAndBoundOrphanIsolation") {
    const clients: FakeClient[] = [
      { id: "c-ada", url: `${PAGES}/ada/notes/`, posted: [] },
      { id: "c-ada2", url: `${PAGES}/ada/notes/`, posted: [] },
      { id: "c-bob", url: `${PAGES}/bob/secret/`, posted: [] },
      { id: "c-sub", url: `${PAGES}/ada/notes/page.html`, posted: [] },
      { id: "c-noscope", url: `${PAGES}/favicon.ico`, posted: [] },
    ];
    const sw = mountParentFetchSw({ clients });
    try {
      // 1. Multi-client drop isolation: dropping pAda must NOT drop pBob's port/pending/stream or pAdaFresh in fresh[scope].
      let bobPendId = 0;
      let bobStreamId = 0;
      const pAda = makeFakePort("pAda", (msg) => {
        const d = msg as { type?: string; id?: number; path?: string };
        if (d?.type == "erga-pf-fetch" && d.path?.endsWith("stream") && typeof d.id == "number") {
          pAda.deliver({ type: "erga-pf-head", id: d.id, status: 200, headers: [] });
        }
      });
      const pAdaFresh = makeFakePort("pAdaFresh", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pAdaFresh.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("ada-fresh").buffer });
        }
      });
      const pBob = makeFakePort("pBob", (msg) => {
        const d = msg as { type?: string; id?: number; path?: string };
        if (d?.type != "erga-pf-fetch" || typeof d.id != "number") return;
        if (d.path?.endsWith("stream")) {
          bobStreamId = d.id;
          pBob.deliver({ type: "erga-pf-head", id: d.id, status: 200, headers: [] });
        } else if (d.path?.endsWith("after")) {
          pBob.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("bob-ok").buffer });
        } else {
          bobPendId = d.id;
        }
      });
      await bind(sw, clients[0]!, [pAda]);
      await bind(sw, clients[1]!, [pAdaFresh]);
      await bind(sw, clients[2]!, [pBob]);

      const adaStreamRes = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/stream`, clientId: "c-ada" }).responded!, "ada-s");
      const bobStreamRes = await settled(sw.dispatchFetch({ url: `${PAGES}/bob/secret/stream`, clientId: "c-bob" }).responded!, "bob-s");
      const adaPend = sw.dispatchFetch({ url: `${PAGES}/ada/notes/pend`, clientId: "c-ada" });
      const bobPend = sw.dispatchFetch({ url: `${PAGES}/bob/secret/pend`, clientId: "c-bob" });
      const adaRead = adaStreamRes.body!.getReader().read();
      const bobRead = bobStreamRes.body!.getReader().read();
      await settleMicro(16);

      // Drop ONLY pAda via bye -> ada stream errors "dead", ada pending retries on pAdaFresh, while bob stays 100% alive!
      pAda.deliver({ type: "erga-pf-bye" });
      await settleMicro(16);
      checkEq(
        bad,
        "ada-stream-dead",
        await settled(
          adaRead.then(
            () => "ok",
            (e: Error) => e.message
          ),
          "ar"
        ),
        "dead"
      );
      checkEq(bad, "pBob-still-open", pBob.closed, false);
      pBob.deliver({ type: "erga-pf-res", id: bobPendId, status: 200, headers: [], body: ENC.encode("bob-ok").buffer });
      pBob.deliver({ type: "erga-pf-chunk", id: bobStreamId, data: ENC.encode("bob-chunk").buffer });
      pBob.deliver({ type: "erga-pf-end", id: bobStreamId });
      const [bobPendRes, bobChunk, adaRetryRes] = await settled(
        Promise.all([bobPend.responded!, bobRead, adaPend.responded!]),
        "multi-drop"
      );
      checkEq(bad, "bob-survived-ada-drop", [await settled(bobPendRes.text(), "bt"), DEC.decode(bobChunk.value)], ["bob-ok", "bob-chunk"]);
      // Dropping pAda must not have dropped c-bob's port mapping or retried bobPend (only 1 fetch sent for /pend).
      checkEq(bad, "bob-pend-not-retried", pBob.sent.filter((m) => (m as { path?: string })?.path == "/bob/secret/pend").length, 1);
      const bobAfterDrop = await settled(sw.dispatchFetch({ url: `${PAGES}/bob/secret/after`, clientId: "c-bob" }).responded!, "bob-after");
      checkEq(bad, "c-bob-still-bound-after-ada-drop", [bobAfterDrop.status, await settled(bobAfterDrop.text(), "bat")], [200, "bob-ok"]);
      checkEq(bad, "ada-retried-on-preserved-fresh", await settled(adaRetryRes.text(), "at"), "ada-fresh");

      // 2. Bound orphan client (cls.get("c-orphan") == undefined): exercises `if (bound && scope && scopes.get(bound) && scopes.get(bound) != scope)`.
      const pOrphan = makeFakePort("pOrphan", (msg) => {
        const d = msg as { type?: string; id?: number; path?: string };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pOrphan.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode(`orph:${d.path}`).buffer });
        }
      });
      await sw.fire("message", {
        data: { type: "erga-pf-port" },
        source: { id: "c-orphan", url: `${PAGES}/ada/notes/`, postMessage: () => {} },
        ports: [pOrphan],
      });
      const orphCross = await settled(sw.dispatchFetch({ url: `${PAGES}/bob/secret/x.css`, clientId: "c-orphan" }).responded!, "orph-x");
      checkEq(bad, "orphan-cross-doc-403", [orphCross.status, orphCross.headers.get("cache-control")], [403, "no-store"]);
      const orphSame = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/ok.css`, clientId: "c-orphan" }).responded!, "orph-ok");
      checkEq(bad, "orphan-same-doc-200", [orphSame.status, await settled(orphSame.text(), "os")], [200, "orph:/ada/notes/ok.css"]);
      const orphRoot = await settled(sw.dispatchFetch({ url: `${PAGES}/favicon.ico`, clientId: "c-orphan" }).responded!, "orph-root");
      checkEq(bad, "orphan-empty-scope-200", orphRoot.status, 200);

      // 3. Unscoped port (c-noscope with /favicon.ico -> scope == "") routes any doc scope cleanly.
      const pNoScope = makeFakePort("pNoScope", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pNoScope.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("noscope-ok").buffer });
        }
      });
      await bind(sw, clients[4]!, [pNoScope]);
      const nsRes = await settled(sw.dispatchFetch({ url: `${PAGES}/bob/secret/a.css`, clientId: "c-noscope" }).responded!, "ns");
      checkEq(bad, "unscoped-port-serves-any-scope", [nsRes.status, await settled(nsRes.text(), "nst")], [200, "noscope-ok"]);

      // 4. find() binds ports.set(clientId, hit) on non-nav (c-sub) with zero need-port, then survives fresh consumption!
      const pFind = makeFakePort("pFind", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pFind.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("from-find").buffer });
        }
      });
      await sw.fire("message", {
        data: { type: "erga-pf-port" },
        source: { id: "c-loader-tmp", url: `${PAGES}/ada/notes/`, postMessage: () => {} },
        ports: [pFind],
      });
      const sub1 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/f1.css`, clientId: "c-sub" }).responded!, "sub1");
      checkEq(bad, "c-sub-found-fresh-no-need-port", [sub1.status, clients[3]!.posted.length], [200, 0]);
      // Non-nav sub1 must NOT have deleted fresh[/ada/notes/]: nav still gets pFind ("from-find"), then consumes fresh.
      const navAfterSub = await settled(
        sw.dispatchFetch({ url: `${PAGES}/ada/notes/index.html`, mode: "navigate", destination: "iframe" }).responded!,
        "consume-fresh"
      );
      checkEq(bad, "non-nav-kept-fresh-for-nav", await settled(navAfterSub.text(), "nas"), "from-find");
      // Now fresh is gone, yet c-sub STILL routes via pFind because find() called ports.set("c-sub", pFind)!
      const sub2 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/f2.css`, clientId: "c-sub" }).responded!, "sub2");
      checkEq(bad, "c-sub-remained-bound-after-fresh-consumed", [sub2.status, await settled(sub2.text(), "s2t")], [200, "from-find"]);
      // Meanwhile an unbound empty clientId still sees fresh gone -> 503 after waiter timeout.
      const subEmpty = sw.dispatchFetch({ url: `${PAGES}/ada/notes/f3.css`, clientId: "" });
      await settleMicro(16);
      await sw.advance(2500);
      checkEq(bad, "empty-clientId-not-bound", (await settled(subEmpty.responded!, "se")).status, 503);
    } finally {
      sw.restore();
    }
    return bad;
  }

  if (scenario == "needPortThrottleWaiterAndAskedAtReset") {
    const clients: FakeClient[] = [
      { id: "c-ada", url: `${PAGES}/ada/notes/`, posted: [] },
      { id: "c-ada2", url: `${PAGES}/ada/notes/other.html`, posted: [] },
      { id: "c-bob", url: `${PAGES}/bob/other/`, posted: [] },
    ];
    const sw = mountParentFetchSw({ clients });
    try {
      // Unbound c-ada asks ONLY target c-ada (not sibling c-ada2 or c-bob) with exact { type: "erga-pf-need-port" }.
      const req1 = sw.dispatchFetch({ url: `${PAGES}/ada/notes/a.css`, clientId: "c-ada" });
      await settleMicro(16);
      checkEq(
        bad,
        "asked-only-target-c-ada",
        [clients[0]!.posted, clients[1]!.posted.length, clients[2]!.posted.length],
        [[{ type: "erga-pf-need-port" }], 0, 0]
      );

      await sw.advance(400);
      const req2 = sw.dispatchFetch({ url: `${PAGES}/ada/notes/b.css`, clientId: "c-ada" });
      await settleMicro(16);
      checkEq(bad, "throttled-at-400ms", clients[0]!.posted.length, 1);

      await sw.advance(1);
      const req3 = sw.dispatchFetch({ url: `${PAGES}/ada/notes/c.css`, clientId: "c-ada" });
      await settleMicro(16);
      checkEq(bad, "re-asked-at-401ms", clients[0]!.posted.length, 2);

      const p = makeFakePort("p-wake", (msg) => {
        const d = msg as { type?: string; id?: number; path?: string };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          p.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode(d.path!).buffer });
        }
      });
      await bind(sw, clients[0]!, [p]);
      const [r1, r2, r3] = await settled(Promise.all([req1.responded!, req2.responded!, req3.responded!]), "wake-all");
      checkEq(
        bad,
        "all-waiters-woke",
        [await settled(r1.text(), "t1"), await settled(r2.text(), "t2"), await settled(r3.text(), "t3")],
        ["/ada/notes/a.css", "/ada/notes/b.css", "/ada/notes/c.css"]
      );

      // Because bindPort deleted askedAt[cid] and askedAt[scope], dropping p and fetching within 50ms immediately re-asks!
      p.deliver({ type: "erga-pf-bye" });
      await sw.advance(50);
      const afterReset = sw.dispatchFetch({ url: `${PAGES}/ada/notes/d.css`, clientId: "c-ada" });
      await settleMicro(16);
      checkEq(bad, "bindPort-cleared-askedAt-cid", clients[0]!.posted.length, 3);
      // (A page's own file waits 30 s for its page's port: the protocol's Law 2.)
      await sw.advance(30_000);
      await settled(afterReset.responded!, "ar503");
      // Erga's own file with no port waits one round, 2.5 s, and comes from the network (not 30 s, as a page's file).
      const own = sw.dispatchFetch({ url: `${PAGES}/_erga/reader-abc.js`, clientId: "c-ada" });
      await settleMicro(16);
      await sw.advance(2500);
      checkEq(
        bad,
        "erga-file-from-network-at-2500ms",
        await settled((await settled(own.responded!, "own")).text(), "own-t"),
        "net:/_erga/reader-abc.js"
      );

      // Empty clientId uses askWindows(scope) with matchAll({ type: "window" }); no match -> fast 503.
      const noWin = sw.dispatchFetch({ url: `${PAGES}/charlie/doc/x.css`, clientId: "" });
      checkEq(bad, "no-matching-window-fast-503", (await settled(noWin.responded!, "no-win")).status, 503);
      checkEq(bad, "matchAll-window-opt", sw.matchAllOpts.at(-1), { type: "window" });

      // Concurrent waiters, each with no client of its own (one round of 2.5 s): ada's times out at t+2500 while bob's
      // (started at t+1000) stays in waiters and wakes at t+2600!
      await sw.advance(500);
      const wAda = sw.dispatchFetch({ url: `${PAGES}/ada/notes/w1.css`, clientId: "" });
      await settleMicro(16);
      await sw.advance(1000);
      const wBob = sw.dispatchFetch({ url: `${PAGES}/bob/other/w2.css`, clientId: "" });
      await settleMicro(16);
      checkEq(bad, "asked-matching-bob-window", clients[2]!.posted.length, 1);
      await sw.advance(1500); // wAda hits 2500ms and removes ONLY itself (w != wake)
      checkEq(bad, "wAda-timed-out", (await settled(wAda.responded!, "wAda")).status, 503);
      await sw.advance(100); // t+2600: wBob still waiting -> bind pBob wakes wBob!
      const pBob = makeFakePort("pBob", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          pBob.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("bob-woke").buffer });
        }
      });
      await bind(sw, clients[2]!, [pBob]);
      const bobRes = await settled(wBob.responded!, "wBob-woke");
      checkEq(bad, "wBob-woke-after-wAda-timeout", [bobRes.status, await settled(bobRes.text(), "bwt")], [200, "bob-woke"]);
    } finally {
      sw.restore();
    }
    return bad;
  }

  if (scenario == "singleShotRepliesAndMessageGuards") {
    const clients: FakeClient[] = [{ id: "c1", url: `${PAGES}/ada/notes/`, posted: [] }];
    const sw = mountParentFetchSw({ clients });
    const received: Record<string, unknown>[] = [];
    let replyMode: "normal" | "redirect" | "badStatus" | "headStream" | "s204" | "s304" = "normal";
    try {
      const p = makeFakePort("p1", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type != "erga-pf-fetch" || typeof d.id != "number") return;
        received.push(d as Record<string, unknown>);
        if (replyMode == "redirect") p.deliver({ type: "erga-pf-res", id: d.id, redirect: "/ada/notes/target.html?x=1" });
        else if (replyMode == "badStatus") p.deliver({ type: "erga-pf-res", id: d.id, headers: [["x-ok", "1"]] });
        else if (replyMode == "headStream") p.deliver({ type: "erga-pf-head", id: d.id, status: 200, headers: [["x-stream", "1"]] });
        else if (replyMode == "s204") p.deliver({ type: "erga-pf-res", id: d.id, status: 204, body: ENC.encode("x").buffer });
        else if (replyMode == "s304") p.deliver({ type: "erga-pf-res", id: d.id, status: 304, body: ENC.encode("x").buffer });
        else {
          p.deliver({
            type: "erga-pf-res",
            id: d.id,
            status: 206,
            statusText: "Partial Content",
            headers: [
              ["x-multi", "a"],
              ["x-multi", "b"],
              ["bad header\r\nname", "skip"],
              ["content-type", "text/plain"],
            ],
            body: ENC.encode("slice").buffer,
          });
        }
      });
      await sw.fire("install");
      await bind(sw, clients[0]!, [p]);

      // Message guards: erga-pf-port without ports[0] and unrelated message with a port must NOT bind or clear!
      const pIgnored = makeFakePort("pIgnored");
      await sw.fire("message", {
        data: { type: "erga-pf-port" },
        source: { id: "c1", url: clients[0]!.url, postMessage: () => {} },
        ports: [],
      });
      await sw.fire("message", {
        data: { type: "unrelated" },
        source: { id: "c1", url: clients[0]!.url, postMessage: () => {} },
        ports: [pIgnored],
      });
      checkEq(
        bad,
        "message-guards-kept-p-and-cache",
        [p.closed, pIgnored.onmessage == null, sw.store.has(LOADER_CACHE)],
        [false, true, true]
      );

      const rNormal = await settled(
        sw.dispatchFetch({
          url: `${PAGES}/ada/notes/file.bin?v=2`,
          method: "GET",
          clientId: "c1",
          cache: "no-store",
          headers: { range: "bytes=0-4", "x-erga-page": "1" },
        }).responded!,
        "normal"
      );
      checkEq(
        bad,
        "normal-fetch-fields",
        [
          received[0]!.path,
          received[0]!.search,
          received[0]!.method,
          received[0]!.range,
          received[0]!.navigate,
          received[0]!.pageHeader,
          received[0]!.bypass,
        ],
        ["/ada/notes/file.bin", "?v=2", "GET", "bytes=0-4", false, true, true]
      );
      checkEq(
        bad,
        "normal-reply",
        [rNormal.status, rNormal.statusText, rNormal.headers.get("x-multi"), await settled(rNormal.text(), "nt")],
        [206, "Partial Content", "a, b", "slice"]
      );

      await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/r1`, clientId: "c1", cache: "reload" }).responded!, "r1");
      await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/r2`, clientId: "c1", cache: "no-cache" }).responded!, "r2");
      await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/r3`, clientId: "c1", cache: "default" }).responded!, "r3");
      checkEq(bad, "bypass-flags", [received[1]!.bypass, received[2]!.bypass, received[3]!.bypass], [true, true, false]);

      replyMode = "redirect";
      const rRedir = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/old`, clientId: "c1" }).responded!, "redir");
      checkEq(bad, "redirect-302", [rRedir.status, rRedir.headers.get("location")], [302, `${PAGES}/ada/notes/target.html?x=1`]);

      replyMode = "badStatus";
      checkEq(
        bad,
        "non-numeric-status-502",
        (await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/bad`, clientId: "c1" }).responded!, "bad")).status,
        502
      );

      replyMode = "headStream";
      const rHead = await settled(
        sw.dispatchFetch({ url: `${PAGES}/ada/notes/big.bin`, method: "HEAD", clientId: "c1" }).responded!,
        "head"
      );
      await settleMicro(16);
      checkEq(bad, "head-null-body", [rHead.status, rHead.body], [200, null]);
      checkEq(
        bad,
        "head-canceled-stream",
        p.sent.some((m) => (m as { type?: string })?.type == "erga-pf-cancel"),
        true
      );

      replyMode = "s204";
      const r204 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/empty`, clientId: "c1" }).responded!, "204");
      checkEq(bad, "status-204-no-body", [r204.status, r204.body], [204, null]);
      replyMode = "s304";
      const r304 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/notmod`, clientId: "c1" }).responded!, "304");
      checkEq(bad, "status-304-no-body", [r304.status, r304.body], [304, null]);
    } finally {
      sw.restore();
    }
    return bad;
  }

  if (scenario == "chunkedStreamPullCancelAndIdle") {
    const clients: FakeClient[] = [{ id: "c1", url: `${PAGES}/ada/notes/`, posted: [] }];
    const sw = mountParentFetchSw({ clients });
    let lastId = 0;
    try {
      const p = makeFakePort("p-stream", (msg) => {
        const d = msg as { type?: string; id?: number };
        if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
          lastId = d.id;
          p.deliver({ type: "erga-pf-head", id: d.id, status: 200, statusText: "OK", headers: [["content-type", "text/plain"]] });
        }
      });
      await bind(sw, clients[0]!, [p]);

      const res1 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/s1.txt`, clientId: "c1" }).responded!, "s1");
      const id1 = lastId;
      const reader1 = res1.body!.getReader();
      const r1a = reader1.read();
      await settleMicro(16);
      checkEq(
        bad,
        "stream-sent-pull",
        p.sent.some((m) => (m as { type?: string; id?: number })?.type == "erga-pf-pull" && (m as { id?: number })?.id == id1),
        true
      );
      p.deliver({ type: "erga-pf-chunk", id: id1, data: "not-arraybuffer" });
      await sw.advance(59_999);
      p.deliver({ type: "erga-pf-chunk", id: id1, data: ENC.encode("hello ").buffer });
      checkEq(bad, "chunk-1", DEC.decode((await settled(r1a, "c1a")).value), "hello ");
      await sw.advance(59_999);
      p.deliver({ type: "erga-pf-chunk", id: id1, data: ENC.encode("world").buffer });
      p.deliver({ type: "erga-pf-end", id: id1 });
      p.deliver({ type: "erga-pf-end", id: id1 }); // duplicate end is safe no-op
      const c1b = await settled(reader1.read(), "c1b");
      const c1End = await settled(reader1.read(), "c1End");
      checkEq(bad, "chunk-2-and-end", [DEC.decode(c1b.value), c1End.done], ["world", true]);

      const res2 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/s2.txt`, clientId: "c1" }).responded!, "s2");
      const id2 = lastId;
      const r2 = res2.body!.getReader().read();
      await settleMicro(16);
      p.deliver({ type: "erga-pf-err", id: id2 });
      checkEq(
        bad,
        "stream-err-message",
        await settled(
          r2.then(
            () => "ok",
            (e: Error) => e.message
          ),
          "s2-err"
        ),
        "err"
      );

      const res3 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/s3.txt`, clientId: "c1" }).responded!, "s3");
      const id3 = lastId;
      await settled(res3.body!.cancel(), "s3-cancel");
      checkEq(
        bad,
        "stream-cancel-sent",
        p.sent.some((m) => (m as { type?: string; id?: number })?.type == "erga-pf-cancel" && (m as { id?: number })?.id == id3),
        true
      );

      const res4 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/s4.txt`, clientId: "c1" }).responded!, "s4");
      const id4 = lastId;
      const r4 = res4.body!.getReader().read();
      await sw.advance(60_000);
      checkEq(
        bad,
        "stream-idle-timeout",
        await settled(
          r4.then(
            () => "ok",
            (e: Error) => e.message
          ),
          "s4-to"
        ),
        "timeout"
      );
      checkEq(
        bad,
        "stream-idle-sent-cancel",
        p.sent.some((m) => (m as { type?: string; id?: number })?.type == "erga-pf-cancel" && (m as { id?: number })?.id == id4),
        true
      );

      const res5 = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/s5.txt`, clientId: "c1" }).responded!, "s5");
      const r5 = res5.body!.getReader().read();
      await settleMicro(16);
      p.deliver({ type: "erga-pf-bye" });
      checkEq(
        bad,
        "stream-dead-on-bye",
        await settled(
          r5.then(
            () => "ok",
            (e: Error) => e.message
          ),
          "s5-bye"
        ),
        "dead"
      );
      checkEq(
        bad,
        "bye-does-not-echo-bye",
        p.sent.some((m) => (m as { type?: string })?.type == "erga-pf-bye"),
        false
      );
    } finally {
      sw.restore();
    }
    return bad;
  }

  // ackDeadlineRetryStaleLoaderAndBye
  const clients: FakeClient[] = [{ id: "c1", url: `${PAGES}/ada/notes/`, posted: [] }];
  let netLoader = "loader:v1";
  const sw = mountParentFetchSw({
    clients,
    fetcher: async (req) => {
      const u = new URL(req.url);
      if (u.pathname == LOADER_PATH) return new Response(netLoader, { status: 200 });
      return new Response(`net:${u.pathname}`, { status: 200 });
    },
  });
  try {
    // 1. Stale LOADER_CACHE hit on cold SW restart (loaderFresh == false) refreshes in background once, then stops until clear!
    sw.store.set(LOADER_CACHE, new Map([[`${PAGES}${LOADER_PATH}`, new Response("loader:stale", { status: 200 })]]));
    const l1 = await settled(
      sw.dispatchFetch({ url: `${PAGES}/ada/notes/p.html`, mode: "navigate", destination: "iframe" }).responded!,
      "l1"
    );
    await settleMicro(24);
    checkEq(
      bad,
      "stale-loader-served-and-refreshed",
      [await settled(l1.text(), "l1t"), await sw.store.get(LOADER_CACHE)!.get(`${PAGES}${LOADER_PATH}`)!.clone().text()],
      ["loader:stale", "loader:v1"]
    );
    netLoader = "loader:v2";
    const netBeforeFresh = sw.netFetches.length;
    const l2 = await settled(
      sw.dispatchFetch({ url: `${PAGES}/ada/notes/p.html`, mode: "navigate", destination: "iframe" }).responded!,
      "l2"
    );
    await settleMicro(24);
    checkEq(bad, "fresh-loader-skips-bg-fetch", [await settled(l2.text(), "l2t"), sw.netFetches.length - netBeforeFresh], ["loader:v1", 0]);
    // erga-pf-clear resets loaderFresh = false -> re-seeded stale cache refreshes again!
    await sw.fire("message", { data: { type: "erga-pf-clear" } });
    sw.store.set(LOADER_CACHE, new Map([[`${PAGES}${LOADER_PATH}`, new Response("loader:stale2", { status: 200 })]]));
    const l3 = await settled(
      sw.dispatchFetch({ url: `${PAGES}/ada/notes/p.html`, mode: "navigate", destination: "iframe" }).responded!,
      "l3"
    );
    await settleMicro(24);
    checkEq(
      bad,
      "clear-reset-loaderFresh",
      [await settled(l3.text(), "l3t"), await sw.store.get(LOADER_CACHE)!.get(`${PAGES}${LOADER_PATH}`)!.clone().text()],
      ["loader:stale2", "loader:v2"]
    );

    // 2. Ack prevents 2500ms drop; 30_000ms deadline fails with 502 without retry.
    const pAck = makeFakePort("p-ack", (msg) => {
      const d = msg as { type?: string; id?: number };
      if (d?.type == "erga-pf-fetch" && typeof d.id == "number") pAck.deliver({ type: "erga-pf-ack", id: d.id });
    });
    await bind(sw, clients[0]!, [pAck]);
    const slowReq = sw.dispatchFetch({ url: `${PAGES}/ada/notes/slow.txt`, clientId: "c1" });
    await settleMicro(16);
    const slowId = (pAck.sent[0] as { id: number }).id;
    await sw.advance(5000);
    checkEq(bad, "ack-prevented-2500ms-drop", pAck.closed, false);
    pAck.deliver({ type: "erga-pf-res", id: slowId, status: 200, headers: [], body: ENC.encode("late-ok").buffer });
    const slowRes = await settled(slowReq.responded!, "slow-res");
    checkEq(bad, "late-reply-after-ack", [slowRes.status, await settled(slowRes.text(), "slow-text")], [200, "late-ok"]);

    const beforeCount = pAck.sent.length;
    const toReq = sw.dispatchFetch({ url: `${PAGES}/ada/notes/timeout.txt`, clientId: "c1" });
    let toDone = false;
    const toP = Promise.resolve(toReq.responded!).finally(() => {
      toDone = true;
    });
    await settleMicro(16);
    await sw.advance(29_999);
    checkEq(bad, "still-waiting-at-29999ms", toDone, false);
    await sw.advance(1);
    const toRes = await settled(toP, "deadline");
    checkEq(
      bad,
      "deadline-502-no-retry",
      [toRes.status, toRes.headers.get("cache-control"), await settled(toRes.text(), "to-text"), pAck.sent.length - beforeCount],
      [502, "no-store", "Fetch failed.", 1]
    );

    // 3. A page's file whose port gives no ack in 2500ms: the page's own tab is busy, not gone (the editor's tab of a
    // 21 MB document, as the page loads again after a save: Pete's plans-app.js, 2026-12-12). The port stays; the page
    // is asked for a port of its own. A late ack and answer still serve the file.
    const pBusy = makeFakePort("p-busy");
    await bind(sw, clients[0]!, [pBusy]);
    const postsBeforeBusy = clients[0]!.posted.length;
    const busy = sw.dispatchFetch({ url: `${PAGES}/ada/notes/plans-app.js`, clientId: "c1" });
    await settleMicro(16);
    const busyId = (pBusy.sent[0] as { id: number }).id;
    await sw.advance(2500);
    checkEq(bad, "busy-port-kept-page-asked", [pBusy.closed, clients[0]!.posted.length - postsBeforeBusy], [false, 1]);
    await sw.advance(1500);
    pBusy.deliver({ type: "erga-pf-ack", id: busyId });
    pBusy.deliver({ type: "erga-pf-res", id: busyId, status: 200, headers: [], body: ENC.encode("app").buffer });
    const busyRes = await settled(busy.responded!, "busy-res");
    checkEq(bad, "busy-port-late-answer-serves", [busyRes.status, await settled(busyRes.text(), "busy-text")], [200, "app"]);

    // A port that never answers: the port the page then gives takes its place, and the file is asked there, once.
    const pSilent1 = makeFakePort("p-silent1");
    await bind(sw, clients[0]!, [pSilent1]);
    const unacked = sw.dispatchFetch({ url: `${PAGES}/ada/notes/hang.txt`, clientId: "c1" });
    await settleMicro(16);
    await sw.advance(2500);
    checkEq(bad, "unacked-port-kept-at-2500ms", pSilent1.closed, false);
    const pThrow = makeFakePort("p-throw");
    pThrow.throwOnSend = true;
    await bind(sw, clients[0]!, [pThrow]);
    const unackedRes = await settled(unacked.responded!, "throw-502");
    checkEq(
      bad,
      "new-port-replaces-silent-then-throw-502",
      [pSilent1.closed, pThrow.closed, unackedRes.status, await settled(unackedRes.text(), "u-txt")],
      [true, true, 502, "Fetch failed."]
    );

    // A tab that is busy again as it hands over a port: the page's next port takes that one's place. The file goes
    // again on each port that takes a dead one's place, and the last one answers it (not 502 at the second).
    const fetchesOn = (p: FakePort) => p.sent.filter((m) => (m as { type?: string }).type == "erga-pf-fetch").length;
    const pFirst = makeFakePort("p-first");
    const pSecond = makeFakePort("p-second");
    const pThird = makeFakePort("p-third", (msg) => {
      const d = msg as { type?: string; id?: number };
      if (d?.type == "erga-pf-fetch" && typeof d.id == "number")
        pThird.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("third").buffer });
    });
    await bind(sw, clients[0]!, [pFirst]);
    const burst = sw.dispatchFetch({ url: `${PAGES}/ada/notes/report.md`, clientId: "c1" });
    await settleMicro(16);
    await bind(sw, clients[0]!, [pSecond]);
    await settleMicro(16);
    await bind(sw, clients[0]!, [pThird]);
    const burstRes = await settled(burst.responded!, "burst-res");
    checkEq(
      bad,
      "file-goes-again-on-each-replacing-port",
      [
        pFirst.closed,
        pSecond.closed,
        fetchesOn(pFirst),
        fetchesOn(pSecond),
        fetchesOn(pThird),
        burstRes.status,
        await settled(burstRes.text(), "b-txt"),
      ],
      [true, true, 1, 1, 1, 200, "third"]
    );

    // A navigation's port with no ack in 2500ms (maybe another tab's, gone) is dropped: the frame gets the loader.
    const pNavSilent = makeFakePort("p-nav-silent");
    await bind(sw, clients[0]!, [pNavSilent]);
    const navSilent = sw.dispatchFetch({ url: `${PAGES}/ada/notes/p.html`, mode: "navigate", destination: "iframe", clientId: "c1" });
    await settleMicro(16);
    await sw.advance(2500);
    checkEq(bad, "nav-unacked-port-dropped-at-2500ms", pNavSilent.closed, true);
    await sw.advance(2500);
    const navSilentRes = await settled(navSilent.responded!, "nav-silent-loader");
    checkEq(bad, "nav-unacked-gets-loader", await settled(navSilentRes.text(), "ns-txt"), "loader:v2");

    // 4. Nav exhausting BOTH dead-port attempts falls back to fetchLoader() (not 502) and does NOT attempt a 3rd try.
    const pNav1 = makeFakePort("p-nav1");
    pNav1.throwOnSend = true;
    const pNav2 = makeFakePort("p-nav2");
    pNav2.throwOnSend = true;
    await bind(sw, clients[0]!, [pNav1]);
    const navDead = sw.dispatchFetch({ url: `${PAGES}/ada/notes/page.html`, mode: "navigate", destination: "iframe", clientId: "c1" });
    await settleMicro(16);
    const postsAfterAttempt0 = clients[0]!.posted.length;
    await bind(sw, clients[0]!, [pNav2]);
    const navDeadRes = await settled(navDead.responded!, "nav-dead-loader");
    checkEq(
      bad,
      "dead-nav-both-attempts-loader",
      [
        pNav1.closed,
        pNav2.closed,
        clients[0]!.posted.length - postsAfterAttempt0,
        navDeadRes.status,
        await settled(navDeadRes.text(), "nd-txt"),
      ],
      [true, true, 0, 200, "loader:v2"]
    );

    // A navigation goes again one time only: not on a port that another page of the document brought meanwhile.
    const c2: FakeClient = { id: "c2", url: `${PAGES}/ada/notes/other.html`, posted: [] };
    clients.push(c2);
    const pNavA = makeFakePort("p-nav-a");
    pNavA.throwOnSend = true;
    const pNavB = makeFakePort("p-nav-b");
    const pOther = makeFakePort("p-other", (msg) => {
      const d = msg as { type?: string; id?: number };
      if (d?.type == "erga-pf-fetch" && typeof d.id == "number")
        pOther.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("other").buffer });
    });
    await bind(sw, clients[0]!, [pNavA]);
    const navOnce = sw.dispatchFetch({ url: `${PAGES}/ada/notes/once.html`, mode: "navigate", destination: "iframe", clientId: "c1" });
    await settleMicro(16);
    await bind(sw, clients[0]!, [pNavB]);
    await settleMicro(16);
    await bind(sw, c2, [pOther]);
    pNavB.deliver({ type: "erga-pf-bye" });
    const navOnceRes = await settled(navOnce.responded!, "nav-once");
    checkEq(
      bad,
      "nav-goes-again-one-time-only",
      [fetchesOn(pNavB), fetchesOn(pOther), await settled(navOnceRes.text(), "no-txt")],
      [1, 0, "loader:v2"]
    );

    // 5. Malformed / unknown-id port messages safely ignored.
    const pSafe = makeFakePort("p-safe", (msg) => {
      const d = msg as { type?: string; id?: number };
      if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
        pSafe.deliver(null);
        pSafe.deliver({ type: "other" });
        pSafe.deliver({ type: "erga-pf-ack", id: "bad" });
        pSafe.deliver({ type: "erga-pf-ack", id: 999999 });
        pSafe.deliver({ type: "erga-pf-res", id: 999999, status: 200 });
        pSafe.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode("safe").buffer });
      }
    });
    await bind(sw, clients[0]!, [pSafe]);
    const safeRes = await settled(sw.dispatchFetch({ url: `${PAGES}/ada/notes/safe.txt`, clientId: "c1" }).responded!, "safe");
    checkEq(bad, "malformed-port-msgs-ignored", [safeRes.status, await settled(safeRes.text(), "s-txt")], [200, "safe"]);
  } finally {
    sw.restore();
  }
  return bad;
}

defineOracle<{ scenario: RelayScenario }, { scenario: RelayScenario }, null>({
  id: "client.parent-fetch-sw.port-relay-and-streaming",
  owns: ["client/inline/parent-fetch-sw.ts"],
  law: {
    id: "client.parent-fetch-sw.port-relay-and-streaming.law",
    statement:
      "parentFetchWorker isolates port drops across clients and fresh entries, enforces orphan bound-port cross-doc 403 and non-nav find() port binding, enforces 400 ms need-port throttling, exact need-port payloads, askedAt reset on bind, and concurrent waiter cleanup, guards message types, relays full erga-pf-fetch fields and single-shot/redirect/no-body/502 replies, streams chunked bodies with 60 s idle reset/timeout, refreshes stale LOADER_CACHE once until erga-pf-clear, drops a navigation's port with no ack in 2500 ms and retries once, keeps a page's busy port and asks the page for its own, retries once on send error and again on each port that takes a dead one's place, and fails without retry on 30 s deadline timeout.",
    authority: "client/inline/parent-fetch-sw.ts",
  },
  histories: {
    fixed: [
      { name: "port-bind-replace-and-nav-consume", history: { scenario: "portBindReplaceAndNavConsume" } },
      { name: "multi-client-drop-and-bound-orphan-isolation", history: { scenario: "multiClientDropAndBoundOrphanIsolation" } },
      { name: "need-port-throttle-waiter-and-askedAt-reset", history: { scenario: "needPortThrottleWaiterAndAskedAtReset" } },
      { name: "single-shot-replies-and-message-guards", history: { scenario: "singleShotRepliesAndMessageGuards" } },
      { name: "chunked-stream-pull-cancel-and-idle", history: { scenario: "chunkedStreamPullCancelAndIdle" } },
      { name: "ack-deadline-retry-stale-loader-and-bye", history: { scenario: "ackDeadlineRetryStaleLoaderAndBye" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        observe("failures", await runRelayScenario(h.scenario));
      },
    },
  ],
  check: (_plan, trace) => {
    const failures = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    if (failures.length) {
      return violation("client.parent-fetch-sw.port-relay-and-streaming.law", "failures", failures.join("; "), {
        actual: failures,
        expected: [],
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-streaming-or-timeout-regression",
      law: "client.parent-fetch-sw.port-relay-and-streaming.law",
      difference: /stream-idle-timeout/,
      history: "chunked-stream-pull-cancel-and-idle",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["stream-idle-timeout: got ok, expected timeout"] } : o)),
    },
  ],
  determinism: true,
});
