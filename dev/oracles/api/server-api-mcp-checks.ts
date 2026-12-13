// Targeted behavioral & security checks for server/api.ts (REST /api/tools, /api/upload, /mcp, /llms.txt, unauthorized).
import * as Effect from "effect/Effect";
import { serverApi, unauthorized } from "../../../server/api.ts";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { OperationError } from "../../../server/operations/index.ts";
import type { Platform } from "../../../server/platform.ts";
import type { PendingProblem } from "../../../shared/problem-hold.ts";
import { mint, ROOT, server, signedOut, signIn } from "../../../tests/helpers/app.ts";
import type { FixedHistory } from "../index.ts";
import { ADA_ADMIN_AGENT_SESSION, ADA_AGENT_SESSION, ADA_SESSION, asSession, check } from "./app-boundary-checks.ts";
import { disposeServer } from "./fixtures.ts";

export type ServerApiCase = "api-rest-tools-problems-and-errors" | "api-upload-and-llms" | "api-mcp-protocol-and-tools";

async function runApi(req: Request, platform: Platform): Promise<Response> {
  const res = await runOn(serverApi, req, platform);
  if (!res) throw new Error("serverApi returned null/undefined");
  return toWeb(res);
}

export const SERVER_API_CASES: readonly FixedHistory<ServerApiCase>[] = [
  { name: "api-rest-tools-problems-and-errors", history: "api-rest-tools-problems-and-errors" },
  { name: "api-upload-and-llms", history: "api-upload-and-llms" },
  { name: "api-mcp-protocol-and-tools", history: "api-mcp-protocol-and-tools" },
];

