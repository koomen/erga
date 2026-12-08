// End-to-end cross-boundary composition oracle: Gate -> App -> API/Documents -> Directory -> DocumentHost.
// Wires real gate() (gate/mounts/web.ts + gate/core.ts via server/identity/mount.ts), real app() (server/app.ts),
// real serverApi & documentRoutes, real Directory (bun:sqlite), and real DocumentHost (Room + Permissions +
// Uploads + Journal + FileStore + CommentTables) with zero boundary mocks.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass, type Observation, type OracleTarget, type Verdict } from "../index.ts";
import { CookieJar } from "../gate/harness.ts";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { SSO } from "../../../shared/sign-in.ts";
import {
  buildFullStack,
  cookieHeader,
  DOC_HTML_INIT,
  extractFrameUrl,
  realGateSignIn,
  sendWithJar,
  SHELL_HOST,
  SHELL_ORIGIN,
} from "./gate-stack.ts";

const StepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("fetch_key"), user: Schema.Literals(["ada", "bob"]) }),
  Schema.Struct({ op: Schema.Literal("open_pages"), user: Schema.Literals(["ada", "bob"]) }),
  Schema.Struct({
    op: Schema.Literal("pages_comment"),
    user: Schema.Literals(["ada", "bob"]),
    mode: Schema.Literals(["valid_key_list", "valid_key_add_blocked", "bad_key", "missing_key_with_bearer", "non_keyed_api"]),
    text: Schema.Literals(["Note one", "Note two"]),
  }),
  Schema.Struct({ op: Schema.Literal("shell_comment"), text: Schema.Literals(["Shell note A", "Shell note B"]) }),
  Schema.Struct({ op: Schema.Literal("share_bob"), role: Schema.Literals(["viewer", "editor", "none"]) }),
  Schema.Struct({ op: Schema.Literal("bob_probe") }),
  Schema.Struct({ op: Schema.Literal("bob_stale_pass") }),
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
  Schema.Struct({ op: Schema.Literal("remove_bob") }),
  Schema.Struct({ op: Schema.Literal("flush_restart") }),
]);

const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14));
type History = typeof HistorySchema.Type;

interface ModelState {
  bobRole: "none" | "viewer" | "editor";
  bobRemoved: boolean;
  bobHasPass: boolean;
  bobPassShares: number;
  sharesCounter: number;
  keys: { ada: boolean; bob: boolean };
  tokens: {
    ada: { active: boolean; scope: "documents" | "document" | "admin" } | null;
    bob: { active: boolean; scope: "documents" | "document" | "admin" } | null;
  };
  docAContent: string;
  commentCount: number;
  versionFloor: number;
}

