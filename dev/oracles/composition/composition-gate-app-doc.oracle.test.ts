// End-to-end cross-boundary composition oracle: Gate -> App -> API/Documents -> Directory -> DocumentHost.
// Wires real gate() (gate/mounts/web.ts + gate/core.ts via server/identity/mount.ts), real app() (server/app.ts),
// real serverApi & documentRoutes, real Directory (bun:sqlite), and real DocumentHost (Room + Permissions +
// Uploads + Journal + FileStore + CommentTables) with zero boundary mocks.

import { Arbitrary, Schema } from "effect";
import { CALLBACK, gate, seal, signedIn } from "../../../gate/core.ts";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { PAGE_HEADER } from "../../../shared/offline.ts";
import { SSO } from "../../../shared/sign-in.ts";
import { CookieJar } from "../gate/harness.ts";
import { defineOracle, differs, pass, type Observation, type OracleTarget, type Verdict } from "../index.ts";
import {
  APP_HOST,
  callerHeader,
  makeHttpsApp,
  PAGES_DOMAIN,
  PLAN_KEY,
  PLAN_NOW_MS,
  PLAN_NOW_S,
  planGateConfig,
  planPort,
  planReq,
} from "../plan/phases.ts";
import { SPEC_ZERO_FRAME_CREDS } from "../plan/spec-model.ts";
import {
  buildFullStack,
  cookieHeader,
  DOC_HTML_INIT,
  extractFrameMeta,
  realGateSignIn,
  sendWithJar,
  SHELL_HOST,
  SHELL_ORIGIN,
} from "./gate-stack.ts";

const StepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("open_pages"), user: Schema.Literals(["ada", "bob"]) }),
  Schema.Struct({
    op: Schema.Literal("pages_blocked"),
    mode: Schema.Literals(["direct_file", "comments_api", "read_api", "deleted_key_api"]),
  }),
  Schema.Struct({
    op: Schema.Literal("shell_comment"),
    user: Schema.Literals(["ada", "bob"]),
    action: Schema.Literals(["add", "list"]),
    text: Schema.Literals(["Shell note A", "Shell note B"]),
  }),
  Schema.Struct({ op: Schema.Literal("share_bob"), role: Schema.Literals(["viewer", "editor", "none"]) }),
  Schema.Struct({ op: Schema.Literal("bob_probe") }),
  Schema.Struct({
    op: Schema.Literal("mint_token"),
    user: Schema.Literals(["ada", "bob"]),
    scope: Schema.Literals(["documents", "document", "admin"]),
  }),
  Schema.Struct({
    op: Schema.Literal("agent_call"),
    user: Schema.Literals(["ada", "bob"]),
    via: Schema.Literals(["rest", "mcp"]),
    action: Schema.Literals(["write_a", "read_a", "read_b", "list_users"]),
    body: Schema.Literals(["<p>v1</p>", "<p>v2</p>", "<p>v3</p>"]),
  }),
  Schema.Struct({ op: Schema.Literal("revoke_token"), user: Schema.Literals(["ada", "bob"]) }),
  Schema.Struct({ op: Schema.Literal("bob_signs_out_elsewhere") }),
  Schema.Struct({ op: Schema.Literal("bob_sign_in") }),
  Schema.Struct({ op: Schema.Literal("flush_restart") }),
]);

const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14));
type History = typeof HistorySchema.Type;

interface ModelState {
  bobRole: "none" | "viewer" | "editor";
  bobSignedOut: boolean;
  tokens: {
    ada: { active: boolean; scope: "documents" | "document" | "admin" } | null;
    bob: { active: boolean; scope: "documents" | "document" | "admin" } | null;
  };
  docAContent: string;
  commentCount: number;
}