export async function runServerApiCase(kind: ServerApiCase): Promise<boolean> {
  if (kind === "api-rest-tools-problems-and-errors") {
    const s = server();
    try {
      const [ada, bob] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const doc = (await s.dir.add({ id: "docapi11", owner: "ada", title: "ApiDoc", slug: "api-doc", created: 1000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>Hi</h1>" }, "index.html", { expires: null });
      const adaTok = (await mint(s, ada.cookie, { label: "t", scope: "documents" })).token;
      const adaAdminTok = (await mint(s, ada.cookie, { label: "adm", scope: "admin" })).token;
      const docTok = (await mint(s, ada.cookie, { label: "one", scope: "document", doc: doc.id })).token;
      const pageOrig = pagesOrigin(doc.owner, doc.id, new URL(ROOT), s.platform);

      // 1. unauthorized() header variations including default params (1-arg, 2-arg, 3-arg)
      const uDef1 = toWeb(unauthorized("https://erga.example"));
      const uDef2 = toWeb(unauthorized("https://erga.example", true));
      const u1 = toWeb(unauthorized("https://erga.example", false, true));
      const u2 = toWeb(unauthorized("https://erga.example", true, true));
      const u3 = toWeb(unauthorized("https://erga.example", false, false));
      const u4 = toWeb(unauthorized("https://erga.example", true, false));
      check(
        uDef1.status === 401 &&
          uDef1.headers.get("www-authenticate") ===
            'Bearer resource_metadata="https://erga.example/.well-known/oauth-protected-resource"' &&
          uDef2.headers.get("www-authenticate") ===
            'Bearer resource_metadata="https://erga.example/.well-known/oauth-protected-resource", error="invalid_token"',
        "unauth default args"
      );
      check(
        u1.status === 401 &&
          u1.headers.get("www-authenticate") === 'Bearer resource_metadata="https://erga.example/.well-known/oauth-protected-resource"',
        "unauth default"
      );
      check(
        u2.headers.get("www-authenticate") ===
          'Bearer resource_metadata="https://erga.example/.well-known/oauth-protected-resource", error="invalid_token"',
        "unauth sent+oauth"
      );
      check(u3.headers.get("www-authenticate") === 'Bearer realm="erga"', "unauth realm only");
      check(u4.headers.get("www-authenticate") === 'Bearer realm="erga", error="invalid_token"', "unauth sent+realm");

      // 2. serverApi boundary guards: pagesDomain 401 EVEN WHEN SIGNED IN, pagesDomain undefined ok, unknown /api/tools/* (401 signed-out vs 404 signed-in), unknown /api/bogus 404, HEAD -> GET
      const rPagesApi = await runApi(new Request(`${pageOrig}/api/tools`), asSession(s.platform, ADA_AGENT_SESSION));
      check(
        rPagesApi.status === 401 &&
          rPagesApi.headers.get("www-authenticate") === 'Bearer realm="erga"' &&
          ((await rPagesApi.json()) as { error?: string }).error === "Sign in first.",
        "pages origin refused 401 even for signed-in agent with exact error and WWW-Authenticate"
      );
      const rNoPagesDomFn = await runApi(
        new Request(`${ROOT}/api/tools`),
        asSession({ ...s.platform, pagesDomain: undefined } as unknown as Platform, ADA_AGENT_SESSION)
      );
      check(rNoPagesDomFn.status === 200, "missing pagesDomain fn still serves /api/tools");
      const rToolsGetOut = await runApi(new Request(`${ROOT}/api/tools`, { headers: signedOut() }), s.platform);
      const rToolsHeadIn = await s.fetch("/api/tools", { method: "HEAD", headers: { Authorization: `Bearer ${adaTok}` } });
      const rToolsSubGetOut = await runApi(new Request(`${ROOT}/api/tools/whoami`, { headers: signedOut() }), s.platform);
      const rToolsSubGetIn = await s.fetch("/api/tools/whoami", { headers: { Authorization: `Bearer ${adaTok}` } });
      const rToolsNestedPost = await s.fetch("/api/tools/a/b", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "{}",
      });
      const rApiBogus = await runApi(new Request(`${ROOT}/api/does-not-exist`, { headers: signedOut() }), s.platform);
      check(
        rToolsGetOut.status === 401 &&
          ((await rToolsGetOut.json()) as { error?: string }).error === "Sign in first." &&
          rToolsHeadIn.status === 200,
        "GET/HEAD /api/tools auth & HEAD->GET"
      );
      const rToolsBadPct = await s.fetch("/api/tools/%E0%A4%A", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "{}",
      });
      check(
        rToolsSubGetOut.status === 401 &&
          rToolsSubGetIn.status === 404 &&
          rToolsNestedPost.status === 404 &&
          ((await rToolsNestedPost.json()) as { error?: string }).error?.includes("lists the tools") &&
          rToolsBadPct.status === 400 &&
          ((await rToolsBadPct.json()) as { error?: string }).error === "That tool address isn't valid.",
        "unknown /api/tools/* 401 out / 404 in with exact nested & malformed-pct errors"
      );
      check(
        rApiBogus.status === 404 && !rApiBogus.headers.has("www-authenticate") && (await rApiBogus.text()).includes("/mcp"),
        "404 omits WWW-Authenticate and points to /mcp"
      );

      // 3. runOne: signed-out 401, session CSRF cross-origin 403 directly in serverApi vs same-origin 200 vs token cross-origin 200, bad JSON 400, non-object/array args 400, unknown field checks=true 400, unknown tool 404, kind valid vs invalid op (doc-scoped)
      const rRunOut = await runApi(new Request(`${ROOT}/api/tools/whoami`, { method: "POST", headers: signedOut() }), s.platform);
      const rCsrfDirect = await runApi(
        new Request(`${ROOT}/api/tools/whoami`, {
          method: "POST",
          headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
          body: "{}",
        }),
        asSession(s.platform, ADA_SESSION)
      );
      const rCsrf = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Cookie: ada.cookie, Origin: "https://evil.example" },
        body: "{}",
      });
      const rBrowserSame = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Cookie: ada.cookie, Origin: ROOT, "Content-Type": "application/json" },
        body: "{}",
      });
      const rTokCross = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, Origin: "https://other.example", "Content-Type": "application/json" },
        body: "{}",
      });
      const rBadJson = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "{bad",
      });
      const rArrArgs = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "[1,2]",
      });
      const rStrArgs = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: '"str"',
      });
      const rExtraField = await s.fetch("/api/tools/list_documents", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ unexpectedExtraField: 123 }),
      });
      const rUnknownTool = await s.fetch("/api/tools/no_such_tool_xyz", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "{}",
      });
      const jBrowserWho = (await rBrowserSame.json()) as { result?: { token?: unknown } };
      const jTokWho = (await rTokCross.json()) as { result?: { token?: unknown } };
      check(
        rRunOut.status === 401 &&
          rCsrfDirect.status === 403 &&
          rCsrf.status === 403 &&
          rBrowserSame.status === 200 &&
          rTokCross.status === 200 &&
          jBrowserWho.result?.token === undefined &&
          jTokWho.result?.token !== undefined,
        "auth, direct serverApi CSRF, and session.agent token presence on whoami"
      );
      const jBadJson = (await rBadJson.json()) as { error?: string };
      const jArr = (await rArrArgs.json()) as { error?: string };
      const jStr = (await rStrArgs.json()) as { error?: string };
      check(
        rBadJson.status === 400 &&
          jBadJson.error === "The body must be the tool's arguments, as JSON." &&
          rArrArgs.status === 400 &&
          jArr.error === "The arguments must be a JSON object." &&
          rStrArgs.status === 400 &&
          jStr.error === "The arguments must be a JSON object." &&
          rExtraField.status === 400,
        "bad JSON / array / primitive / extra-field args 400 with exact errors"
      );
      const jUnk = (await rUnknownTool.json()) as { error?: string };
      check(
        rUnknownTool.status === 404 && (jUnk.error ?? "").includes("documents") && (jUnk.error ?? "").includes(", "),
        "unknown tool 404 lists tools separated by comma-space"
      );

      // Kind dispatch: valid op ("list_documents") vs doc-scoped token non-string/bogus op (uses offeredKind, not all) vs valid op in kind.ops (list_documents -> 403, not 400!)
      const rKindValid = await s.fetch("/api/tools/documents", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "list_documents" }),
      });
      const rKindDocNonStr = await s.fetch("/api/tools/documents", {
        method: "POST",
        headers: { Authorization: `Bearer ${docTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: 123 }),
      });
      const rKindDocBogus = await s.fetch("/api/tools/documents", {
        method: "POST",
        headers: { Authorization: `Bearer ${docTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "bogus_op_99" }),
      });
      const rKindDocList = await s.fetch("/api/tools/documents", {
        method: "POST",
        headers: { Authorization: `Bearer ${docTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "list_documents" }),
      });
      const txtDocNonStr = await rKindDocNonStr.text();
      const txtDocBogus = await rKindDocBogus.text();
      check(
        rKindValid.status === 200 &&
          rKindDocNonStr.status === 400 &&
          !txtDocNonStr.includes("create_document") &&
          rKindDocBogus.status === 400 &&
          !txtDocBogus.includes("create_document") &&
          rKindDocList.status === 403,
        "kind dispatch uses offeredKind for invalid/non-string op and preserves kind.ops check"
      );

      // Non-OperationError (Error AND non-Error string) -> 500; OperationError with `offer` -> propagates offer!
      let boomMode: "error" | "string" | "offer" = "error";
      const pBoom = {
        ...s.platform,
        docs: {
          ...s.platform.docs,
          list: async () => {
            if (boomMode === "string") throw "raw-string-boom";
            if (boomMode === "offer") throw new OperationError({ message: "need-offer", status: 403, offer: "Add user" });
            throw new Error("list-kaboom");
          },
        },
      } as unknown as Platform;
      const r500 = await runApi(
        new Request(`${ROOT}/api/tools/list_documents`, { method: "POST", body: "{}" }),
        asSession(pBoom, ADA_AGENT_SESSION)
      );
      const b500 = (await r500.json()) as { ok?: boolean; error?: string };
      check(
        r500.status === 500 && b500.ok === false && (b500.error ?? "").includes("The tool failed: list-kaboom"),
        "non-OperationError Error returns 500"
      );
      boomMode = "string";
      const r500Str = await runApi(
        new Request(`${ROOT}/api/tools/list_documents`, { method: "POST", body: "{}" }),
        asSession(pBoom, ADA_AGENT_SESSION)
      );
      const b500Str = (await r500Str.json()) as { error?: string };
      check(r500Str.status === 500 && b500Str.error === "The tool failed: raw-string-boom", "non-Error throw formatted via ?? e");
      boomMode = "offer";
      const rOfferOp = await runApi(
        new Request(`${ROOT}/api/tools/list_documents`, { method: "POST", body: "{}" }),
        asSession(pBoom, ADA_AGENT_SESSION)
      );
      const bOfferOp = (await rOfferOp.json()) as { ok?: boolean; error?: string; offer?: string };
      check(
        rOfferOp.status === 403 && bOfferOp.offer === "Add user" && !("offer" in jBadJson),
        "OperationError offer propagated only when set"
      );

      // 4. drainPendingProblems on REST runOne (with pending problems, empty, throwing, no grantId, no personAgent) + privateHost toolOrigin rewrite!
      let problemMode: "one" | "empty" | "throw" = "one";
      let problemCalls = 0;
      const sampleProb: PendingProblem = {
        docId: doc.id,
        docAddress: `/d/${doc.id}`,
        path: "index.html",
        line: 2,
        message: "syntax boom",
        source: "syntax",
        savedAt: 1000,
      };
      const baseProbPlat = {
        ...s.platform,
        deploy: { ...s.platform.deploy, app: "public.example" },
        oauth: { privateHost: "priv.example" },
        personAgent: () => ({
          takeProblems: async () => {
            problemCalls++;
            if (problemMode === "throw") throw new Error("pa-down");
            return problemMode === "one" ? [sampleProb] : [];
          },
        }),
      } as unknown as Platform;
      const pProblems = asSession(baseProbPlat, ADA_AGENT_SESSION);
      // Browser session (no grantId) MUST NOT call takeProblems!
      const rProbNoGrant = await runApi(
        new Request(`${ROOT}/api/tools/whoami`, { method: "POST", headers: { Origin: ROOT }, body: "{}" }),
        asSession(baseProbPlat, ADA_SESSION)
      );
      check(rProbNoGrant.status === 200 && problemCalls === 0, "browser session without grantId skips takeProblems");
      const rProb1 = await runApi(new Request(`${ROOT}/api/tools/whoami`, { method: "POST", body: "{}" }), pProblems);
      const jProb1 = (await rProb1.json()) as { ok?: boolean; pendingProblems?: PendingProblem[] };
      check(
        rProb1.status === 200 && jProb1.pendingProblems?.length === 1 && jProb1.pendingProblems[0]!.message === "syntax boom",
        "REST runOne attaches pendingProblems"
      );
      problemMode = "empty";
      const rProbEmpty = await runApi(new Request(`${ROOT}/api/tools/whoami`, { method: "POST", body: "{}" }), pProblems);
      check(!("pendingProblems" in ((await rProbEmpty.json()) as Record<string, unknown>)), "empty pendingProblems omitted");
      problemMode = "throw";
      const rProbThrow = await runApi(new Request(`${ROOT}/api/tools/whoami`, { method: "POST", body: "{}" }), pProblems);
      check(rProbThrow.status === 200, "takeProblems throw swallowed cleanly");

      // privateHost rewrites toolOrigin to deploy.app on priv.example ONLY (not on other.example!)
      const rPrivMcp = await runApi(
        new Request("https://priv.example/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_documents", arguments: {} } }),
        }),
        pProblems
      );
      const rOtherMcp = await runApi(
        new Request("https://other.example/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_documents", arguments: {} } }),
        }),
        pProblems
      );
      const privTxt = await rPrivMcp.text();
      const otherTxt = await rOtherMcp.text();
      check(
        rPrivMcp.status === 200 &&
          privTxt.includes("https://public.example") &&
          rOtherMcp.status === 200 &&
          otherTxt.includes("https://other.example") &&
          !otherTxt.includes("https://public.example"),
        "privateHost rewrites toolOrigin to deploy.app ONLY on privateHost"
      );
      void adaAdminTok;
      void bob;
    } finally {
      await disposeServer(s);
    }
    return true;
  }

  if (kind === "api-upload-and-llms") {
    const s = server();
    try {
      const ada = await signIn(s, "ada");
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      const adaTok = (await mint(s, ada.cookie, { label: "up", scope: "documents" })).token;

      // 1. /api/upload auth: signed-out AND browser cookie session both get 401 (tokens only!)
      const rUpOut = await s.fetch("/api/upload", { method: "POST", headers: signedOut(), body: "{}" });
      const rUpCookie = await s.fetch("/api/upload", { method: "POST", headers: { Cookie: ada.cookie, Origin: ROOT }, body: "{}" });
      check(rUpOut.status === 401 && rUpCookie.status === 401, "/api/upload requires agent token");

      // 2. Bad multipart body -> 400 with exact error message
      const rBadMp = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "multipart/form-data; boundary=---missing" },
        body: "not-valid-multipart",
      });
      check(
        rBadMp.status === 400 && ((await rBadMp.json()) as { error?: string }).error === "That multipart body didn't parse.",
        "bad multipart body returns 400 with exact error"
      );

      // 3. Multipart with FIELDS (title, slug, index), file/files/files[] keys vs path key, UTF-8 text (incl BOM) vs binary & invalid-UTF8 .txt, unknown field 400
      const fdBadField = new FormData();
      fdBadField.append("bogusField", "1");
      const rMpBadField = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}` },
        body: fdBadField,
      });
      const bMpBadField = (await rMpBadField.json()) as { error?: string };
      check(
        rMpBadField.status === 400 && (bMpBadField.error ?? "").includes('What\'s "bogusField"'),
        "unknown multipart field refused 400"
      );

      const fd = new FormData();
      fd.append("title", "Uploaded Title");
      fd.append("slug", "uploaded-slug");
      fd.append("index", "index.html");
      fd.append("file", new File(["<h1>From file key</h1>"], "index.html", { type: "text/html" }));
      fd.append("files", new File([new Uint8Array([0xef, 0xbb, 0xbf, 0x62, 0x6f, 0x64, 0x79])], "style.css", { type: "text/css" }));
      fd.append("files[]", new File([new Uint8Array([0xff, 0xfe, 0x00])], "badutf8.txt", { type: "text/plain" }));
      fd.append("assets/pic.png", new File(["plain-ascii-bytes-in-png"], "ignored.png", { type: "image/png" }));
      const rMpCreate = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaTok}` }, body: fd });
      const bMpCreate = (await rMpCreate.json()) as { ok?: boolean; created?: boolean; id?: string };
      check(
        rMpCreate.status === 200 && bMpCreate.ok === true && bMpCreate.created === true && typeof bMpCreate.id === "string",
        "multipart upload created doc"
      );

      // Verify stored files directly via docs.snapshot: UTF-8 text decoded as string (stripping BOM), invalid-UTF8 & .png stored as binary bytes!
      const mpSnap = (await s.platform.docs.snapshot({ id: bMpCreate.id!, owner: "ada" }))!;
      check(
        typeof mpSnap.files["index.html"] === "string" &&
          mpSnap.files["index.html"] === "<h1>From file key</h1>" &&
          typeof mpSnap.files["style.css"] === "string" &&
          mpSnap.files["style.css"] === "body" &&
          mpSnap.files["badutf8.txt"] !== undefined &&
          typeof mpSnap.files["badutf8.txt"] !== "string" &&
          mpSnap.files["assets/pic.png"] !== undefined &&
          typeof mpSnap.files["assets/pic.png"] !== "string" &&
          mpSnap.files["ignored.png"] === undefined,
        "multipart decodes text (stripping UTF-8 BOM via ignoreBOM:false) and preserves binary for bad UTF-8 and non-text extensions"
      );

      // Multipart update existing doc (document field + replace="false" preserves style.css, replace="1" & replace="true" replace!)
      const fdUpd = new FormData();
      fdUpd.append("document", bMpCreate.id!);
      fdUpd.append("replace", "false");
      fdUpd.append("extra.txt", new File(["extra text"], "extra.txt", { type: "text/plain" }));
      const rMpUpd = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaTok}` }, body: fdUpd });
      const bMpUpd = (await rMpUpd.json()) as { ok?: boolean; updated?: boolean };
      check(rMpUpd.status === 200 && bMpUpd.ok === true && bMpUpd.updated === true, "multipart update existing doc sets updated:true");
      const readKeepCss = await s.fetch("/api/tools/ls", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ document: bMpCreate.id }),
      });
      check(readKeepCss.status === 200 && (await readKeepCss.text()).includes("style.css"), "replace=false preserves existing style.css");

      const fdRep1 = new FormData();
      fdRep1.append("document", bMpCreate.id!);
      fdRep1.append("replace", "1");
      fdRep1.append("index.html", new File(["<h1>Rep1</h1>"], "index.html", { type: "text/html" }));
      const rRep1 = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaTok}` }, body: fdRep1 });
      const readGone1 = await s.fetch("/api/tools/ls", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ document: bMpCreate.id }),
      });
      check(rRep1.status === 200 && !(await readGone1.text()).includes("style.css"), "replace=1 removes unlisted style.css");

      const fdAddBack = new FormData();
      fdAddBack.append("document", bMpCreate.id!);
      fdAddBack.append("replace", "false");
      fdAddBack.append("keep.txt", new File(["k"], "keep.txt", { type: "text/plain" }));
      await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaTok}` }, body: fdAddBack });
      const fdRepTrue = new FormData();
      fdRepTrue.append("document", bMpCreate.id!);
      fdRepTrue.append("replace", "true");
      fdRepTrue.append("index.html", new File(["<h1>RepTrue</h1>"], "index.html", { type: "text/html" }));
      const rRepTrue = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaTok}` }, body: fdRepTrue });
      const readGone2 = await s.fetch("/api/tools/ls", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ document: bMpCreate.id }),
      });
      check(rRepTrue.status === 200 && !(await readGone2.text()).includes("keep.txt"), "replace=true removes unlisted keep.txt");

      // 4. JSON upload: invalid JSON 400, empty files 400, missing files 400, valid create & update
      const rJsonBad = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: "{bad",
      });
      const rJsonEmpty = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ files: {} }),
      });
      const rJsonNoFiles = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "NoFiles" }),
      });
      const rJsonOk = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "JsonDoc", files: { "index.html": "<h1>J</h1>", "old.txt": "bye" } }),
      });
      const jJsonBad = (await rJsonBad.json()) as { error?: string };
      const jJsonEmpty = (await rJsonEmpty.json()) as { error?: string };
      const jJsonOk = (await rJsonOk.json()) as { created?: boolean; id?: string };
      check(
        rJsonBad.status === 400 &&
          (jJsonBad.error ?? "").includes("multipart/form-data") &&
          rJsonEmpty.status === 400 &&
          jJsonEmpty.error === "No files: send at least the page (index.html)." &&
          rJsonNoFiles.status === 400,
        "JSON upload validates JSON & non-empty files with exact errors"
      );
      check(rJsonOk.status === 200 && jJsonOk.created === true && typeof jJsonOk.id === "string", "JSON upload creates doc");
      // JSON update WITHOUT replace defaults to replace: true (removes old.txt!)
      const rJsonUpdDef = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ document: jJsonOk.id, files: { "index.html": "<h1>New</h1>" } }),
      });
      const snapAfterDef = (await s.platform.docs.snapshot({ id: jJsonOk.id!, owner: "ada" }))!;
      check(rJsonUpdDef.status === 200 && snapAfterDef.files["old.txt"] === undefined, "upload update defaults to replace:true");

      // 500 error in uploadRoute rewrites "The tool failed" -> "The upload failed" (while 400 is NOT rewritten)
      let upErrMode: "500" | "400" = "500";
      const pUpBoom = {
        ...s.platform,
        docs: {
          ...s.platform.docs,
          create: async () => {
            if (upErrMode === "400") throw new OperationError({ message: "The tool failed bad-arg", status: 400 });
            throw new Error("disk-full");
          },
        },
      } as unknown as Platform;
      const rUp500 = await runApi(
        new Request(`${ROOT}/api/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: { "index.html": "<p>x</p>" } }),
        }),
        asSession(pUpBoom, ADA_AGENT_SESSION)
      );
      const bUp500 = (await rUp500.json()) as { error?: string };
      check(
        rUp500.status === 500 && (bUp500.error ?? "").startsWith("The upload failed"),
        "upload 500 rewrites prefix to The upload failed"
      );
      upErrMode = "400";
      const rUp400 = await runApi(
        new Request(`${ROOT}/api/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: { "index.html": "<p>x</p>" } }),
        }),
        asSession(pUpBoom, ADA_AGENT_SESSION)
      );
      const bUp400 = (await rUp400.json()) as { error?: string };
      check(rUp400.status === 400 && bUp400.error === "The tool failed bad-arg", "upload 400 does NOT rewrite prefix");

      // 5. GET /llms.txt: exact content-type, pastedTokens on vs off, gate mode with deploys.repo()
      const rLlmsLocal = await runApi(new Request(`${ROOT}/llms.txt`, { headers: signedOut() }), s.platform);
      const txtLocal = await rLlmsLocal.text();
      check(
        rLlmsLocal.status === 200 &&
          rLlmsLocal.headers.get("content-type") === "text/markdown; charset=utf-8" &&
          txtLocal.includes("HTTP API") &&
          /curl -fsSL .*install\.sh \| sh\s+erga-bridge connect <document-url>/.test(txtLocal) &&
          rLlmsLocal.headers.get("cache-control") === "no-cache",
        "llms.txt gives install then connect and includes HTTP API when pastedTokens on"
      );

      const pLlmsGate = {
        ...s.platform,
        signIn: { ...s.platform.signIn, mode: "gate" as const },
        agents: "off" as const,
        directory: {
          ...s.platform.directory,
          deploys: { ...s.platform.directory.deploys, repo: async () => "github.com/example-org/erga" },
        },
      } as unknown as Platform;
      const rLlmsGate = await runApi(new Request(`${ROOT}/llms.txt`, { headers: signedOut() }), pLlmsGate);
      const txtGate = await rLlmsGate.text();
      check(
        rLlmsGate.status === 200 &&
          !txtGate.includes("HTTP API") &&
          txtGate.includes("https://github.com/example-org/erga/releases/download/"),
        "llms.txt omits HTTP API when pastedTokens off and uses GitHub release URL in gate mode"
      );
    } finally {
      await disposeServer(s);
    }
    return true;
  }

  // api-mcp-protocol-and-tools
  const s = server();
  try {
    const ada = await signIn(s, "ada");
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc = (await s.dir.add({ id: "docmcp11", owner: "ada", title: "McpDoc", slug: "mcp-doc", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Mcp</h1>" }, "index.html", { expires: null });
    const adaTok = (await mint(s, ada.cookie, { label: "mcp", scope: "admin" })).token;

    // 1. agents == "off" -> 404 on normal host, allowed on privateHost; unauth -> 401; GET /mcp -> 405 Allow: POST
    const pOff = asSession(
      {
        ...s.platform,
        signIn: { ...s.platform.signIn, mode: "gate" as const },
        agents: "off" as const,
        oauth: { privateHost: "priv.example" },
      } as unknown as Platform,
      ADA_AGENT_SESSION
    );
    const rOffNormal = await runApi(new Request(`${ROOT}/mcp`, { method: "POST", body: "{}" }), pOff);
    const rOffPriv = await runApi(
      new Request("https://priv.example/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }),
      pOff
    );
    check(
      rOffNormal.status === 404 && (await rOffNormal.text()) === "Not found" && rOffPriv.status === 200,
      "MCP off returns 404 Not found normally, 200 on privateHost"
    );

    const rMcpUnauth = await s.fetch("/mcp", { method: "POST", headers: signedOut(), body: "{}" });
    const rMcpGet = await s.fetch("/mcp", { method: "GET", headers: { Authorization: `Bearer ${adaTok}` } });
    check(
      rMcpUnauth.status === 401 &&
        rMcpGet.status === 405 &&
        rMcpGet.headers.get("allow") === "POST" &&
        (await rMcpGet.text()).includes("POSTs only"),
      "MCP 401 unauth & 405 GET with exact message"
    );

    // 2. Parse error (-32700 400), empty batch (-32600), notifications-only (202 empty), batch array (incl nested array item & invalid id), missing method, unknown method (-32601)
    const mcpPost = (body: string) =>
      s.fetch("/mcp", { method: "POST", headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" }, body });
    const rParse = await mcpPost("{not json");
    const jParse = (await rParse.json()) as { jsonrpc?: string; id?: unknown; error?: { code?: number; message?: string } };
    check(
      rParse.status === 400 && jParse.jsonrpc === "2.0" && jParse.error?.code === -32700 && jParse.error?.message === "Parse error",
      "MCP parse error -32700 exact shape"
    );
    const rEmptyBatch = await mcpPost("[]");
    const jEmptyBatch = (await rEmptyBatch.json()) as { jsonrpc?: string; error?: { code?: number; message?: string } };
    check(
      rEmptyBatch.status === 200 &&
        jEmptyBatch.jsonrpc === "2.0" &&
        jEmptyBatch.error?.code === -32600 &&
        jEmptyBatch.error?.message === "Invalid request",
      "MCP empty batch returns -32600 exact shape"
    );

    const rNotif = await mcpPost(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    check(rNotif.status === 202 && (await rNotif.text()) === "", "MCP notification returns 202 empty");

    const rBatch = await mcpPost(
      JSON.stringify([
        { jsonrpc: "2.0", id: "s1", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 7, method: "unknown/method" },
        42,
        [1, 2],
        { jsonrpc: "2.0", id: true },
        { jsonrpc: "2.0", id: 9 },
      ])
    );
    const jBatch = (await rBatch.json()) as Array<{
      jsonrpc: string;
      id: unknown;
      result?: unknown;
      error?: { code: number; message: string };
    }>;
    check(rBatch.status === 200 && Array.isArray(jBatch) && jBatch.length === 6, "MCP batch returns array skipping notification");
    check(jBatch[0]!.jsonrpc === "2.0" && jBatch[0]!.id === "s1" && jBatch[0]!.result !== undefined, "batch string id ping ok");
    check(
      jBatch[1]!.id === 7 && jBatch[1]!.error?.code === -32601 && jBatch[1]!.error?.message.includes("unknown/method"),
      "batch unknown method -32601"
    );
    check(
      jBatch[2]!.id === null && jBatch[2]!.error?.code === -32600 && jBatch[2]!.jsonrpc === "2.0",
      "batch primitive item -32600 id:null"
    );
    check(jBatch[3]!.id === null && jBatch[3]!.error?.code === -32600, "batch array item -32600 id:null");
    check(jBatch[4]!.id === null && jBatch[4]!.error?.code === -32600, "batch boolean id normalized to null");
    check(
      jBatch[5]!.id === 9 && jBatch[5]!.error?.code === -32600 && jBatch[5]!.error?.message === "Invalid request",
      "batch missing method -32600 preserves numeric id"
    );

    // 3. initialize: supported version echoed vs unsupported fallback to 2025-06-18 + exact serverInfo & capabilities
    const rInitKnown = await mcpPost(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })
    );
    const rInitOld = await mcpPost(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })
    );
    const jInitKnown = (await rInitKnown.json()) as {
      result: {
        protocolVersion: string;
        capabilities: { tools: { listChanged: boolean } };
        serverInfo: { name: string; title: string; version: string };
        instructions: string;
      };
    };
    const jInitOld = (await rInitOld.json()) as { result: { protocolVersion: string } };
    const rInitFirst = await mcpPost(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2024-11-05" } })
    );
    const jInitFirst = (await rInitFirst.json()) as { result: { protocolVersion: string } };
    check(
      jInitKnown.result.protocolVersion === "2025-03-26" &&
        jInitKnown.result.capabilities.tools.listChanged === false &&
        jInitKnown.result.serverInfo.name === "erga" &&
        jInitKnown.result.serverInfo.title === "Erga" &&
        jInitKnown.result.serverInfo.version === "1.0.0" &&
        jInitKnown.result.instructions.length > 0,
      "initialize echoes supported version and exact serverInfo/capabilities"
    );
    check(jInitOld.result.protocolVersion === "2025-06-18", "initialize falls back to latest version");
    check(jInitFirst.result.protocolVersion === "2024-11-05", "initialize echoes the oldest supported version");

    // 4. tools/list: non-admin non-skill gets _meta["anthropic/alwaysLoad"]: true; skill and admin tools omit _meta!
    const rList = await mcpPost(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
    const tools = ((await rList.json()) as { result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> } }).result.tools;
    const tDocs = tools.find((t) => t.name === "documents");
    const tSkill = tools.find((t) => t.name === "skill");
    const tSettings = tools.find((t) => t.name === "settings");
    check(tDocs?._meta?.["anthropic/alwaysLoad"] === true, "documents tool has alwaysLoad");
    check(tSkill !== undefined && tSkill._meta === undefined, "skill tool omits alwaysLoad");
    check(tSettings !== undefined && tSettings._meta === undefined, "admin settings tool omits alwaysLoad");

    // 5. tools/call: object result -> JSON text, string result -> plain text (skill), ToolContent[] result (read) passthrough, OperationError -> isError:true, pendingProblems appended!
    const rCallObj = await mcpPost(
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } })
    );
    const jCallObj = (await rCallObj.json()) as {
      jsonrpc?: string;
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    check(
      jCallObj.jsonrpc === "2.0" &&
        jCallObj.result.content.length === 1 &&
        jCallObj.result.content[0]!.type === "text" &&
        jCallObj.result.content[0]!.text.includes('"login"'),
      "MCP object result JSON stringified with jsonrpc 2.0"
    );

    const rCallStr = await mcpPost(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "skill" } }));
    const jCallStr = (await rCallStr.json()) as { result: { content: Array<{ type: string; text: string }> } };
    check(
      jCallStr.result.content[0]!.type === "text" && !jCallStr.result.content[0]!.text.startsWith('"'),
      "MCP string result not double-quoted"
    );

    const rCallDoc = await mcpPost(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "read", arguments: { document: doc.id, path: "index.html" } },
      })
    );
    const jCallDoc = (await rCallDoc.json()) as { result: { content: Array<{ type: string; text: string }> } };
    check(
      jCallDoc.result.content.length >= 1 && jCallDoc.result.content[0]!.text.includes("<h1>Mcp</h1>"),
      "MCP ToolContent[] passthrough"
    );

    const rCallErr = await mcpPost(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "no_such_tool" } }));
    const jCallErr = (await rCallErr.json()) as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
    check(
      jCallErr.result.isError === true &&
        jCallErr.result.content[0]!.type === "text" &&
        jCallErr.result.content[0]!.text.includes("no_such_tool"),
      "MCP OperationError sets isError:true and text content"
    );

    // MCP pendingProblems appended to content (type:"text") AND pendingProblems field
    const pMcpProb = asSession(
      {
        ...s.platform,
        personAgent: () => ({
          takeProblems: async (): Promise<PendingProblem[]> => [
            {
              docId: doc.id,
              docAddress: `/d/${doc.id}`,
              path: "index.html",
              line: 4,
              message: "mcp-err",
              source: "runtime",
              savedAt: 1000,
            },
          ],
        }),
      } as unknown as Platform,
      ADA_ADMIN_AGENT_SESSION
    );
    const rCallProb = await runApi(
      new Request(`${ROOT}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "whoami", arguments: {} } }),
      }),
      pMcpProb
    );
    const jCallProb = (await rCallProb.json()) as {
      result: { content: Array<{ type: string; text: string }>; pendingProblems?: PendingProblem[] };
    };
    check(
      jCallProb.result.pendingProblems?.length === 1 &&
        jCallProb.result.content.length === 2 &&
        jCallProb.result.content[1]!.type === "text" &&
        jCallProb.result.content[1]!.text.includes("mcp-err"),
      "MCP appends pendingProblems text notice to content and result"
    );
  } finally {
    await disposeServer(s);
  }
  return true;
}
