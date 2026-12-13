// Effect 4 Oracle for Server-Side PDF Export (`server/documents/export-pdf.ts`, `contracts/page/pdf.ts`) and the
// `export_document` operation (`server/operations/documents.ts`).
// Failure modes guarded: leaking a private document as PDF to an unauthorized caller or cross-doc token, crashing
// HTTP headers on Unicode/control-char hook filenames, serving ignored dotfiles, invoking headless Chrome on HEAD or
// refused requests, or letting `export_document` bypass read access.
//
// Survivors: none observed in hand-planted faults across server/documents/export-pdf.ts, contracts/page/pdf.ts,
// server/operations/documents.ts, page-runtime/reader/page-pdf.ts, client/inline/offline-sw.ts, worker/render-pdf.ts,
// and templates/shared/typeset.js (verified on final merge tree).

import { Arbitrary, Schema } from "effect";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { MANIFEST, mint, person, ROOT, server, signedOut } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

const PdfCaseSchema = Schema.Struct({
  caller: Schema.Literals([
    "owner",
    "viewer",
    "head",
    "missing_doc",
    "missing_page",
    "non_html_page",
    "ignored_page",
    "stranger",
    "signed_out",
    "signed_out_home",
    "signed_out_link",
    "doc_token_same",
    "doc_token_other",
    "post",
    "no_browser",
    "render_error",
  ]),
  page: Schema.Literals(["main", "sub", "unicode_hook"]),
  opFormat: Schema.Literals(["zip", "pdf"]),
});
type PdfCase = typeof PdfCaseSchema.Type;

const FAKE_PDF = new TextEncoder().encode("%PDF-1.4\n%oracle\n%%EOF\n");
// Independent test vector with Unicode punctuation, CR/LF header injection attempt, slashes, and quotes.
const UNICODE_RAW = 'Pete’s Paper — Draft\r\nX:1/2 "v2".pdf';
const EXPECTED_UNICODE_DISP =
  "attachment; filename=\"Pete-s Paper - Draft X 1 2 v2.pdf\"; filename*=UTF-8''Pete%E2%80%99s%20Paper%20%E2%80%94%20Draft%20X%201%202%20v2.pdf";

const PDF_LAW = "export-pdf-access-headers-and-op";
const PDF_STATES = [
  "owner-200",
  "viewer-200",
  "head-200",
  "missing-doc-404",
  "missing-page-404",
  "non-html-404",
  "ignored-page-404",
  "stranger-403",
  "signed-out-401",
  "signed-out-home-200",
  "signed-out-link-200",
  "doc-token-same-200",
  "doc-token-other-403",
  "method-405",
  "no-browser-503",
  "render-error-502",
  "subpage-pdf",
  "unicode-filename-sanitized",
  "op-zip",
  "op-pdf",
];

function expectedRouteStatus(caller: PdfCase["caller"]): number {
  if (caller == "post") return 405;
  if (caller == "missing_doc" || caller == "missing_page" || caller == "non_html_page" || caller == "ignored_page") return 404;
  if (caller == "signed_out") return 401;
  if (caller == "stranger" || caller == "doc_token_other") return 403;
  if (caller == "no_browser") return 503;
  if (caller == "render_error") return 502;
  return 200;
}

/** Independent model of page path, filename, and Content-Disposition (never calls production helpers). */
function expectedPage(c: PdfCase): { file: string; suffix: string } {
  if (c.page == "sub") return { file: "blog/post.html", suffix: "-post" };
  if (c.page == "unicode_hook") return { file: "paper.html", suffix: "-paper" };
  return { file: "index.html", suffix: "" };
}

function modelPdf(c: PdfCase) {
  const status = expectedRouteStatus(c.caller);
  const rendered = status == 200 && c.caller != "head";
  const badPage = c.caller == "missing_page" || c.caller == "non_html_page" || c.caller == "ignored_page";
  const opStatus =
    c.caller == "stranger" || c.caller == "doc_token_other"
      ? 403
      : c.caller == "missing_doc"
        ? 404
        : c.opFormat == "pdf" && badPage
          ? 404
          : 200;
  return {
    status,
    headersOk: true,
    renderedCalls: rendered || c.caller == "render_error" ? 1 : 0,
    jobIndexOk: rendered || c.caller == "render_error",
    bodyMatches: rendered,
    opStatus,
    opShapeOk: opStatus == 200,
    unicodeClean: true,
  };
}

