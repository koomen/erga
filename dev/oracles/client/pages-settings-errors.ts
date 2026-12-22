// Erga Oracle: Document settings say each failed read where it shows, and stop saying it once a read works
// (client/pages/settings.ts, client/pages/settings-versions.ts). It holds the fixes of two bugs:
//   - An old "Couldn't load the versions: …" line stayed above a good list after a later read worked (render wrote the
//     line only while there was no list, and nothing cleared it).
//   - A failed read of the document (ls) hid Viewer settings and Publishing with no word (loadDoc swallowed the error).
//     Now what was shown stays, a line says the read failed, and Try again reads it again.
// Imported by dev/oracles/client/pages-laws.ts.
//
// Survivors (on the lines of the fix, 8 of 11 caught; the rest of settings.ts is client.pages.settings-versions-window's):
//   - loadDoc's guard against an older read that answers last (1): these reads never overlap.
//   - `?? null` after ls's publishing and access (2): this ls always names both.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, mountEnv } from "./admin-dom-harness.ts";
import { getSettingsMount, jsonRes, makePub, makeVersion, withPagesLock } from "./pages-settings.ts";

const BUSY = "The server is busy.";
const ReadsSchema = Schema.Struct({
  // The reads as the panel mounts: the versions', and the document's.
  first: Schema.Struct({ versions: Schema.Boolean, doc: Schema.Boolean }),
  // Then, the panel open: a versions or a document event and how its read ends; or Try again on the document's line.
  ops: Schema.Array(
    Schema.Union([
      Schema.Struct({ read: Schema.Literals(["versions", "doc"]), ok: Schema.Boolean }),
      Schema.Struct({ read: Schema.Literal("retry") }),
    ])
  ).check(Schema.isMaxLength(6)),
});
type Reads = typeof ReadsSchema.Type;

/** After each step: [the versions' error line, Viewer settings shown, Publishing shown, the document's error line, Try again shown]. */
function model(h: Reads) {
  let versionsData = h.first.versions,
    versionsFailed = !h.first.versions,
    docData = h.first.doc,
    docFailed = !h.first.doc;
  const now = () => [
    !versionsFailed ? "" : `Couldn't ${versionsData ? "refresh" : "load"} the versions: ${BUSY}`,
    docData,
    docData,
    docFailed ? `Couldn't load the document's settings: ${BUSY}` : "",
    docFailed,
  ];
  const out = [now()];
  for (const o of h.ops) {
    if (o.read == "versions") {
      versionsData ||= o.ok;
      versionsFailed = !o.ok;
    } else if (o.read == "doc" || docFailed) {
      const ok = o.read == "retry" || o.ok;
      docData ||= ok;
      docFailed = !ok;
    }
    out.push(now());
  }
  return out;
}

const ACCESS = {
  llmApi: {
    on: false,
    enabled: true,
    guests: true,
    model: "claude-sonnet-5-5",
    models: ["claude-sonnet-5-5"],
    who: "signed_in",
    note: null,
  },
};

let runs = 0;
defineOracle<Reads>({
  id: "client.pages.settings-read-errors",
  owns: ["client/pages/settings.ts", "client/pages/settings-versions.ts"],
  law: {
    id: "client-pages-settings-read-errors-show-and-clear",
    statement:
      "Document settings show a line for a read that failed (the versions', the document's), keep what they showed before it, and drop the line once a read of the same works; the document's line has Try again.",
    authority: "client/pages/settings.ts, client/pages/settings-versions.ts",
  },
  arbitrary: Arbitrary.schema(ReadsSchema),
  states: ["versions-fail-then-ok", "doc-fail-then-retry"],
  histories: {
    fixedSeeds: [11, 12],
    runs: 10,
    fixed: [
      {
        name: "old-versions-error-goes-after-a-good-read",
        enters: ["versions-fail-then-ok"],
        history: { first: { versions: false, doc: true }, ops: [{ read: "versions", ok: true }] },
      },
      {
        name: "failed-document-read-says-so-and-tries-again",
        enters: ["doc-fail-then-retry"],
        history: {
          first: { versions: true, doc: true },
          ops: [{ read: "doc", ok: false }, { read: "retry" }, { read: "doc", ok: false }, { read: "doc", ok: true }],
        },
      },
    ],
  },
  model: (h) => model(h),
  reached: (h) => {
    const s = new Set<string>();
    const ops = h.ops.map((o) => ("ok" in o ? `${o.read}:${o.ok}` : o.read));
    if ((!h.first.versions || ops.includes("versions:false")) && ops.includes("versions:true")) s.add("versions-fail-then-ok");
    if ((!h.first.doc || ops.includes("doc:false")) && ops.includes("retry")) s.add("doc-fail-then-retry");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const out = await withPagesLock(async () => {
          const ok = { versions: h.first.versions, ls: h.first.doc };
          const env = mountEnv({
            fetch: async (url) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              if ((name == "versions" && !ok.versions) || (name == "ls" && !ok.ls)) return jsonRes({ ok: false, error: BUSY }, 503);
              if (name == "versions")
                return jsonRes({
                  ok: true,
                  result: { current: makeVersion(3), versions: [3, 2, 1].map((n) => makeVersion(n)), total: 3, canEdit: true },
                });
              if (name == "ls")
                return jsonRes({
                  ok: true,
                  result: {
                    entries: [{ path: "index.html", type: "page", head: { title: "Doc" } }],
                    canEdit: true,
                    index: "index.html",
                    title: "Doc",
                    publishing: makePub(),
                    access: ACCESS,
                  },
                });
              return jsonRes({ ok: true, result: {} });
            },
          });
          try {
            const mount = await getSettingsMount();
            const anchor = env.doc.createElement("button");
            env.body.append(anchor);
            const inst = mount({
              docId: `read-errors-${runs++}`,
              me: () => "ada",
              query: "",
              anchor: anchor as unknown as HTMLElement,
              onToggle: () => {},
            });
            const pop = env.doc.getElementById("doc-settings")!;
            const q = (id: string) => pop.querySelector(`#${id}`);
            const seen = () => [
              q("ds-hist-error")?.textContent ?? "",
              !q("ds-agent")?.hidden,
              !q("ds-pub")?.hidden,
              q("ds-doc-error")?.hidden === false ? (q("ds-doc-error-text")?.textContent ?? "") : "",
              q("ds-doc-error")?.hidden === false && !!q("ds-doc-retry"),
            ];
            await flush();
            inst.toggle(true);
            await flush();
            const steps = [seen()];
            for (const o of h.ops) {
              if (o.read == "retry") {
                ok.ls = true;
                const retry = q("ds-doc-retry");
                if (retry && q("ds-doc-error")?.hidden === false) retry.click();
              } else {
                ok[o.read == "doc" ? "ls" : "versions"] = o.ok;
                inst.event(o.read == "doc" ? "tree" : "versions");
                await env.clock.advance(150);
              }
              await flush();
              steps.push(seen());
            }
            return steps;
          } finally {
            env.restore();
          }
        });
        observe("out", out);
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs(
      "client-pages-settings-read-errors-show-and-clear",
      "out",
      trace.find((o) => o.checkpoint == "out")?.value,
      exp,
      "a read's error line is wrong"
    ) ?? pass,
  determinism: true,
});
