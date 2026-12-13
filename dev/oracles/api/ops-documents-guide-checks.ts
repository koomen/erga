// The guide, whoami and the documents' list: deep checks of server/operations/documents.ts, wired into
// ops-docs-files-laws.ts with ops-documents-checks.ts.

import * as Effect from "effect/Effect";
import { guideFor, guideForToolCall } from "../../../server/operations/documents.ts";
import { runOperation, type Caller } from "../../../server/operations/operation.ts";
import guide from "../../../templates/AGENTS.md" with { type: "text" };
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";
import { askText, assert, docOp, safe } from "./ops-documents-checks.ts";

export async function runDocumentsGuideWhoamiListChecks(): Promise<void> {
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc1 = (await s.dir.add({ id: "d1111111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
    await s.dir.add({ id: "d2222222", owner: "ada", title: "Two", slug: "two", created: 2000 });
    await s.dir.add({ id: "d3333333", owner: "bob", title: "Three", slug: "three", created: 3000 });

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: s.platform };

    // 1. guideFor / skill: unlocked admin, locked admin (accessMode vs non-access), onlyDoc, origin/no-origin, gated repo, topic guides
    const gAdmin = (await runOperation(docOp("skill"), {}, ada)) as string;
    assert(
      gAdmin.includes(`## Remote MCP (${ROOT})`) &&
        gAdmin.includes("Acting as Ada (ada) — admin power.") &&
        gAdmin.includes("Pass `op` explicitly") &&
        gAdmin.includes("target documents with `document`") &&
        gAdmin.includes("curl -fsSL") &&
        gAdmin.includes("# Erga documents"),
      "guideFor admin unlocked"
    );
    assert(!gAdmin.includes(guide.trim()), "wide remote MCP manual omits unconditional text-editor rules");
    assert(!gAdmin.includes("without admin power") && !gAdmin.includes("document token"), "guideFor admin omits locked/onlyDoc");

    const topicPageApi = (await runOperation(docOp("skill"), { topic: "page-api" }, ada)) as string;
    const topicSteps = (await runOperation(docOp("skill"), { topic: "steps" }, ada)) as string;
    const topicLlm = (await runOperation(docOp("skill"), { topic: "llm-api" }, ada)) as string;
    assert(
      topicPageApi.includes("ergaEditor.call") &&
        topicPageApi.includes("# Custom page APIs") &&
        topicSteps.includes("/erga/steps.js") &&
        topicLlm.includes("window.ergaLLM"),
      "skill(topic=page-api|steps|llm-api) returns extension guides"
    );

    // Embedded sub-page in `document` (/ada/canvas/notes.html) and `onlyDoc` sub-page fallback both resolve sub-page text-editor mode!
    const canvasMade = (await runOperation(docOp("create_document"), { template: "canvas", title: "Board" }, ada)) as {
      id: string;
      address: string;
    };
    await runOperation(
      docOp("write"),
      { document: canvasMade.id, path: "notes.html", content: "<!doctype html><h1>Notes</h1><p>Hi</p>" },
      ada
    );
    const subSeen = new Set<string>();
    const subInjected = await guideForToolCall({
      op: "read",
      args: { document: `${canvasMade.address}/notes.html?edit` },
      result: [{ type: "text", text: "ok" }],
      caller: ada,
      seenFor: () => subSeen,
    });
    assert(
      !!subInjected?.text.includes("# Erga text editor") && !!subInjected?.text.includes("# Template: Canvas"),
      "guideForToolCall splits embedded sub-page path from document ref"
    );
    const onlyDocSeen = new Set<string>(["template:canvas"]);
    const onlyDocSub = await guideForToolCall({
      op: "read",
      args: { path: "notes.html" },
      result: [{ type: "text", text: "ok" }],
      caller: { ...ada, who: { login: "ada", onlyDoc: canvasMade.id } },
      seenFor: () => onlyDocSeen,
    });
    assert(
      !!onlyDocSub?.text.includes("# Erga text editor") && !onlyDocSub?.text.includes("# Template: Canvas"),
      "guideForToolCall injects text-editor guide for onlyDoc token touching a text-editor sub-page"
    );
    await s.dir.remove(canvasMade.id);

    const gNoOrigin = await guideFor({
      ...bob,
      name: undefined,
      origin: undefined,
      platform: undefined,
      who: { login: "bob", onlyDoc: doc1.id },
    });
    assert(
      gNoOrigin.includes(`Acting as bob (bob) — document token for id ${doc1.id}, shares only by name.`) &&
        !gNoOrigin.includes("— admin power") &&
        !gNoOrigin.includes("without admin power") &&
        !gNoOrigin.includes("Documents only access") &&
        !gNoOrigin.includes("curl -fsSL") &&
        gNoOrigin.split(guide.trim()).length === 2,
      "guideFor non-admin no origin + no platform + onlyDoc includes document text-editor guide once"
    );

    const gLockedOauth = await guideFor({ ...ada, who: { login: "ada", admin: false } });
    assert(
      gLockedOauth.includes("Connect an agent on an admin page") && !gLockedOauth.includes("— admin power"),
      "guideFor admin locked oauth"
    );

    const accessPlat = {
      ...s.platform,
      signIn: { mode: "gate" as const, at: "inside" as const, sso: { idp: "access" as const } },
    } as unknown as Caller["platform"];
    let repoCalls = 0;
    const repoDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      deploys: Object.assign(Object.create(Object.getPrototypeOf(s.dir.deploys)), s.dir.deploys, {
        repo: async () => {
          repoCalls++;
          return "github.com/example/erga";
        },
      }),
    });
    // Without origin, deploys.repo() is NOT called even on gated server
    await guideFor({ ...ada, origin: undefined, dir: repoDir, platform: accessPlat });
    assert(repoCalls === 0, "guideFor skips deploys.repo without origin");

    const gLockedAccess = await guideFor({ ...ada, dir: repoDir, platform: accessPlat, who: { login: "ada", admin: false } });
    assert(
      gLockedAccess.includes("Documents only access") && gLockedAccess.includes("github.com/example/erga"),
      "guideFor admin locked accessMode + gated repo"
    );
    // Gated with repo=null falls back to /bridge/install.sh
    const nullRepoDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      deploys: Object.assign(Object.create(Object.getPrototypeOf(s.dir.deploys)), s.dir.deploys, {
        repo: async () => null,
      }),
    });
    const gNullRepo = await guideFor({ ...ada, dir: nullRepoDir, platform: accessPlat });
    assert(gNullRepo.includes(`${ROOT}/bridge/install.sh`), "guideFor gated repo=null falls back to server installUrl");

    // 2. whoami: name/origin/via/token/yours/docId/offset/moreTokens/onlyDoc/unreadable personKeys
    const g1 = await Effect.runPromise(
      s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok1", { scope: "documents" })
    );
    const g2 = await Effect.runPromise(
      s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok2", {
        scope: "document",
        docId: doc1.id,
      })
    );
    const g3 = await Effect.runPromise(
      s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok3", { scope: "documents" })
    );

    const keyDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      personKeys: {
        list: async () => [
          { name: "anthropic", label: "Anthropic", set: true, last4: "9999", updated: 1000, unreadable: true },
          { name: "openai", label: "OpenAI", set: false, last4: null, updated: null, unreadable: false },
        ],
        clear: (_w: unknown, name: string) => Effect.sync(() => ({ name, label: "Anthropic" })),
      },
    });
    const wFull = (await runOperation(
      docOp("whoami"),
      { limit: 2, offset: 1 },
      {
        ...ada,
        dir: keyDir,
        who: { login: "ada", admin: true, via: "mcp" },
        token: {
          id: g2.id,
          label: "Tok2",
          scope: "document",
          docId: doc1.id,
          expires: 9_000_000_000_000,
          created: 1,
          lastUsed: null,
          login: "ada",
        },
      }
    )) as {
      name?: string;
      server?: string;
      via?: string;
      token?: { id: string; document?: string };
      tokens?: { id: string; document?: string; yours?: boolean }[];
      moreTokens?: number;
      apiKeys?: { name: string; unreadable?: string }[];
    };
    assert(wFull.name === "Ada" && wFull.server === ROOT && wFull.via === "mcp", "whoami name/server/via");
    assert(wFull.token?.id === g2.id && wFull.token.document === doc1.id, "whoami token with docId");
    assert(wFull.moreTokens === 0, `expected moreTokens 0 with total 3, offset 1, limit 2; got ${wFull.moreTokens}`);
    const tokYours = wFull.tokens!.find((t) => t.id === g2.id);
    const tokOther = wFull.tokens!.find((t) => t.id !== g2.id);
    assert(
      tokYours?.yours === true && tokYours.document === doc1.id && !("yours" in tokOther!) && !("document" in tokOther!),
      "whoami tokens yours & docId"
    );
    assert(
      String(wFull.apiKeys![0]!.unreadable).includes("Settings, Agent") && !("unreadable" in wFull.apiKeys![1]!),
      "whoami apiKeys unreadable toggle"
    );

    // whoami with token whose docId is null omits token.document
    const wTokNoDoc = (await runOperation(
      docOp("whoami"),
      {},
      {
        ...ada,
        token: {
          id: g1.id,
          label: "Tok1",
          scope: "documents",
          docId: null,
          expires: 9_000_000_000_000,
          created: 1,
          lastUsed: null,
          login: "ada",
        },
      }
    )) as { token?: Record<string, unknown> };
    assert(wTokNoDoc.token?.id === g1.id && !("document" in wTokNoDoc.token), "whoami token omits document when docId is null");

    // whoami without name/origin/via/token + with onlyDoc (narrow)
    const wNarrow = (await runOperation(
      docOp("whoami"),
      {},
      { ...ada, name: undefined, origin: undefined, who: { login: "ada", onlyDoc: doc1.id } }
    )) as Record<string, unknown>;
    assert(!("name" in wNarrow) && !("server" in wNarrow) && !("via" in wNarrow) && !("token" in wNarrow), "whoami omits absent fields");
    assert(!("tokens" in wNarrow) && !("apiKeys" in wNarrow) && !("pages" in wNarrow), "whoami onlyDoc omits wide fields");

    // 3. list_documents: all non-admin exact 403, all admin moreDocuments, scratch/archived/documents views, url/expires/onDisk/here
    const allNon = await safe(() => runOperation(docOp("list_documents"), { all: true }, bob));
    assert(
      !allNon.ok && allNon.status === 403 && allNon.message === "Only an admin with admin power can list everyone's documents (all).",
      "list_documents all non-admin exact 403"
    );
    const allLim = (await runOperation(docOp("list_documents"), { all: true, limit: 1 }, ada)) as {
      documents: unknown[];
      moreDocuments: number;
    };
    assert(allLim.documents.length === 1 && allLim.moreDocuments === 2, "list_documents all moreDocuments");

    const seenViews: string[] = [];
    const listPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        list: async (_login: string, opts: { view: string }) => {
          seenViews.push(opts.view);
          return [
            { id: doc1.id, title: "One", owner: "ada", slug: "one", role: "owner", modified: 1000, expires: 5000, path: "/tmp/one" },
            { id: "d2222222", title: "Two", owner: "ada", slug: "two", role: "owner", modified: 2000, expires: null, path: null },
          ];
        },
      },
    } as unknown as Caller["platform"];
    const lDocs = (await runOperation(docOp("list_documents"), {}, { ...ada, platform: listPlat, here: doc1.id })) as {
      documents: Record<string, unknown>[];
    };
    assert(seenViews.at(-1) === "documents", "list_documents default view=documents");
    assert(
      lDocs.documents[0]!.url === `${ROOT}/ada/one` &&
        typeof lDocs.documents[0]!.expires === "string" &&
        lDocs.documents[0]!.onDisk === "/tmp/one" &&
        lDocs.documents[0]!.here === true,
      "list_documents fields present"
    );
    assert(
      !("expires" in lDocs.documents[1]!) && !("onDisk" in lDocs.documents[1]!) && !("here" in lDocs.documents[1]!),
      "list_documents fields omitted"
    );

    const lNoOrig = (await runOperation(docOp("list_documents"), { scratch: true }, { ...ada, origin: undefined, platform: listPlat })) as {
      documents: Record<string, unknown>[];
    };
    assert(seenViews.at(-1) === "scratch" && !("url" in lNoOrig.documents[0]!), "list_documents scratch view & no origin");
    await runOperation(docOp("list_documents"), { archived: true }, { ...ada, platform: listPlat });
    assert(seenViews.at(-1) === "archived", "list_documents archived view");

    // 4. archive / unarchive & revoke (asks + api_key + valid token)
    const arch = (await runOperation(docOp("archive_document"), { document: doc1.id }, ada)) as { archived: { id: string } };
    const unarch = (await runOperation(docOp("unarchive_document"), { document: doc1.id }, ada)) as { unarchived: { id: string } };
    assert(arch.archived.id === doc1.id && unarch.unarchived.id === doc1.id, "archive/unarchive");

    const revOp = docOp("revoke");
    assert(askText(revOp, { api_key: "anthropic" }) === "Remove your anthropic API key", "revoke asks api_key");
    assert(askText(revOp, { token: "t1" }) === "Revoke the token t1", "revoke asks token");
    const revNeither = await safe(() => runOperation(revOp, {}, ada));
    assert(
      !revNeither.ok && revNeither.message === "Give a token's id (token) or a provider (api_key): one of them.",
      "revoke neither exact 400"
    );
    const revKey = (await runOperation(revOp, { api_key: "anthropic" }, { ...ada, dir: keyDir })) as { removed: string; label: string };
    assert(revKey.removed === "anthropic" && revKey.label === "Anthropic", "revoke api_key");
    const revTok = (await runOperation(revOp, { token: g1.id }, ada)) as { revoked: string };
    assert(revTok.revoked === g1.id, "revoke token succeeds");
    void g3;
  } finally {
    await disposeServer(s);
  }
}