const realTarget: OracleTarget<History> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const stack = buildFullStack();
    try {
      await stack.dir.config.set({ login: "ada", admin: true }, "parent_fetch_frames", false);
      // Seed real SSO accounts in Directory (ada = bootstrap admin, bob = write member).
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
        { role: "write" }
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

      // Track live credentials obtained across the real stack.
      const keys: { ada: string | null; bob: string | null } = { ada: null, bob: null };
      const tokens: {
        ada: { token: string; id: string; scope: "documents" | "document" | "admin" } | null;
        bob: { token: string; id: string; scope: "documents" | "document" | "admin" } | null;
      } = { ada: null, bob: null };
      let bobPagesCookie: string | null = null;
      let bobPagesFileUrl: string | null = null;

      for (let i = 0; i < plan.length; i++) {
        const s = plan[i]!;
        if (s.op == "fetch_key") {
          const res = await sendWithJar(stack.fetchThroughGate, jars[s.user], `/d/${docA.id}/api/key`, {
            method: "POST",
            headers: { Origin: SHELL_ORIGIN },
          });
          const body = res.ok ? ((await res.json()) as { key: string }) : null;
          if (body?.key) keys[s.user] = body.key;
          if (res.status == 200) observe("reach", "edit-key-fetched");
          observe(`step:${i}`, { op: s.op, user: s.user, status: res.status, gotKey: !!body?.key });
        } else if (s.op == "open_pages") {
          const viewRes = await sendWithJar(stack.fetchThroughGate, jars[s.user], docASlugPath, {
            headers: { "Sec-Fetch-Dest": "document" },
          });
          if (viewRes.status != 200) {
            observe(`step:${i}`, { op: s.op, user: s.user, viewStatus: viewRes.status, frameStatus: 0, gotPassCookie: false });
            continue;
          }
          const frameUrl = extractFrameUrl(await viewRes.text());
          if (!frameUrl) {
            observe(`step:${i}`, { op: s.op, user: s.user, viewStatus: viewRes.status, frameStatus: 0, gotPassCookie: false });
            continue;
          }
          const frameRes = await sendWithJar(stack.fetchThroughGate, jars[s.user], frameUrl, {
            headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Site": "same-site" },
          });
          const setCookies = frameRes.headers.getSetCookie();
          const passRaw = setCookies.find((c) => c.startsWith("__Host-erga-pass="));
          if (s.user == "bob" && passRaw) {
            bobPagesCookie = passRaw.split(";")[0]!;
            const clean = new URL(frameUrl);
            clean.searchParams.delete("erga-pass");
            bobPagesFileUrl = clean.toString();
          }
          if (frameRes.status == 200 && passRaw) observe("reach", "pages-pass-bootstrapped");
          observe(`step:${i}`, {
            op: s.op,
            user: s.user,
            viewStatus: viewRes.status,
            frameStatus: frameRes.status,
            gotPassCookie: !!passRaw,
          });
        } else if (s.op == "shell_comment") {
          const res = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/comment", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ document: docA.id, action: "add", page: "index.html", text: s.text }),
          });
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
          if (res.status == 200 && body.ok) observe("reach", "shell-comment-added");
          observe(`step:${i}`, { op: s.op, status: res.status, ok: !!body.ok });
        } else if (s.op == "pages_comment") {
          const key = keys[s.user];
          const bearer = tokens[s.user]?.token ?? tokens.ada?.token ?? null;
          if (s.mode == "non_keyed_api") {
            const url = `${pageOriginA}/api/tools/read`;
            const res = await sendWithJar(stack.fetchThroughGate, jars[s.user], url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: pageOriginA,
                ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
              },
              body: JSON.stringify({ document: docA.id, path: "index.html" }),
            });
            if (res.status == 404) observe("reach", "pages-non-keyed-rejected");
            observe(`step:${i}`, { op: s.op, mode: s.mode, user: s.user, status: res.status });
          } else {
            const isList = s.mode == "valid_key_list" || s.mode == "bad_key" || s.mode == "missing_key_with_bearer";
            const qKey =
              s.mode == "valid_key_list" || s.mode == "valid_key_add_blocked"
                ? key
                : s.mode == "bad_key"
                  ? "invalid.key.value"
                  : s.mode == "missing_key_with_bearer"
                    ? ""
                    : null;
            const opPath = isList ? "/api/tools/comments" : "/api/tools/comment";
            const url =
              s.mode == "missing_key_with_bearer"
                ? `${pageOriginA}${opPath}?key=`
                : qKey != null
                  ? `${pageOriginA}${opPath}?doc=${docA.id}&key=${encodeURIComponent(qKey)}`
                  : `${pageOriginA}${opPath}?doc=${docA.id}`;
            const res = await sendWithJar(stack.fetchThroughGate, jars[s.user], url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: pageOriginA,
                ...(s.mode == "missing_key_with_bearer" && bearer ? { Authorization: `Bearer ${bearer}` } : {}),
              },
              body: JSON.stringify(isList ? {} : { action: "add", page: "index.html", text: s.text }),
            });
            const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
            if (s.mode == "valid_key_list" && res.status == 200 && body.ok) observe("reach", "pages-keyed-comment-ok");
            if (s.mode == "valid_key_add_blocked" && res.status == 403) observe("reach", "pages-keyed-add-refused-403");
            if (s.mode == "missing_key_with_bearer" && res.status == 401) observe("reach", "pages-bearer-ignored-401");
            observe(`step:${i}`, { op: s.op, mode: s.mode, user: s.user, status: res.status, ok: !!body.ok });
          }
        } else if (s.op == "share_bob") {
          const res = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/share_document", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ document: docA.id, login: "bob", role: s.role }),
          });
          const shares = await stack.slotOf(docA.id).storage.get<number>("shares");
          if (s.role == "viewer") observe("reach", "shared-viewer");
          if (s.role == "editor") observe("reach", "shared-editor");
          if (s.role == "none" && (shares ?? 0) > 0) observe("reach", "share-revoked-counter-bumped");
          observe(`step:${i}`, { op: s.op, role: s.role, status: res.status, shares: shares ?? 0 });
        } else if (s.op == "bob_probe") {
          const readRes = await sendWithJar(stack.fetchThroughGate, jars.bob, `/d/${docA.id}/api/doc`);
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
          if (readRes.status == 200 && writeRes.status == 403 && uploadRes.status == 403) observe("reach", "viewer-cannot-edit-or-upload");
          if (readRes.status == 200 && writeRes.status == 200 && uploadRes.status == 200) observe("reach", "editor-can-edit-and-upload");
          observe(`step:${i}`, {
            op: s.op,
            readStatus: readRes.status,
            writeStatus: writeRes.status,
            uploadStatus: uploadRes.status,
          });
        } else if (s.op == "bob_stale_pass") {
          if (!bobPagesCookie || !bobPagesFileUrl) {
            observe(`step:${i}`, { op: s.op, hasPass: false, status: 0 });
            continue;
          }
          // Send bob's member cookie + previously minted __Host-erga-pass cookie to pages origin.
          const member = cookieHeader(jars.bob, bobPagesFileUrl);
          const cookie = member ? `${member}; ${bobPagesCookie}` : bobPagesCookie;
          const res = await stack.fetchThroughGate(bobPagesFileUrl, {
            headers: {
              Cookie: cookie,
              "Sec-Fetch-Dest": "iframe",
              "Sec-Fetch-Site": "same-site",
            },
          });
          if (res.status == 403) observe("reach", "stale-pass-rejected-403");
          if (res.status == 401) observe("reach", "removed-user-pages-401");
          observe(`step:${i}`, { op: s.op, hasPass: true, status: res.status });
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
          // Also probe DocumentHost directly with the same Bearer token on /d/<id>/api/doc.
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
        } else if (s.op == "remove_bob") {
          const res = await sendWithJar(stack.fetchThroughGate, jars.ada, "/api/tools/set_user", {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: SHELL_ORIGIN },
            body: JSON.stringify({ action: "remove", login: "bob" }),
          });
          // Immediately probe shell with bob's existing cookie before clearing jar.
          const probe = await stack.fetchThroughGate(`${SHELL_ORIGIN}/documents`, {
            headers: { Cookie: cookieHeader(jars.bob, `${SHELL_ORIGIN}/documents`) },
          });
          const cleared = probe.headers.getSetCookie().filter((c) => /Max-Age=0/i.test(c));
          jars.bob.apply(SHELL_HOST, probe.headers.getSetCookie());
          if (probe.status == 401 && cleared.length > 0) observe("reach", "removed-user-401-cleared-cookies");
          observe(`step:${i}`, {
            op: s.op,
            removeStatus: res.status,
            bobShellStatus: probe.status,
            clearedCount: cleared.length,
          });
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
    bobRemoved: false,
    bobHasPass: false,
    bobPassShares: 0,
    sharesCounter: 0,
    keys: { ada: false, bob: false },
    tokens: { ada: null, bob: null },
    docAContent: DOC_HTML_INIT,
    commentCount: 0,
    versionFloor: 1,
  };
  const expected: Record<string, unknown> = {
    init_signin: {
      adaIn: { status: 302, hasShellCookie: true, hasMemberCookie: true },
      bobIn: { status: 302, hasShellCookie: true, hasMemberCookie: true },
    },
  };
  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    if (s.op == "fetch_key") {
      if (s.user == "ada") {
        m.keys.ada = true;
        expected[`step:${i}`] = { op: s.op, user: "ada", status: 200, gotKey: true };
      } else if (m.bobRemoved) {
        expected[`step:${i}`] = { op: s.op, user: "bob", status: 401, gotKey: false };
      } else if (m.bobRole == "none") {
        expected[`step:${i}`] = { op: s.op, user: "bob", status: 403, gotKey: false };
      } else {
        m.keys.bob = true;
        expected[`step:${i}`] = { op: s.op, user: "bob", status: 200, gotKey: true };
      }
    } else if (s.op == "open_pages") {
      if (s.user == "ada") {
        expected[`step:${i}`] = { op: s.op, user: "ada", viewStatus: 200, frameStatus: 200, gotPassCookie: true };
      } else if (m.bobRemoved) {
        // Gate denies removed user (cookie was cleared on removal -> 302 to sign-in, or 401 if still had cookie).
        expected[`step:${i}`] = { op: s.op, user: "bob", denied: true };
      } else if (m.bobRole == "none") {
        expected[`step:${i}`] = { op: s.op, user: "bob", viewStatus: 403, frameStatus: 0, gotPassCookie: false };
      } else {
        m.bobHasPass = true;
        m.bobPassShares = m.sharesCounter;
        expected[`step:${i}`] = { op: s.op, user: "bob", viewStatus: 200, frameStatus: 200, gotPassCookie: true };
      }
    } else if (s.op == "shell_comment") {
      m.commentCount++;
      expected[`step:${i}`] = { op: s.op, status: 200, ok: true };
    } else if (s.op == "pages_comment") {
      if (s.user == "bob" && m.bobRemoved) {
        expected[`step:${i}`] = { op: s.op, mode: s.mode, user: "bob", status: 401 };
      } else if (s.mode == "non_keyed_api") {
        expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 404 };
      } else if (s.mode == "missing_key_with_bearer") {
        expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 401 };
      } else if (s.mode == "bad_key") {
        expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 403, ok: false };
      } else if (s.mode == "valid_key_add_blocked") {
        // Without a key -> 404 (not keyedOp); with a key -> fromPage refuses add (403).
        expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: m.keys[s.user] ? 403 : 404, ok: false };
      } else {
        // valid_key_list
        if (!m.keys[s.user]) {
          expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 404, ok: false };
        } else if (s.user == "ada" || m.bobRole == "editor") {
          expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 200, ok: true };
        } else {
          // viewer or none cannot read comments -> 403
          expected[`step:${i}`] = { op: s.op, mode: s.mode, user: s.user, status: 403, ok: false };
        }
      }
    } else if (s.op == "share_bob") {
      if (s.role == "none") {
        if (m.bobRole != "none") m.sharesCounter++;
        m.bobRole = "none";
        expected[`step:${i}`] = { op: s.op, role: s.role, status: 200, shares: m.sharesCounter };
      } else if (m.bobRemoved) {
        // Sharing with a removed user is refused by Directory (403/400) or leaves shares unchanged.
        expected[`step:${i}`] = { op: s.op, role: s.role, refused: true, shares: m.sharesCounter };
      } else {
        m.bobRole = s.role;
        expected[`step:${i}`] = { op: s.op, role: s.role, status: 200, shares: m.sharesCounter };
      }
    } else if (s.op == "bob_probe") {
      if (m.bobRemoved) {
        expected[`step:${i}`] = { op: s.op, readStatus: 401, writeStatus: 401, uploadStatus: 401 };
      } else if (m.bobRole == "none") {
        expected[`step:${i}`] = { op: s.op, readStatus: 403, writeStatus: 403, uploadStatus: 403 };
      } else if (m.bobRole == "viewer") {
        expected[`step:${i}`] = { op: s.op, readStatus: 200, writeStatus: 403, uploadStatus: 403 };
      } else {
        m.docAContent = "<p>bob-edit</p>";
        expected[`step:${i}`] = { op: s.op, readStatus: 200, writeStatus: 200, uploadStatus: 200 };
      }
    } else if (s.op == "bob_stale_pass") {
      if (!m.bobHasPass) {
        expected[`step:${i}`] = { op: s.op, hasPass: false, status: 0 };
      } else if (m.bobRemoved) {
        expected[`step:${i}`] = { op: s.op, hasPass: true, status: 401 };
      } else if (m.bobPassShares != m.sharesCounter) {
        expected[`step:${i}`] = { op: s.op, hasPass: true, status: 403 };
      } else {
        expected[`step:${i}`] = { op: s.op, hasPass: true, status: 200 };
      }
    } else if (s.op == "mint_token") {
      if (s.user == "bob" && m.bobRemoved) {
        expected[`step:${i}`] = { op: s.op, user: "bob", scope: s.scope, status: 401, hasToken: false };
      } else if (s.user == "bob" && s.scope == "admin") {
        // Non-admin cannot mint admin token -> ScopeError (400).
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
      } else if (!tok.active || (s.user == "bob" && m.bobRemoved)) {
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
    } else if (s.op == "remove_bob") {
      const already = m.bobRemoved;
      m.bobRemoved = true;
      expected[`step:${i}`] = {
        op: s.op,
        removeStatus: 200,
        bobShellStatus: 401,
        clearedAny: !already,
      };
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
      if (!ok) return differs("composition.gate-app-doc", key, actual.viewStatus, "302 or 401", "removed user must not open viewer")!;
      continue;
    }
    if (exp.refused) {
      const ok = actual.status != 200 && actual.shares == exp.shares;
      if (!ok) return differs("composition.gate-app-doc", key, actual, exp, "sharing with removed user must be refused")!;
      continue;
    }
    if (plan[i]!.op == "remove_bob") {
      const v =
        differs("composition.gate-app-doc", key, actual.removeStatus, exp.removeStatus, "remove_user status mismatch") ??
        differs("composition.gate-app-doc", key, actual.bobShellStatus, exp.bobShellStatus, "removed bob shell status mismatch") ??
        differs("composition.gate-app-doc", key, (actual.clearedCount as number) > 0, exp.clearedAny, "cookie clearing mismatch");
      if (v) return v;
      continue;
    }
    if (plan[i]!.op == "pages_comment" && (exp.status == 401 || exp.status == 404)) {
      const v = differs(
        "composition.gate-app-doc",
        key,
        actual.status,
        exp.status,
        "pages-origin invalid/missing/non-keyed status mismatch"
      );
      if (v) return v;
      continue;
    }
    if (plan[i]!.op == "agent_call" && exp.hasToken) {
      const v =
        differs("composition.gate-app-doc", key, actual.ok, exp.ok, "agent call ok mismatch") ??
        differs("composition.gate-app-doc", key, actual.hostStatus, exp.hostStatus, "agent host probe status mismatch") ??
        (exp.status === 401
          ? differs("composition.gate-app-doc", key, actual.status, 401, "revoked/removed agent must get 401")
          : undefined);
      if (v) return v;
      continue;
    }
    const v = differs("composition.gate-app-doc", key, actual, exp);
    if (v) return v;
  }
  return pass;
};