const realTarget: OracleTarget<History> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const stack = buildFullStack();
    try {
      // Seed real SSO accounts in Directory (ada = bootstrap admin, bob = user).
      await stack.dir.users.signedIn("ada", "Ada Lovelace", { create: true });
      await stack.dir.identities.link("ada", {
        provider: SSO,
        subject: "sub-ada",
        handle: "ada@example.com",
        name: "Ada Lovelace",
        emails: [{ email: "ada@example.com", verified: true }],
        groups: [],
      });
      await stack.dir.identities.createAccount(
        "bob",
        {
          provider: SSO,
          subject: "sub-bob",
          handle: "bob@example.com",
          name: "Bob Builder",
          emails: [{ email: "bob@example.com", verified: true }],
          groups: [],
        },
        { role: "user" }
      );

      const jars = { ada: new CookieJar(), bob: new CookieJar() };
      const adaIn = await realGateSignIn(stack.fetchThroughGate, jars.ada, "code-ada");
      const bobIn = await realGateSignIn(stack.fetchThroughGate, jars.bob, "code-bob");
      observe("init_signin", { adaIn, bobIn });

      // Create docA (owned by ada) and docB (owned by ada, never shared) through real /api/tools/create_document.
      const createDoc = async (title: string) => {
        const res = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/create_document", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
          body: JSON.stringify({ title, files: { "index.html": DOC_HTML_INIT } }),
        });
        const body = (await res.json()) as { ok: boolean; result: { id: string; address: string } };
        return body.result;
      };
      const docA = await createDoc("Alpha Doc");
      const docB = await createDoc("Beta Secret");
      const pageOriginA = pagesOrigin("ada", docA.id, new URL(SHELL_ORIGIN), stack.p);
      const docASlugPath = docA.address;

      const tokens: {
        ada: { token: string; id: string; scope: "documents" | "document" | "admin" } | null;
        bob: { token: string; id: string; scope: "documents" | "document" | "admin" } | null;
      } = { ada: null, bob: null };

      let bobOut = false;
      for (let i = 0; i < plan.length; i++) {
        const s = plan[i]!;
        if (s.op == "open_pages") {
          const viewRes = await sendWithJar(stack.fetchThroughGate, jars[s.user], docASlugPath, {
            headers: { "Sec-Fetch-Dest": "document" },
          });
          if (viewRes.status != 200) {
            observe(`step:${i}`, {
              op: s.op,
              user: s.user,
              viewStatus: viewRes.status,
              loaderStatus: 0,
              pfStatus: 0,
              zeroCookies: true,
              hasLegacyPass: false,
            });
            continue;
          }
          const meta = extractFrameMeta(await viewRes.text());
          const loaderUrl = meta ? `${meta.pages.replace(/\/$/, "")}/${meta.page}` : `${pageOriginA}${docASlugPath}/index.html`;
          const loaderRes = await stack.fetchThroughGate(loaderUrl, {
            headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Site": "cross-site" },
          });
          const pfRes = await sendWithJar(stack.fetchThroughGate, jars[s.user], `/d/${docA.id}/files/index.html`, {
            headers: {
              "X-Erga-Parent-Fetch": "1",
              [PAGE_HEADER]: "1",
              "Sec-Fetch-Site": "same-origin",
              "Sec-Fetch-Dest": "empty",
            },
          });
          const zeroCookies = loaderRes.headers.getSetCookie().length == 0 && pfRes.headers.getSetCookie().length == 0;
          if (loaderRes.status == 200 && pfRes.status == 200 && zeroCookies && !meta?.hasLegacyPass) {
            observe("reach", "parent-fetch-frame-loaded-zero-cookies");
          }
          observe(`step:${i}`, {
            op: s.op,
            user: s.user,
            viewStatus: viewRes.status,
            loaderStatus: loaderRes.status,
            pfStatus: pfRes.status,
            zeroCookies,
            hasLegacyPass: meta?.hasLegacyPass ?? false,
          });
        } else if (s.op == "pages_blocked") {
          const res =
            s.mode == "direct_file"
              ? await stack.fetchThroughGate(`${pageOriginA}${docASlugPath}/style.css`, {
                  headers: { "Sec-Fetch-Dest": "style", "Sec-Fetch-Site": "same-origin" },
                })
              : s.mode == "comments_api"
                ? await stack.fetchThroughGate(`${pageOriginA}/api/tools/comments`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Origin: pageOriginA },
                    body: JSON.stringify({ document: docA.id }),
                  })
                : s.mode == "read_api"
                  ? await stack.fetchThroughGate(`${pageOriginA}/api/tools/read`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Origin: pageOriginA },
                      body: JSON.stringify({ document: docA.id, path: "index.html" }),
                    })
                  : await sendWithJar(stack.fetchThroughGate, jars.ada, `/d/${docA.id}/api/key`, {
                      method: "POST",
                      headers: { Origin: SHELL_ORIGIN },
                    });
          if (s.mode == "direct_file" && res.status == 403) observe("reach", "pages-direct-file-403");
          if (s.mode == "comments_api" && res.status == 403) observe("reach", "pages-api-rejected");
          if (s.mode == "read_api" && res.status == 403) observe("reach", "pages-api-rejected");
          if (s.mode == "deleted_key_api" && res.status == 404) observe("reach", "deleted-key-endpoint-404");
          observe(`step:${i}`, {
            op: s.op,
            mode: s.mode,
            status: res.status,
            zeroCookies: res.headers.getSetCookie().length == 0,
          });
        } else if (s.op == "shell_comment") {
          const opPath = s.action == "add" ? "/api/tools/comment" : "/api/tools/comments";
          const payload =
            s.action == "add" ? { document: docA.id, action: "add", page: "index.html", text: s.text } : { document: docA.id };
          const res = await sendWithJar(stack.fetchThroughGate, jars[s.user], opPath, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify(payload),
          });
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
          if (s.action == "add" && res.status == 200 && body.ok) observe("reach", "shell-comment-added");
          if (s.action == "list" && res.status == 200 && body.ok) observe("reach", "shell-comment-listed");
          if (res.status == 403) observe("reach", "shell-comment-refused-403");
          observe(`step:${i}`, { op: s.op, user: s.user, action: s.action, status: res.status, ok: !!body.ok });
        } else if (s.op == "share_bob") {
          const res = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/share_document", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ document: docA.id, login: "bob", role: s.role }),
          });
          if (s.role == "viewer") observe("reach", "shared-viewer");
          if (s.role == "editor") observe("reach", "shared-editor");
          if (s.role == "none" && res.status == 200) observe("reach", "share-revoked");
          observe(`step:${i}`, { op: s.op, role: s.role, status: res.status });
        } else if (s.op == "bob_probe") {
          const readRes = await sendWithJar(stack.fetchThroughGate, jars.bob, `/d/${docA.id}/api/doc`);
          const pfRes = await sendWithJar(stack.fetchThroughGate, jars.bob, `/d/${docA.id}/files/index.html`, {
            headers: {
              "X-Erga-Parent-Fetch": "1",
              [PAGE_HEADER]: "1",
              "Sec-Fetch-Site": "same-origin",
              "Sec-Fetch-Dest": "empty",
            },
          });
          const writeRes = await sendWithJar(stack.fetchThroughGate, jars.bob, "/api/tools/write", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ document: docA.id, path: "index.html", content: "<p>bob-edit</p>" }),
          });
          const uploadBody = "hello from bob";
          const uploadRes = await sendWithJar(stack.fetchThroughGate, jars.bob, `/d/${docA.id}/api/files/bob.txt`, {
            method: "PUT",
            headers: {
              "Content-Type": "text/plain",
              "Content-Length": String(uploadBody.length),
              Origin: SHELL_ORIGIN,
            },
            body: uploadBody,
          });
          if (readRes.status == 200 && pfRes.status == 200 && writeRes.status == 403 && uploadRes.status == 403) {
            observe("reach", "viewer-cannot-edit-or-upload");
          }
          if (readRes.status == 200 && pfRes.status == 200 && writeRes.status == 200 && uploadRes.status == 200) {
            observe("reach", "editor-can-edit-and-upload");
          }
          if (pfRes.status == 403) observe("reach", "revoked-parent-fetch-403");
          if (pfRes.status == 401) observe("reach", "signed-out-user-parent-fetch-401");
          observe(`step:${i}`, {
            op: s.op,
            readStatus: readRes.status,
            pfStatus: pfRes.status,
            writeStatus: writeRes.status,
            uploadStatus: uploadRes.status,
          });
        } else if (s.op == "mint_token") {
          const payload: Record<string, string> = {
            label: `${s.user}-${s.scope}-${i}`,
            scope: s.scope,
            ...(s.scope == "document" ? { doc: docA.id } : {}),
          };
          const res = await sendWithJar(stack.fetchThroughGate, jars[s.user], "/tokens/new", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify(payload),
          });
          const body = (await res.json().catch(() => ({}))) as { info?: { id: string } };
          const token = res.headers.get("x-erga-token") ?? "";
          if (res.status == 200 && token && body.info?.id) {
            tokens[s.user] = { token, id: body.info.id, scope: s.scope };
            observe("reach", `token-minted-${s.scope}`);
          }
          observe(`step:${i}`, { op: s.op, user: s.user, scope: s.scope, status: res.status, hasToken: !!token });
        } else if (s.op == "agent_call") {
          const tok = tokens[s.user];
          if (!tok) {
            observe(`step:${i}`, { op: s.op, hasToken: false, status: 0, ok: false });
            continue;
          }
          const targetDoc = s.action == "read_b" ? docB.id : docA.id;
          let status = 0;
          let ok = false;
          let hostStatus = 0;
          if (s.via == "rest") {
            const toolName = s.action == "write_a" ? "write" : s.action == "list_users" ? "people" : "read";
            const args =
              s.action == "write_a"
                ? { document: targetDoc, path: "index.html", content: s.body }
                : s.action == "list_users"
                  ? {}
                  : { document: targetDoc, path: "index.html" };
            const res = await stack.fetchThroughGate(`${SHELL_ORIGIN}/api/tools/${toolName}`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok.token}` },
              body: JSON.stringify(args),
            });
            status = res.status;
            const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
            ok = res.ok && body.ok !== false;
          } else {
            const mcpCall =
              s.action == "write_a"
                ? { name: "edit", arguments: { op: "write", document: targetDoc, path: "index.html", content: s.body } }
                : s.action == "list_users"
                  ? { name: "people", arguments: { op: "people" } }
                  : { name: "read", arguments: { op: "read", document: targetDoc, path: "index.html" } };
            const res = await stack.fetchThroughGate(`${SHELL_ORIGIN}/mcp`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Authorization: `Bearer ${tok.token}`,
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: mcpCall }),
            });
            status = res.status;
            const body = status == 200 ? ((await res.json()) as { result?: { isError?: boolean } }) : null;
            ok = status == 200 && !body?.result?.isError;
          }
          const hostRes = await stack.fetchThroughGate(`${SHELL_ORIGIN}/d/${docA.id}/api/doc`, {
            headers: { Authorization: `Bearer ${tok.token}` },
          });
          hostStatus = hostRes.status;
          if (s.via == "mcp" && ok) observe("reach", "mcp-agent-call-ok");
          if (s.via == "rest" && ok) observe("reach", "rest-agent-call-ok");
          if (status == 401 && hostStatus == 401) observe("reach", "revoked-grant-401-both");
          observe(`step:${i}`, {
            op: s.op,
            user: s.user,
            via: s.via,
            action: s.action,
            hasToken: true,
            status,
            ok,
            hostStatus,
          });
        } else if (s.op == "revoke_token") {
          const tok = tokens[s.user];
          if (!tok) {
            observe(`step:${i}`, { op: s.op, hadToken: false });
            continue;
          }
          await stack.p.grants.revoke(s.user, tok.id);
          observe("reach", "grant-revoked");
          observe(`step:${i}`, { op: s.op, user: s.user, hadToken: true });
        } else if (s.op == "bob_signs_out_elsewhere") {
          // Another browser of Bob's signs out: every sign-in of his made until now ends (server/identity/sign-in.ts).
          await stack.dir.users.endSessions("bob", Date.now());
          const probe = await stack.fetchThroughGate(`${SHELL_ORIGIN}/documents`, {
            headers: { Cookie: cookieHeader(jars.bob, `${SHELL_ORIGIN}/documents`) },
          });
          const cleared = probe.headers.getSetCookie().filter((c) => /Max-Age=0/i.test(c));
          jars.bob.apply(SHELL_HOST, probe.headers.getSetCookie());
          // Erga refuses this browser's session, made before the sign-out: the page goes to the sign-in, and the gate ends the cookie.
          if (probe.status == 302 && probe.headers.get("location")?.startsWith("/auth/sign-in") && cleared.length > 0)
            observe("reach", "signed-out-user-sent-to-sign-in-cleared-cookies");
          observe(`step:${i}`, {
            op: s.op,
            bobShellStatus: probe.status,
            clearedCount: cleared.length,
          });
          bobOut = true;
        } else if (s.op == "bob_sign_in") {
          // A sign-in made after the sessions' end is a new one: on the next millisecond.
          const ended = (await stack.dir.users.get("bob", { fresh: true }))?.ended ?? 0;
          while (Date.now() <= ended);
          const again = await realGateSignIn(stack.fetchThroughGate, jars.bob, "code-bob");
          if (bobOut && again.status == 302 && again.hasShellCookie) observe("reach", "signed-out-user-signs-in-again");
          bobOut = false;
          observe(`step:${i}`, { op: s.op, ...again });
        } else if (s.op == "flush_restart") {
          const beforeVersions = await stack.p.docs.versions({ id: docA.id, owner: "ada" }, {});
          const beforeSnap = await stack.p.docs.snapshot({ id: docA.id, owner: "ada" });
          const beforeComments = await stack.p.docs.comments({ id: docA.id, owner: "ada" }, { op: "list" });
          await stack.restartDoc(docA.id);
          const afterVersions = await stack.p.docs.versions({ id: docA.id, owner: "ada" }, {});
          const afterSnap = await stack.p.docs.snapshot({ id: docA.id, owner: "ada" });
          const afterComments = await stack.p.docs.comments({ id: docA.id, owner: "ada" }, { op: "list" });
          const afterRead = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/read", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ document: docA.id, path: "index.html" }),
          });
          const readBody = (await afterRead.json()) as { ok?: boolean; result?: Array<{ text?: string }> };
          const text = readBody.result?.[0]?.text ?? "";
          const beforeIndex = typeof beforeSnap?.files["index.html"] == "string" ? beforeSnap.files["index.html"] : "";
          const afterIndex = typeof afterSnap?.files["index.html"] == "string" ? afterSnap.files["index.html"] : "";
          const beforeThreads = beforeComments.ok && "threads" in beforeComments ? beforeComments.threads.length : -1;
          const afterThreads = afterComments.ok && "threads" in afterComments ? afterComments.threads.length : -1;
          observe("reach", "restarted-doc-intact");
          observe(`step:${i}`, {
            op: s.op,
            indexMatch: beforeIndex == afterIndex,
            afterText: afterIndex,
            readContainsIndex: text.includes(afterIndex.slice(0, 12)),
            versionsSurvived:
              (afterVersions?.versions.length ?? 0) >= (beforeVersions?.versions.length ?? 0) && (afterVersions?.versions.length ?? 0) >= 1,
            commentsSurvived: beforeThreads >= 0 && afterThreads == beforeThreads,
            commentThreads: afterThreads,
          });
        }
      }
    } finally {
      await stack.dispose();
    }
  },
};

function runModel(plan: History): Record<string, unknown> {
  const m: ModelState = {
    bobRole: "none",
    bobSignedOut: false,
    tokens: { ada: null, bob: null },
    docAContent: DOC_HTML_INIT,
    commentCount: 0,
  };
  const expected: Record<string, unknown> = {
    init_signin: {
      adaIn: { status: 302, hasShellCookie: true, hasMemberCookie: false },
      bobIn: { status: 302, hasShellCookie: true, hasMemberCookie: false },
    },
  };
  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    if (s.op == "open_pages") {
      if (s.user == "ada") {
        expected[`step:${i}`] = {
          op: s.op,
          user: "ada",
          viewStatus: 200,
          loaderStatus: 200,
          pfStatus: 200,
          zeroCookies: true,
          hasLegacyPass: false,
        };
      } else if (m.bobSignedOut) {
        expected[`step:${i}`] = { op: s.op, user: "bob", denied: true };
      } else if (m.bobRole == "none") {
        expected[`step:${i}`] = {
          op: s.op,
          user: "bob",
          viewStatus: 403,
          loaderStatus: 0,
          pfStatus: 0,
          zeroCookies: true,
          hasLegacyPass: false,
        };
      } else {
        expected[`step:${i}`] = {
          op: s.op,
          user: "bob",
          viewStatus: 200,
          loaderStatus: 200,
          pfStatus: 200,
          zeroCookies: true,
          hasLegacyPass: false,
        };
      }
    } else if (s.op == "pages_blocked") {
      expected[`step:${i}`] = {
        op: s.op,
        mode: s.mode,
        status: s.mode == "deleted_key_api" ? 404 : 403,
        zeroCookies: true,
      };
    } else if (s.op == "shell_comment") {
      if (s.user == "bob" && m.bobSignedOut) {
        expected[`step:${i}`] = { op: s.op, user: "bob", action: s.action, status: 401, ok: false };
      } else if (s.user == "ada" || m.bobRole == "editor") {
        if (s.action == "add") m.commentCount++;
        expected[`step:${i}`] = { op: s.op, user: s.user, action: s.action, status: 200, ok: true };
      } else {
        expected[`step:${i}`] = { op: s.op, user: s.user, action: s.action, status: 403, ok: false };
      }
    } else if (s.op == "share_bob") {
      if (s.role == "none") {
        m.bobRole = "none";
        expected[`step:${i}`] = { op: s.op, role: s.role, status: 200 };
      } else {
        m.bobRole = s.role;
        expected[`step:${i}`] = { op: s.op, role: s.role, status: 200 };
      }
    } else if (s.op == "bob_probe") {
      if (m.bobSignedOut) {
        expected[`step:${i}`] = { op: s.op, readStatus: 401, pfStatus: 401, writeStatus: 401, uploadStatus: 401 };
      } else if (m.bobRole == "none") {
        expected[`step:${i}`] = { op: s.op, readStatus: 403, pfStatus: 403, writeStatus: 403, uploadStatus: 403 };
      } else if (m.bobRole == "viewer") {
        expected[`step:${i}`] = { op: s.op, readStatus: 200, pfStatus: 200, writeStatus: 403, uploadStatus: 403 };
      } else {
        m.docAContent = "<p>bob-edit</p>";
        expected[`step:${i}`] = { op: s.op, readStatus: 200, pfStatus: 200, writeStatus: 200, uploadStatus: 200 };
      }
    } else if (s.op == "mint_token") {
      if (s.user == "bob" && m.bobSignedOut) {
        expected[`step:${i}`] = { op: s.op, user: "bob", scope: s.scope, status: 401, hasToken: false };
      } else if (s.user == "bob" && s.scope == "admin") {
        expected[`step:${i}`] = { op: s.op, user: "bob", scope: "admin", status: 400, hasToken: false };
      } else if (s.user == "bob" && s.scope == "document" && m.bobRole == "none") {
        expected[`step:${i}`] = { op: s.op, user: "bob", scope: "document", status: 400, hasToken: false };
      } else {
        m.tokens[s.user] = { active: true, scope: s.scope };
        expected[`step:${i}`] = { op: s.op, user: s.user, scope: s.scope, status: 200, hasToken: true };
      }
    } else if (s.op == "agent_call") {
      const tok = m.tokens[s.user];
      if (!tok) {
        expected[`step:${i}`] = { op: s.op, hasToken: false, status: 0, ok: false };
      } else if (!tok.active) {
        expected[`step:${i}`] = {
          op: s.op,
          user: s.user,
          via: s.via,
          action: s.action,
          hasToken: true,
          status: 401,
          ok: false,
          hostStatus: 401,
        };
      } else {
        const canAccessA = s.user == "ada" || m.bobRole != "none";
        const canEditA = s.user == "ada" || m.bobRole == "editor";
        const canReadB = s.user == "ada" && tok.scope != "document";
        const canAdmin = s.user == "ada" && tok.scope == "admin";
        const ok = s.action == "write_a" ? canEditA : s.action == "read_a" ? canAccessA : s.action == "read_b" ? canReadB : canAdmin;
        if (s.action == "write_a" && ok) m.docAContent = s.body;
        const hostStatus = canAccessA ? 200 : 403;
        expected[`step:${i}`] = {
          op: s.op,
          user: s.user,
          via: s.via,
          action: s.action,
          hasToken: true,
          ok,
          hostStatus,
        };
      }
    } else if (s.op == "revoke_token") {
      const tok = m.tokens[s.user];
      if (!tok) {
        expected[`step:${i}`] = { op: s.op, hadToken: false };
      } else {
        tok.active = false;
        expected[`step:${i}`] = { op: s.op, user: s.user, hadToken: true };
      }
    } else if (s.op == "bob_signs_out_elsewhere") {
      // Bob's browser sessions end. His role, his shares and his agent's grant stay.
      const already = m.bobSignedOut;
      m.bobSignedOut = true;
      expected[`step:${i}`] = {
        op: s.op,
        // The first request with the cookie from before: to the sign-in, the cookie ended. With no cookie: 401.
        bobShellStatus: already ? 401 : 302,
        clearedAny: !already,
      };
    } else if (s.op == "bob_sign_in") {
      // Nobody is banned: Bob signs in again, with the role he had.
      m.bobSignedOut = false;
      expected[`step:${i}`] = { op: s.op, status: 302, hasShellCookie: true, hasMemberCookie: false };
    } else if (s.op == "flush_restart") {
      expected[`step:${i}`] = {
        op: s.op,
        indexMatch: true,
        afterText: m.docAContent,
        readContainsIndex: true,
        versionsSurvived: true,
        commentsSurvived: true,
        commentThreads: m.commentCount,
      };
    }
  }
  return expected;
}

const byCheckpoint = (trace: readonly Observation[]) => new Map(trace.map((o) => [o.checkpoint, o.value]));

const checkTrace = (plan: History, trace: readonly Observation[], expected: Record<string, unknown>): Verdict => {
  const got = byCheckpoint(trace);
  const initV = differs("composition.gate-app-doc", "init_signin", got.get("init_signin"), expected.init_signin);
  if (initV) return initV;

  for (let i = 0; i < plan.length; i++) {
    const key = `step:${i}`;
    const actual = got.get(key) as Record<string, unknown> | undefined;
    const exp = expected[key] as Record<string, unknown> | undefined;
    if (!actual || !exp) return differs("composition.gate-app-doc", key, actual, exp, "missing step observation")!;
    if (exp.denied) {
      const ok = actual.viewStatus == 302 || actual.viewStatus == 401;
      if (!ok) return differs("composition.gate-app-doc", key, actual.viewStatus, "302 or 401", "signed-out user must not open viewer")!;
      continue;
    }
    if (plan[i]!.op == "bob_signs_out_elsewhere") {
      const v =
        differs("composition.gate-app-doc", key, actual.bobShellStatus, exp.bobShellStatus, "signed-out bob shell status mismatch") ??
        differs("composition.gate-app-doc", key, (actual.clearedCount as number) > 0, exp.clearedAny, "cookie clearing mismatch");
      if (v) return v;
      continue;
    }
    if (plan[i]!.op == "agent_call" && exp.hasToken) {
      const v =
        differs("composition.gate-app-doc", key, actual.ok, exp.ok, "agent call ok mismatch") ??
        differs("composition.gate-app-doc", key, actual.hostStatus, exp.hostStatus, "agent host probe status mismatch") ??
        (exp.status === 401 ? differs("composition.gate-app-doc", key, actual.status, 401, "revoked agent must get 401") : undefined);
      if (v) return v;
      continue;
    }
    const v = differs("composition.gate-app-doc", key, actual, exp);
    if (v) return v;
  }
  return pass;
};

const FULL_LIFECYCLE_HISTORY: History = [
  { op: "open_pages", user: "ada" },
  { op: "shell_comment", user: "ada", action: "add", text: "Shell note A" },
  { op: "shell_comment", user: "ada", action: "list", text: "Shell note A" },
  { op: "pages_blocked", mode: "direct_file" },
  { op: "pages_blocked", mode: "comments_api" },
  { op: "pages_blocked", mode: "read_api" },
  { op: "pages_blocked", mode: "deleted_key_api" },
  { op: "mint_token", user: "ada", scope: "documents" },
  { op: "share_bob", role: "viewer" },
  { op: "open_pages", user: "bob" },
  { op: "shell_comment", user: "bob", action: "add", text: "Shell note B" },
  { op: "bob_probe" },
  { op: "share_bob", role: "editor" },
  { op: "bob_probe" },
  { op: "share_bob", role: "none" },
  { op: "bob_probe" },
  { op: "agent_call", user: "ada", via: "mcp", action: "write_a", body: "<p>v2</p>" },
  { op: "flush_restart" },
];

const AGENT_AND_SIGN_OUT_HISTORY: History = [
  { op: "mint_token", user: "ada", scope: "document" },
  { op: "agent_call", user: "ada", via: "rest", action: "read_a", body: "<p>v1</p>" },
  { op: "agent_call", user: "ada", via: "rest", action: "read_b", body: "<p>v1</p>" },
  { op: "mint_token", user: "ada", scope: "admin" },
  { op: "agent_call", user: "ada", via: "mcp", action: "list_users", body: "<p>v1</p>" },
  { op: "revoke_token", user: "ada" },
  { op: "agent_call", user: "ada", via: "mcp", action: "read_a", body: "<p>v1</p>" },
  { op: "share_bob", role: "viewer" },
  { op: "open_pages", user: "bob" },
  { op: "mint_token", user: "bob", scope: "documents" },
  { op: "bob_signs_out_elsewhere" },
  { op: "bob_probe" },
  // His agent's grant is not his browser's session: it works on.
  { op: "agent_call", user: "bob", via: "rest", action: "read_a", body: "<p>v1</p>" },
  // Nobody is banned: Bob signs in again and has what his role and his share give.
  { op: "bob_sign_in" },
  { op: "bob_probe" },
  { op: "open_pages", user: "bob" },
  { op: "agent_call", user: "bob", via: "rest", action: "read_a", body: "<p>v1</p>" },
];

defineOracle<History, History, Record<string, unknown>>({
  id: "composition.gate-app-doc",
  law: {
    id: "composition.gate-app-doc",
    statement:
      "Gate, App, API/Documents, Directory, and DocumentHost agree on shell-only sign-in cookies (zero frame cookies), public parent-fetch loader + app-origin file enforcement, blocking direct pages-origin files/APIs, immediate share revocation on parent-fetch files, OAuth Bearer scopes/revocation, a person's sign-out reaching their other browsers (the session ends at once with the cookies cleared, the role, the shares and the agent's grant stay, and a new sign-in comes back in), and DO restart durability.",
    authority:
      "gate/core.ts + gate/mounts/web.ts + server/identity/mount.ts + server/app.ts + server/api.ts + server/documents/routes.ts + server/documents/pages-origin.ts + document/api/host.ts",
  },
  owns: [
    "gate/core.ts",
    "gate/mounts/web.ts",
    "server/identity/mount.ts",
    "server/app.ts",
    "server/api.ts",
    "server/documents/routes.ts",
    "server/documents/pages-origin.ts",
    "document/api/host.ts",
    "document/api/permissions.ts",
  ],
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    runs: 15,
    fixedSeeds: [101, 202],
    maxShrinks: 40,
    fixed: [
      {
        name: "full-lifecycle-pages-share-restart",
        history: FULL_LIFECYCLE_HISTORY,
        enters: [
          "parent-fetch-frame-loaded-zero-cookies",
          "shell-comment-added",
          "shell-comment-listed",
          "shell-comment-refused-403",
          "pages-direct-file-403",
          "pages-api-rejected",
          "deleted-key-endpoint-404",
          "token-minted-documents",
          "shared-viewer",
          "viewer-cannot-edit-or-upload",
          "shared-editor",
          "editor-can-edit-and-upload",
          "share-revoked",
          "revoked-parent-fetch-403",
          "mcp-agent-call-ok",
          "restarted-doc-intact",
        ],
      },
      {
        name: "agent-scopes-revoke-and-sign-out",
        history: AGENT_AND_SIGN_OUT_HISTORY,
        enters: [
          "token-minted-document",
          "rest-agent-call-ok",
          "token-minted-admin",
          "grant-revoked",
          "revoked-grant-401-both",
          "signed-out-user-sent-to-sign-in-cleared-cookies",
          "signed-out-user-parent-fetch-401",
          "signed-out-user-signs-in-again",
        ],
      },
    ],
  },
  states: [
    "parent-fetch-frame-loaded-zero-cookies",
    "shell-comment-added",
    "shell-comment-listed",
    "shell-comment-refused-403",
    "pages-direct-file-403",
    "pages-api-rejected",
    "deleted-key-endpoint-404",
    "shared-viewer",
    "shared-editor",
    "viewer-cannot-edit-or-upload",
    "editor-can-edit-and-upload",
    "share-revoked",
    "revoked-parent-fetch-403",
    "token-minted-documents",
    "token-minted-document",
    "token-minted-admin",
    "mcp-agent-call-ok",
    "rest-agent-call-ok",
    "grant-revoked",
    "revoked-grant-401-both",
    "signed-out-user-sent-to-sign-in-cleared-cookies",
    "signed-out-user-parent-fetch-401",
    "signed-out-user-signs-in-again",
    "restarted-doc-intact",
  ],
  model: (plan) => runModel(plan),
  targets: [realTarget],
  check: checkTrace,
  calibrations: [
    {
      name: "catches-revoked-user-parent-fetch-accepted",
      law: "composition.gate-app-doc",
      history: "full-lifecycle-pages-share-restart",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:15" ? { ...o, value: { ...(o.value as Record<string, unknown>), pfStatus: 200 } } : o)),
    },
    {
      name: "catches-revoked-grant-still-accepted",
      law: "composition.gate-app-doc",
      history: "agent-scopes-revoke-and-sign-out",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:6"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), status: 200, ok: true, hostStatus: 200 } }
            : o
        ),
    },
    {
      name: "catches-signed-out-session-still-accepted",
      law: "composition.gate-app-doc",
      history: "agent-scopes-revoke-and-sign-out",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:11" ? { ...o, value: { ...(o.value as Record<string, unknown>), readStatus: 200 } } : o)),
    },
    {
      name: "catches-a-sign-out-banning-the-next-sign-in",
      law: "composition.gate-app-doc",
      history: "agent-scopes-revoke-and-sign-out",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:14" ? { ...o, value: { ...(o.value as Record<string, unknown>), readStatus: 401 } } : o)),
    },
    {
      name: "catches-a-sign-out-ending-the-agent-grant",
      law: "composition.gate-app-doc",
      history: "agent-scopes-revoke-and-sign-out",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:12" ? { ...o, value: { ...(o.value as Record<string, unknown>), status: 401, ok: false } } : o
        ),
    },
    {
      name: "catches-lost-edits-after-restart",
      law: "composition.gate-app-doc",
      history: "full-lifecycle-pages-share-restart",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:17" ? { ...o, value: { ...(o.value as Record<string, unknown>), afterText: "lost" } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Zero Frame Credentials in Every Configuration (Gate <-> App <-> Documents)
// ============================================================================

const ZeroCredConfigSchema = Schema.Struct({
  signIn: Schema.Literals(["oauth-open", "sso-oidc", "sso-access"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
});
type ZeroCredConfig = typeof ZeroCredConfigSchema.Type;

defineOracle<ZeroCredConfig, ZeroCredConfig, typeof SPEC_ZERO_FRAME_CREDS>({
  id: "composition.zero-frame-credentials",
  owns: ["gate/core.ts", "server/documents/view.ts", "server/documents/routes.ts", "server/documents/pages-origin.ts"],
  law: {
    id: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
    statement:
      "In every configuration (open OAuth, SSO OIDC, SSO Access), a document's frame receives zero cookies (no member/__Host-vouch/nonce/__Host-erga-pass), zero ?erga-pass= or meta[name=erga-pass], zero /_edge/vouch or accept.* handoff, zero /api/key edit keys, and zero pages-origin WebSockets.",
    authority: "gate/core.ts; server/documents/view.ts; server/documents/routes.ts; server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(ZeroCredConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      { name: "open-oauth-zero-creds", enters: ["oauth-open"], build: () => ({ signIn: "oauth-open", docSuffix: 1 }) },
      { name: "sso-oidc-zero-creds", enters: ["sso-oidc"], build: () => ({ signIn: "sso-oidc", docSuffix: 2 }) },
      { name: "sso-access-zero-creds", enters: ["sso-access"], build: () => ({ signIn: "sso-access", docSuffix: 3 }) },
    ],
  },
  states: ["oauth-open", "sso-oidc", "sso-access"],
  reached: (plan) => [plan.signIn],
  determinism: true,
  model: () => SPEC_ZERO_FRAME_CREDS,
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("creds", SPEC_ZERO_FRAME_CREDS);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg = planGateConfig({
          open: plan.signIn === "oauth-open",
          idp:
            plan.signIn === "sso-access"
              ? "access"
              : { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
        });
        const h = makeHttpsApp({ signInMode: plan.signIn === "oauth-open" ? "oauth" : "gate" });
        const ada = await h.seedUser("ada", { role: "admin" });
        const docId = `doczc${String(plan.docSuffix).padStart(3, "0")}`;
        await h.seedDoc("ada", docId, `doc-${plan.docSuffix}`);

        // 1. Check viewer HTML for ?erga-pass=, meta[name=erga-pass], or accept. preconnect
        const adaAuth = callerHeader({
          kind: "person",
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        });
        const viewRes = await h.callApp(
          new Request(`https://${APP_HOST}/ada/doc-${plan.docSuffix}`, {
            headers: { accept: "text/html", "sec-fetch-dest": "document", ...adaAuth },
          })
        );
        const viewHtml = await viewRes.text();
        const emitsPassInHtmlOrUrl = viewHtml.includes("erga-pass") || viewHtml.includes(`accept.${PAGES_DOMAIN}`);

        // 2. Check gate signedIn() & content host for frame/handoff cookies (member, __Host-vouch, nonce)
        let setsFrameCookie = false;
        let usesGateHandoff = false;
        if (plan.signIn !== "sso-access") {
          const stateCookie = await seal(port, PLAN_KEY, "i", { s: "st1", v: "v".repeat(44), x: "/", p: "sso", t: "" }, PLAN_NOW_S + 600);
          const si = await signedIn(
            planReq({ method: "GET", path: CALLBACK, query: { state: "st1", code: "ok" }, cookies: { "__Host-signin": [stateCookie] } }),
            cfg,
            port,
            { p: "sso", sub: ada.sub, email: "ada@example.com", name: "Ada" }
          );
          if (si.do === "respond" && si.cookies.some((c) => /(__Host-vouch|member|nonce)=/.test(c))) {
            setsFrameCookie = true;
          }
        }
        const contentAns = await gate(
          planReq({
            method: "GET",
            host: `${docId}-ada.${PAGES_DOMAIN}`,
            path: `/ada/doc-${plan.docSuffix}/index.html`,
            headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
          }),
          cfg,
          port
        );
        if (contentAns.do === "respond") {
          if (contentAns.cookies.length > 0) setsFrameCookie = true;
          if (contentAns.body.includes("/_edge/vouch") || contentAns.body.includes(`accept.${PAGES_DOMAIN}`)) {
            usesGateHandoff = true;
          }
        }

        // 3. Check POST /d/<id>/api/key (must NOT mint edit key)
        const keyRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/${docId}/api/key`, {
            method: "POST",
            headers: { ...adaAuth, origin: `https://${APP_HOST}` },
          })
        );
        const keyBody = await keyRes.text();
        const mintsEditKey = keyRes.status === 200 && keyBody.includes("key");

        // 4. Check pages-origin room socket route with ?key=
        const sockRes = await h.callApp(
          new Request(`https://${docId}-ada.${PAGES_DOMAIN}/d/${docId}/api/room?key=dummy`, {
            method: "GET",
            headers: { upgrade: "websocket", origin: `https://${docId}-ada.${PAGES_DOMAIN}` },
          })
        );
        const allowsPagesSocket = sockRes.status === 101 || (sockRes.status === 403 && (await sockRes.text()).includes("key has expired"));

        observe("creds", {
          setsFrameCookie,
          emitsPassInHtmlOrUrl,
          usesGateHandoff,
          mintsEditKey,
          allowsPagesSocket,
        });
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("COMPOSITION.ZERO_FRAME_CREDENTIALS", "creds", trace.find((o) => o.checkpoint === "creds")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-frame-cookie-regression",
      law: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
      history: "sso-oidc-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, setsFrameCookie: true } } : o)),
    },
    {
      name: "catches-edit-key-regression",
      law: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
      history: "open-oauth-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, mintsEditKey: true } } : o)),
    },
  ],
});
