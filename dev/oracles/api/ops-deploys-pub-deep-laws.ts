// Deep behavioral & fault-injection oracle for server/operations/publishing.ts.
import * as Effect from "effect/Effect";
import { OperationError, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { PUBLISHING_OPERATIONS, publishingOf } from "../../../server/operations/publishing.ts";
import { ERGA } from "../../../server/sites/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const findOp = (list: readonly Operation[], name: string): Operation => {
  const op = list.find((o) => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op;
};

async function expectErr(fn: () => Promise<unknown>, status: number, needle?: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof OperationError && e.status === status && (!needle || e.message.includes(needle));
  }
}

// ================================================================ 3. Publishing Operations (server/operations/publishing.ts)

type PubDeepCase = "publishing-of-and-set" | "publish-polling-and-custom-domain";

defineOracle<PubDeepCase>({
  id: "api.ops.publishing-deep",
  owns: ["server/operations/publishing.ts"],
  law: {
    id: "API-PUB-DEEP-01",
    statement:
      "publishingOf, set_publishing, and publish_document enforce domain resolution, bars-on-ERGA-only, claimed-409/replace, unlink on switch, polling until live, and ERGA vs custom-domain live file URLs.",
    authority: "server/operations/publishing.ts",
  },
  histories: {
    enumerated: [
      { name: "publishing-of-and-set", history: "publishing-of-and-set" },
      { name: "publish-polling-and-custom-domain", history: "publish-polling-and-custom-domain" },
    ],
  },
  states: ["publishing-of-and-set", "publish-polling-and-custom-domain"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const doc = { id: "doc1", owner: "ada", slug: "notes", title: "Notes" };
        const other = { id: "doc2", owner: "bob", slug: "other", title: "Other" };
        const siteStates: Record<
          string,
          {
            state: string;
            doc: string | null;
            bars: boolean;
            live: { doc: string; at: number; version: number } | null;
            error: string | null;
            by: string | null;
          }
        > = {
          [ERGA]: { state: "published", doc: "doc1", bars: true, live: { doc: "doc1", at: 1000, version: 3 }, error: null, by: "ada" },
          "docs.example": {
            state: "published",
            doc: "doc2",
            bars: false,
            live: { doc: "doc2", at: 2000, version: 1 },
            error: "e1",
            by: "bob",
          },
        };
        const unlinked: string[] = [];
        let pollTicks = 0;
        let publishedEvents = 0;

        const makePubCaller = (opts: { admin?: boolean; unlocked?: boolean; customLive?: boolean } = {}): Caller => {
          const dir = {
            get: async (id: string) => (id === "doc1" ? doc : id === "doc2" ? other : null),
            openAs: async (_w: unknown, _o: string, s: string) => (s === "notes" || s === "doc1" ? { doc, role: "owner" } : null),
            may: async () => true,
            publish: async () => {
              publishedEvents++;
            },
            users: {
              isAdmin: async () => opts.admin ?? true,
              actsAsAdmin: async () => opts.unlocked ?? true,
            },
          };
          const platform = {
            deploy: { domains: ["docs.example"] },
            edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
            directory: dir,
            site: (domain: string) => ({
              status: async () => {
                if (pollTicks > 0) {
                  pollTicks--;
                  return { ...siteStates[domain]!, state: pollTicks === 0 ? "published" : "publishing" };
                }
                return siteStates[domain]!;
              },
              link: async (req: { doc: string; bars: boolean; replace: boolean; by: string }) => {
                const cur = siteStates[domain]!;
                if (cur.doc && cur.doc !== req.doc && !req.replace) return { refused: { claimed: cur.doc } };
                cur.doc = req.doc;
                cur.bars = req.bars;
                cur.by = req.by;
                return { status: cur };
              },
              unlink: async () => {
                unlinked.push(domain);
                siteStates[domain] = { state: "free", doc: null, bars: false, live: null, error: null, by: null };
              },
              publish: async () => {
                pollTicks = 2;
                return { status: { ...siteStates[domain]!, state: "publishing" } };
              },
              served: async () => ({
                same: false,
                served: {
                  page: {
                    gen: "g9",
                    docId: "doc1",
                    address: "/ada/notes",
                    before: "",
                    after: "",
                    files: ["index.html", "a b.css"],
                    site: { redirects: [] },
                    at: 1000,
                    version: 4,
                  },
                  bars: domain === ERGA,
                },
              }),
            }),
          } as unknown as Platform;
          return {
            dir: dir as unknown as Caller["dir"],
            who: { login: "ada", admin: true },
            origin: "https://erga.example",
            platform,
          };
        };

        if (kind === "publishing-of-and-set") {
          const lockedInfo = await Effect.runPromise(publishingOf(makePubCaller({ admin: true, unlocked: false }), doc as never));
          const unlockedInfo = await Effect.runPromise(publishingOf(makePubCaller({ admin: true, unlocked: true }), other as never));
          const nonAdminInfo = await Effect.runPromise(publishingOf(makePubCaller({ admin: false, unlocked: false }), doc as never));
          const setOp = findOp(PUBLISHING_OPERATIONS, "set_publishing");
          const askUnpub = setOp.asks?.({ document: "/ada/notes", domain: "" }) ?? "";
          const askLink = setOp.asks?.({ document: "/ada/notes", domain: "docs.example", replace: true }) ?? "";
          const askLinkPlain = setOp.asks?.({ document: "/ada/notes", domain: "docs.example" }) ?? "";
          const askBarsOn = setOp.asks?.({ document: "/ada/notes", bars: true }) ?? "";
          const askBarsOff = setOp.asks?.({ document: "/ada/notes", bars: false }) ?? "";
          const askGeneric = setOp.asks?.({}) ?? "";
          const badDom = await expectErr(
            () => Effect.runPromise(setOp.run({ document: "/ada/notes", domain: "nope.example" }, makePubCaller())),
            400
          );
          const barsCustomErr = await expectErr(
            () =>
              Effect.runPromise(setOp.run({ document: "/ada/notes", domain: "docs.example", bars: true, replace: true }, makePubCaller())),
            400
          );
          const claimed409 = await expectErr(
            () => Effect.runPromise(setOp.run({ document: "/ada/notes", domain: "docs.example" }, makePubCaller())),
            409,
            "replace: true"
          );
          // Toggle bars on existing ERGA domain without specifying domain
          const barsOffRes = (await Effect.runPromise(setOp.run({ document: "/ada/notes", bars: false }, makePubCaller()))) as {
            publishing: { bars: boolean; domain: string | null };
          };
          // Switch doc1 from ERGA -> docs.example with replace:true -> unlinks ERGA!
          await Effect.runPromise(setOp.run({ document: "/ada/notes", domain: "docs.example", replace: true }, makePubCaller()));
          // Unpublish doc1 with domain:""
          const unpubRes = (await Effect.runPromise(setOp.run({ document: "/ada/notes", domain: "" }, makePubCaller()))) as {
            publishing: { domain: string | null; state: string };
          };
          const ok =
            lockedInfo.locked === true &&
            lockedInfo.canPublish === false &&
            lockedInfo.domain === "erga.example" &&
            lockedInfo.state === "published" &&
            lockedInfo.bars === true &&
            lockedInfo.version === 3 &&
            lockedInfo.serving === true &&
            lockedInfo.by === "ada" &&
            lockedInfo.error === null &&
            unlockedInfo.locked === false &&
            unlockedInfo.canPublish === true &&
            unlockedInfo.domain === "docs.example" &&
            unlockedInfo.error === "e1" &&
            unlockedInfo.by === "bob" &&
            nonAdminInfo.locked === false &&
            nonAdminInfo.canPublish === false &&
            lockedInfo.domains.some((d) => d.erga && d.document?.id === "doc1") &&
            askUnpub.includes("Unpublish") &&
            askLink.includes("in place of") &&
            !askLinkPlain.includes("in place of") &&
            askBarsOn.includes("Turn on") &&
            askBarsOff.includes("Turn off") &&
            askGeneric.includes("document open on the page") &&
            badDom &&
            barsCustomErr &&
            claimed409 &&
            barsOffRes.publishing.bars === false &&
            barsOffRes.publishing.domain === "erga.example" &&
            unlinked.includes(ERGA) &&
            unlinked.includes("docs.example") &&
            unpubRes.publishing.domain === null &&
            unpubRes.publishing.state === "free" &&
            publishedEvents >= 3;
          observe("result", { ok });
          return;
        }

        // publish-polling-and-custom-domain
        const pubOp = findOp(PUBLISHING_OPERATIONS, "publish_document");
        const askPub = pubOp.asks?.({ document: "/ada/notes" }) ?? "";
        const ergaLive = (await Effect.runPromise(pubOp.run({ document: "/ada/notes" }, makePubCaller()))) as {
          live: { url: string; files: Record<string, string> };
        };
        // Move doc1 to docs.example and publish there -> hostname swaps & no LIVE_FILES prefix
        siteStates[ERGA]!.doc = null;
        siteStates["docs.example"]!.doc = "doc1";
        const customLive = (await Effect.runPromise(pubOp.run({ document: "/ada/notes" }, makePubCaller()))) as {
          live: { url: string; files: Record<string, string> };
        };
        // Unlink both -> publish fails 409
        siteStates["docs.example"]!.doc = null;
        const noDom409 = await expectErr(() => Effect.runPromise(pubOp.run({ document: "/ada/notes" }, makePubCaller())), 409, "no domain");
        const ok =
          askPub.includes("Publish") &&
          ergaLive.live.url === "https://erga.example/" &&
          ergaLive.live.files["a b.css"]!.includes("/_home-files/g9/a%20b.css") &&
          customLive.live.url === "https://docs.example/" &&
          customLive.live.files["a b.css"] === "https://docs.example/a%20b.css" &&
          noDom409;
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-PUB-DEEP-01", "result", res, exp, "PUBLISHING_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});