const FULL_LIFECYCLE_HISTORY: History = [
  { op: "fetch_key", user: "ada" },
  { op: "shell_comment", text: "Shell note A" },
  { op: "pages_comment", user: "ada", mode: "valid_key_list", text: "Note one" },
  { op: "pages_comment", user: "ada", mode: "valid_key_add_blocked", text: "Note one" },
  { op: "mint_token", user: "ada", scope: "documents" },
  { op: "pages_comment", user: "ada", mode: "missing_key_with_bearer", text: "Note two" },
  { op: "pages_comment", user: "ada", mode: "non_keyed_api", text: "Note two" },
  { op: "share_bob", role: "viewer" },
  { op: "open_pages", user: "bob" },
  { op: "bob_probe" },
  { op: "share_bob", role: "editor" },
  { op: "bob_probe" },
  { op: "share_bob", role: "none" },
  { op: "bob_stale_pass" },
  { op: "agent_call", user: "ada", via: "mcp", action: "write_a", body: "<p>v2</p>" },
  { op: "flush_restart" },
];

const AGENT_AND_REMOVAL_HISTORY: History = [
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
  { op: "remove_bob" },
  { op: "bob_stale_pass" },
  { op: "agent_call", user: "bob", via: "rest", action: "read_a", body: "<p>v1</p>" },
];