const realPdfTarget: OracleTarget<PdfCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    let calls = 0;
    let lastJobIndex: string | null = null;
    const s = server({
      manifest: MANIFEST,
      ...(c.caller == "no_browser"
        ? {}
        : {
            renderPdf: async (job) => {
              calls++;
              lastJobIndex = job.index;
              if (c.caller == "render_error") throw new Error("chrome crashed");
              return {
                bytes: FAKE_PDF,
                ...(job.path == "paper.html" ? { filename: UNICODE_RAW } : {}),
              };
            },
          }),
    });
    try {
      const admin = await person(s, "tester");
      const ada = await person(s, "ada");
      const bob = await person(s, "bob");
      const eve = await person(s, "eve");

      const files = {
        "index.html": "<!doctype html><html><body><h1>Home</h1></body></html>",
        "blog/post.html": "<!doctype html><html><body><h1>Post</h1></body></html>",
        "paper.html": "<!doctype html><html><body><h1>Thesis</h1></body></html>",
        "style.css": "body { color: black; }",
      };

      let id: string;
      let slug: string;
      if (c.caller == "signed_out_home") {
        const home = (await s.dir.add({ id: "homepdf9", owner: HOME_OWNER, title: "Home", slug: "home", created: 1000 })).doc;
        await s.platform.docs.create(home, { ...files, ".hidden.html": "<h1>Secret</h1>" }, "index.html", { expires: null });
        id = home.id;
        slug = "home";
      } else {
        const created = await ada.tool<{ id: string; address: string }>("create_document", { title: "Field Notes", files });
        id = created.result!.id;
        slug = "field-notes";
        const docRow = (await s.dir.get(id))!;
        await s.platform.docs.write(docRow, { ".hidden.html": "<h1>Secret</h1>" }, []);
        await ada.share(id, "bob", "viewer");
      }

      const pageParam =
        c.caller == "missing_page"
          ? "nope"
          : c.caller == "non_html_page"
            ? "style.css"
            : c.caller == "ignored_page"
              ? ".hidden.html"
              : c.page == "sub"
                ? "blog/post"
                : c.page == "unicode_hook"
                  ? "paper"
                  : null;
      const query = pageParam ? `?page=${encodeURIComponent(pageParam)}` : "";
      const targetId = c.caller == "missing_doc" ? "no000001" : id;

      let res: Response;
      let tokenHeader: Record<string, string> | null = null;
      let otherId: string | null = null;
      if (
        c.caller == "owner" ||
        c.caller == "missing_doc" ||
        c.caller == "missing_page" ||
        c.caller == "non_html_page" ||
        c.caller == "ignored_page" ||
        c.caller == "no_browser" ||
        c.caller == "render_error"
      ) {
        res = await ada.get(`/d/${targetId}/export.pdf${query}`);
      } else if (c.caller == "viewer") {
        res = await bob.get(`/d/${id}/export.pdf${query}`);
      } else if (c.caller == "head") {
        res = await bob.get(`/d/${id}/export.pdf${query}`, { method: "HEAD" });
      } else if (c.caller == "stranger") {
        res = await eve.get(`/d/${id}/export.pdf${query}`);
      } else if (c.caller == "signed_out" || c.caller == "signed_out_home") {
        res = await s.fetch(`/d/${id}/export.pdf${query}`, { headers: signedOut() });
      } else if (c.caller == "post") {
        res = await ada.get(`/d/${id}/export.pdf${query}`, { method: "POST", headers: { origin: ROOT } });
      } else if (c.caller == "signed_out_link") {
        await admin.tool("set_setting", { key: "public_sharing", value: true });
        await admin.tool("set_setting", { key: "signed_out_links", value: true });
        const sh = await ada.tool<{ link: string }>("share_document", { document: id, login: "/s", role: "viewer" });
        const open = await s.fetch("/s/", {
          method: "POST",
          headers: { ...signedOut(), origin: ROOT },
          body: sh.result!.link.split("#")[1],
        });
        const ck = open.headers
          .getSetCookie()
          .map((x) => x.split(";")[0])
          .join("; ");
        res = await s.fetch(`/d/${id}/export.pdf${query}`, { headers: { Cookie: `erga_signed_out=1; ${ck}` } });
      } else {
        otherId = (await ada.tool<{ id: string }>("create_document", { title: "Other" })).result!.id;
        const { token } = await mint(s, ada.cookie, { label: "pdf-doc", scope: "document", doc: id });
        tokenHeader = { ...signedOut(), authorization: `Bearer ${token}` };
        const reqId = c.caller == "doc_token_same" ? id : otherId;
        res = await s.fetch(`/d/${reqId}/export.pdf${query}`, { headers: tokenHeader });
      }

      const pg = expectedPage(c);
      const defaultDisp = `attachment; filename="${slug}${pg.suffix}.pdf"`;
      const expectedDisp = c.caller != "head" && c.page == "unicode_hook" ? EXPECTED_UNICODE_DISP : defaultDisp;
      const bodyBytes = new Uint8Array(await res.arrayBuffer());
      const disp = res.headers.get("content-disposition") ?? "";
      const headersOk =
        c.caller == "post"
          ? res.headers.get("allow") == "GET, HEAD" && res.headers.get("cache-control") == "private, no-store"
          : res.status == 200
            ? res.headers.get("content-type") == "application/pdf" &&
              disp == expectedDisp &&
              res.headers.get("cache-control") == "private, no-store" &&
              (c.caller != "head" || bodyBytes.byteLength == 0)
            : res.headers.get("cache-control") == "private, no-store";

      const unicodeClean =
        res.status != 200 || c.caller == "head" || c.page != "unicode_hook" || (!/[\r\n]/.test(disp) && disp == EXPECTED_UNICODE_DISP);
      const bodyMatches = res.status == 200 && c.caller != "head" && JSON.stringify([...bodyBytes]) == JSON.stringify([...FAKE_PDF]);

      // Exercise `export_document` operation with matching permissions and format.
      const opArgs = {
        document: c.caller == "doc_token_other" ? otherId! : targetId,
        format: c.opFormat,
        ...(c.opFormat == "pdf" && pageParam ? { page: pageParam } : {}),
      };
      let opStatus: number;
      let opResult: { format?: string; url?: string; filename?: string; page?: string } | undefined;
      if (tokenHeader) {
        const r = await s.fetch("/api/tools/export_document", {
          method: "POST",
          headers: { ...tokenHeader, "content-type": "application/json" },
          body: JSON.stringify(opArgs),
        });
        opStatus = r.status;
        opResult = ((await r.json().catch(() => ({}))) as { result?: typeof opResult }).result;
      } else {
        const actor = c.caller == "stranger" ? eve : c.caller == "viewer" || c.caller == "head" ? bob : ada;
        const r = await actor.tool<typeof opResult>("export_document", opArgs);
        opStatus = r.status;
        opResult = r.result;
      }

      const expectedOpUrl =
        c.opFormat == "zip"
          ? `${ROOT}/d/${id}/export.zip`
          : `${ROOT}/d/${id}/export.pdf${pg.file == "index.html" ? "" : `?page=${encodeURIComponent(pg.file)}`}`;
      const expectedOpName = c.opFormat == "zip" ? `${slug}.zip` : `${slug}${pg.suffix}.pdf`;
      const opShapeOk =
        opStatus == 200 &&
        opResult?.format == c.opFormat &&
        opResult?.url == expectedOpUrl &&
        opResult?.filename == expectedOpName &&
        (c.opFormat == "zip" || opResult?.page == pg.file);

      observe("pdf", {
        status: res.status,
        headersOk,
        renderedCalls: calls,
        jobIndexOk: lastJobIndex == "index.html",
        bodyMatches,
        opStatus,
        opShapeOk,
        unicodeClean,
      });
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle<PdfCase, PdfCase, ReturnType<typeof modelPdf>>({
  id: "api.export-pdf-access",
  owns: ["server/documents/export-pdf.ts", "contracts/page/pdf.ts"],
  law: {
    id: PDF_LAW,
    statement:
      "GET|HEAD /d/<id>/export.pdf and the export_document op enforce document read permissions (owner, viewer, signed-out /_home, signed-out share link, document token on its own doc; refusing strangers 403, signed-out private 401, cross-doc tokens 403, missing docs/pages/non-HTML/ignored dotfiles 404, non-GET/HEAD 405), skip browser invocation on HEAD, return 503 without a browser and 502 on render failure, and sanitize custom hook filenames into ByteString-safe RFC 6266 Content-Disposition headers.",
    authority:
      "server/documents/export-pdf.ts (serveExportPdf, resolveExportPage, pdfFilename, pdfDisposition); contracts/page/pdf.ts (sanitizePdfFilename)",
  },
  arbitrary: Arbitrary.schema(PdfCaseSchema),
  histories: {
    fixedSeeds: [19],
    runs: 15,
    fixed: [
      { name: "owner-main-pdf", enters: ["owner-200", "op-pdf"], history: { caller: "owner", page: "main", opFormat: "pdf" } },
      {
        name: "owner-subpage-zip",
        enters: ["owner-200", "subpage-pdf", "op-zip"],
        history: { caller: "owner", page: "sub", opFormat: "zip" },
      },
      {
        name: "viewer-unicode-hook",
        enters: ["viewer-200", "unicode-filename-sanitized", "op-pdf"],
        history: { caller: "viewer", page: "unicode_hook", opFormat: "pdf" },
      },
      { name: "viewer-head", enters: ["head-200"], history: { caller: "head", page: "main", opFormat: "pdf" } },
      { name: "missing-doc", enters: ["missing-doc-404"], history: { caller: "missing_doc", page: "main", opFormat: "pdf" } },
      { name: "missing-page", enters: ["missing-page-404"], history: { caller: "missing_page", page: "main", opFormat: "pdf" } },
      { name: "non-html-page", enters: ["non-html-404"], history: { caller: "non_html_page", page: "main", opFormat: "pdf" } },
      { name: "ignored-page", enters: ["ignored-page-404"], history: { caller: "ignored_page", page: "main", opFormat: "pdf" } },
      { name: "stranger-refused", enters: ["stranger-403"], history: { caller: "stranger", page: "main", opFormat: "pdf" } },
      { name: "signed-out-refused", enters: ["signed-out-401"], history: { caller: "signed_out", page: "main", opFormat: "pdf" } },
      { name: "signed-out-home", enters: ["signed-out-home-200"], history: { caller: "signed_out_home", page: "main", opFormat: "pdf" } },
      { name: "signed-out-link", enters: ["signed-out-link-200"], history: { caller: "signed_out_link", page: "main", opFormat: "pdf" } },
      { name: "doc-token-same", enters: ["doc-token-same-200"], history: { caller: "doc_token_same", page: "sub", opFormat: "pdf" } },
      { name: "doc-token-other", enters: ["doc-token-other-403"], history: { caller: "doc_token_other", page: "main", opFormat: "pdf" } },
      { name: "post-refused", enters: ["method-405"], history: { caller: "post", page: "main", opFormat: "zip" } },
      { name: "no-browser-503", enters: ["no-browser-503"], history: { caller: "no_browser", page: "main", opFormat: "pdf" } },
      { name: "render-error-502", enters: ["render-error-502"], history: { caller: "render_error", page: "main", opFormat: "pdf" } },
    ],
  },
  states: PDF_STATES,
  model: modelPdf,
  reached: (c) => {
    const s = new Set<string>();
    const map: Record<PdfCase["caller"], string> = {
      owner: "owner-200",
      viewer: "viewer-200",
      head: "head-200",
      missing_doc: "missing-doc-404",
      missing_page: "missing-page-404",
      non_html_page: "non-html-404",
      ignored_page: "ignored-page-404",
      stranger: "stranger-403",
      signed_out: "signed-out-401",
      signed_out_home: "signed-out-home-200",
      signed_out_link: "signed-out-link-200",
      doc_token_same: "doc-token-same-200",
      doc_token_other: "doc-token-other-403",
      post: "method-405",
      no_browser: "no-browser-503",
      render_error: "render-error-502",
    };
    s.add(map[c.caller]);
    if (expectedRouteStatus(c.caller) == 200) {
      if (c.page == "sub") s.add("subpage-pdf");
      if (c.page == "unicode_hook" && c.caller != "head") s.add("unicode-filename-sanitized");
    }
    s.add(c.opFormat == "zip" ? "op-zip" : "op-pdf");
    return s;
  },
  targets: [realPdfTarget],
  check: (_c, trace, expected) => differs(PDF_LAW, "pdf", trace.find((o) => o.checkpoint == "pdf")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-stranger-allowed",
      law: PDF_LAW,
      history: "stranger-refused",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "pdf" ? { ...o, value: { ...(o.value as ReturnType<typeof modelPdf>), status: 200 } } : o)),
    },
    {
      name: "catches-head-calling-render",
      law: PDF_LAW,
      history: "viewer-head",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "pdf" ? { ...o, value: { ...(o.value as ReturnType<typeof modelPdf>), renderedCalls: 1 } } : o)),
    },
    {
      name: "catches-unsanitized-unicode-header",
      law: PDF_LAW,
      history: "viewer-unicode-hook",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "pdf" ? { ...o, value: { ...(o.value as ReturnType<typeof modelPdf>), unicodeClean: false } } : o)),
    },
  ],
  determinism: false,
});