defineOracle<History, History, Record<string, unknown>>({
  id: "composition.gate-app-doc",
  law: {
    id: "composition.gate-app-doc",
    statement:
      "Gate, App, API/Documents, Directory, and DocumentHost agree on sign-in cookies, pages-origin edit keys, share-counter pass invalidation, OAuth Bearer scopes/revocation, user removal deny-list cookie clearing, and DO restart durability.",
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
          "edit-key-fetched",
          "shell-comment-added",
          "pages-keyed-comment-ok",
          "pages-keyed-add-refused-403",
          "token-minted-documents",
          "pages-bearer-ignored-401",
          "pages-non-keyed-rejected",
          "shared-viewer",
          "pages-pass-bootstrapped",
          "viewer-cannot-edit-or-upload",
          "shared-editor",
          "editor-can-edit-and-upload",
          "share-revoked-counter-bumped",
          "stale-pass-rejected-403",
          "mcp-agent-call-ok",
          "restarted-doc-intact",
        ],
      },
      {
        name: "agent-scopes-revoke-and-remove-user",
        history: AGENT_AND_REMOVAL_HISTORY,
        enters: [
          "token-minted-document",
          "rest-agent-call-ok",
          "token-minted-admin",
          "grant-revoked",
          "revoked-grant-401-both",
          "removed-user-401-cleared-cookies",
          "removed-user-pages-401",
        ],
      },
    ],
  },
  states: [
    "edit-key-fetched",
    "shell-comment-added",
    "pages-pass-bootstrapped",
    "pages-keyed-comment-ok",
    "pages-keyed-add-refused-403",
    "pages-bearer-ignored-401",
    "pages-non-keyed-rejected",
    "shared-viewer",
    "shared-editor",
    "viewer-cannot-edit-or-upload",
    "editor-can-edit-and-upload",
    "share-revoked-counter-bumped",
    "stale-pass-rejected-403",
    "token-minted-documents",
    "token-minted-document",
    "token-minted-admin",
    "mcp-agent-call-ok",
    "rest-agent-call-ok",
    "grant-revoked",
    "revoked-grant-401-both",
    "removed-user-401-cleared-cookies",
    "removed-user-pages-401",
    "restarted-doc-intact",
  ],
  model: (plan) => runModel(plan),
  targets: [realTarget],
  check: checkTrace,
  calibrations: [
    {
      name: "catches-stale-pass-accepted-after-revoke",
      law: "composition.gate-app-doc",
      history: "full-lifecycle-pages-share-restart",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:13" ? { ...o, value: { op: "bob_stale_pass", hasPass: true, status: 200 } } : o)),
    },
    {
      name: "catches-revoked-grant-still-accepted",
      law: "composition.gate-app-doc",
      history: "agent-scopes-revoke-and-remove-user",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:6"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), status: 200, ok: true, hostStatus: 200 } }
            : o
        ),
    },
    {
      name: "catches-lost-edits-after-restart",
      law: "composition.gate-app-doc",
      history: "full-lifecycle-pages-share-restart",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:15" ? { ...o, value: { ...(o.value as Record<string, unknown>), afterText: "lost" } } : o)),
    },
  ],
  determinism: true,
});
