// The operations on documents as wholes: who you are (your tokens, keys and Erga's pages too), the documents list
// (/documents: list, make, delete; an admin's search of everyone's), sharing (the Share dialogs of the list and the editor,
// and its Document LLM API), writing files into one, and revoking a token or a key. What a person does inside one
// document (its name, pages, files and versions) is editor.ts's; its text is edited over the room's socket, and by the
// document tools (document/api/operations.ts), which agents/tools.ts offers for any document.

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Base64 } from "effect/encoding";
import {
  ADMIN_OFF,
  type DocRow,
  type Grant,
  ID,
  isPerson,
  LINK,
  modelOff,
  noShare,
  organizationOf,
  type PageLlmWho,
  shareLogin,
} from "../directory/index.ts";
import { folderSlug, forgetAddress, forgetDecisions, makeDoc, pdfFilename, resolveExportPage, startingFiles } from "../documents/index.ts";
import { GUIDE_BUNDLE, TEMPLATES, templateById } from "../pages/index.ts";
import type { FileData } from "../../document/life/document.ts";
import { cleanRel } from "../../document/model/pages.ts";
import { describeUnapplied } from "../../document/model/merge.ts";
import { DOCUMENT_TOOL_SPECS } from "../../contracts/tools/index.ts";
import type { Platform } from "../platform.ts";
import {
  actOf,
  byContract,
  legacy,
  type Caller,
  described,
  findDocument,
  findWithRole,
  isSharedDocument,
  iso,
  namedDocument,
  OperationError,
  pageLimit,
  platformOf,
  runInDocument,
  said,
} from "./operation.ts";
import { sitePages } from "./pages.ts";
import { addressOf } from "../../document/model/names.ts";
import { WAIT_MINUTES } from "../../document/api/waits.ts";
import { bridgeInstallUrl } from "../../shared/bridge-install.ts";
import {
  DOCUMENT_CORE,
  formatDocumentGuides,
  formatRemoteMcpChannel,
  SKILL_TOPICS,
  topicGuide,
  type SkillTopic,
} from "../../shared/instructions.ts";
import { pageUsesTextEditor, resolvePageKind, type ResolvedPageKind } from "../../shared/page-editor.ts";
import { DEFAULT_PAGE_LLM_MODEL, isModelChoice, MODELS, pageLlmChoices, PROVIDERS, type ModelChoice } from "../../shared/models.ts";
import { githubRepo } from "../../shared/release-run.ts";
import { isAccessMode, pastedTokensOn } from "../identity/index.ts";

const decodeText = (file: FileData | undefined): string | null =>
  typeof file == "string" ? file : file instanceof Uint8Array ? new TextDecoder().decode(file) : null;

/**
 * Resolves the effective template and text-editor mode for a document (optionally on a specific sub-page).
 * Verifies stored `starterTemplate` against `index.html`, fingerprints older/uploaded docs, and checks target sub-pages.
 */
export async function resolveDocumentGuide(
  platform: Platform | undefined,
  doc: { id: string; owner: string; starterTemplate?: string | null } | null,
  pagePath?: string | null
): Promise<ResolvedPageKind> {
  if (!doc) return { template: null, textEditor: true };
  const snap = await platform?.docs?.snapshot?.(doc).catch(() => null);
  const indexHtml = snap ? decodeText(snap.files[snap.index]) : null;
  const base = resolvePageKind(doc.starterTemplate, indexHtml);
  if (snap && pagePath && /\.html?$/i.test(pagePath) && pagePath != snap.index) {
    const subHtml = decodeText(snap.files[pagePath]);
    if (subHtml != null) return { template: base.template, textEditor: pageUsesTextEditor(subHtml) };
  }
  return base;
}

/** Tool ops that touch a document's content or structure and trigger first-touch guide delivery. */
const GUIDE_TOUCH_OPS: ReadonlySet<string> = new Set(["create_document", "ls", "read", "edit", "write", "document_api", "call_edit"]);

/** Splits `/owner/slug/sub/page.html` into `{ docRef, pagePath }` when `path` was embedded in `document`. */
function splitDocAndPage(ref: string, explicitPath: unknown): { docRef: string; pagePath: string | null } {
  const pathStr = typeof explicitPath == "string" && !/[*?{]/.test(explicitPath) ? explicitPath.trim() : null;
  if (pathStr) return { docRef: ref, pagePath: /\.html?$/i.test(pathStr) ? pathStr : null };
  let at = ref.trim();
  try {
    if (/^https?:\/\//i.test(at)) at = new URL(at).pathname;
  } catch {
    /* not a URL */
  }
  const clean = at.split(/[?#]/)[0] ?? at;
  const parts = clean.split("/").filter(Boolean);
  const cut = parts[0] == "_home" ? 1 : 2;
  if (parts.length <= cut) return { docRef: ref, pagePath: null };
  try {
    const sub = parts
      .slice(cut)
      .map((s) => decodeURIComponent(s))
      .join("/");
    return { docRef: `/${parts.slice(0, cut).join("/")}`, pagePath: /\.html?$/i.test(sub) ? sub : null };
  } catch {
    return { docRef: ref, pagePath: null };
  }
}

/**
 * Resolves any unseen instruction layers (optional Document core + Text-editor + Template guide) to attach
 * to a document-touching tool result. Used by built-in sessions (agents/person/sessions.ts) and Remote MCP (server/api.ts).
 */
export async function guideForToolCall(opts: {
  op: string;
  args: Record<string, unknown>;
  result: unknown;
  caller: Caller;
  seenFor: (docId: string) => Set<string>;
  includeCore?: boolean;
}): Promise<{ readonly docId: string; readonly text: string } | null> {
  const { op, args, result, caller, seenFor, includeCore = false } = opts;
  if (!GUIDE_TOUCH_OPS.has(op)) return null;
  const rawRef =
    op == "create_document"
      ? result && typeof result == "object" && "id" in result && typeof (result as { id?: unknown }).id == "string"
        ? (result as { id: string }).id
        : null
      : typeof args.document == "string" && args.document.trim()
        ? args.document.trim()
        : (caller.here ?? caller.who.onlyDoc ?? null);
  if (!rawRef || isSharedDocument(rawRef)) return null;
  const { docRef, pagePath } = splitDocAndPage(rawRef, args.path);
  const doc = await Effect.runPromise(findDocument(caller, docRef, "open")).catch(() => null);
  if (!doc) return null;
  const seen = seenFor(doc.id);
  const kind = await resolveDocumentGuide(caller.platform, doc, pagePath);
  const parts: string[] = [];
  if (includeCore && !seen.has("core")) {
    parts.push(DOCUMENT_CORE);
    seen.add("core");
  }
  const { text, keys } = formatDocumentGuides(kind, GUIDE_BUNDLE, seen);
  for (const k of keys) seen.add(k);
  if (text) parts.push(text);
  if (!parts.length) return null;
  return { docId: doc.id, text: parts.join("\n\n") };
}

/**
 * Erga's manual for an outside Remote MCP agent: Remote MCP channel + Document core, plus the document's resolved
 * template and text-editor notes when scoped to one document (`onlyDoc`). Wide tokens receive per-document notes
 * automatically on their first tool call touching each document (server/api.ts).
 */
export async function guideFor(caller: Caller): Promise<string> {
  const { dir, who, name, origin } = caller;
  const admin = (await dir.users.actsAsAdmin(who)) ? true : (await dir.users.isAdmin(who)) ? "locked" : false;
  const accessMode = caller.platform ? isAccessMode(caller.platform.signIn) : false;
  const gated = caller.platform?.signIn?.mode == "gate";
  const repo = origin && gated ? await dir.deploys?.repo?.().catch(() => null) : null;
  const installUrl = origin ? bridgeInstallUrl(origin, repo ? githubRepo(repo) : null) : undefined;
  const parts = [
    formatRemoteMcpChannel({ origin, name, login: who.login, admin, accessMode, onlyDoc: who.onlyDoc, installUrl }),
    DOCUMENT_CORE,
  ];
  if (who.onlyDoc != null) {
    const doc = await dir.get(who.onlyDoc).catch(() => null);
    if (doc) {
      const kind = await resolveDocumentGuide(caller.platform, doc);
      const docGuides = formatDocumentGuides(kind, GUIDE_BUNDLE).text;
      if (docGuides) parts.push(docGuides);
    }
  }
  return parts.join("\n\n");
}

/** How many tokens whoami lists, if not told. */
const TOKENS_SHOWN = 20;
/**
 * The templates that are documents: the server's standard ones, which everyone has, then the caller's own that they may
 * open now and that are no standard one. Each with its page's description as it is: a template is live.
 */
async function templatesOf<T>(caller: Caller, named: (d: DocRow) => T) {
  const { dir, who } = caller;
  const [standard, own] = await Promise.all([dir.lists.standard(), dir.lists.templates(who.login)]);
  const ids = new Set(standard.map((d) => d.id));
  const mine = await Promise.all(own.map(async (d) => (!ids.has(d.id) && (await dir.may(who, "open", d)) ? [d] : [])));
  return Promise.all(
    [...standard, ...mine.flat()].map(async (d) => {
      // (anyone: a standard template's description is for those who may not open the document too.)
      const description = (await Effect.runSync(platformOf(caller)).docs.view(d.id, who, { page: "", anyone: ids.has(d.id) }))?.head
        ?.description;
      return { ...named(d), ...(description ? { description } : {}), ...(ids.has(d.id) ? { standard: true as const } : {}) };
    })
  );
}

/** How many documents list_documents gives, if not told (all: at most 100). */
const DOCUMENTS_SHOWN = 20;

export const DOCUMENT_OPERATIONS = byContract([
  {
    ...DOCUMENT_TOOL_SPECS.skill,
    run: legacy((args, caller) => {
      if (typeof args.topic == "string" && (SKILL_TOPICS as readonly string[]).includes(args.topic)) {
        return Promise.resolve(topicGuide(args.topic as SkillTopic));
      }
      return guideFor(caller);
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.whoami,
    run: legacy(async (args, caller) => {
      const { who, token, dir } = caller;
      // A document token reaches one document: not its person's tokens, keys or pages.
      const wide = who.onlyDoc == null;
      const limit = pageLimit(args.limit, TOKENS_SHOWN, 100),
        offset = Math.max(Number(args.offset) || 0, 0);
      const mine = wide ? await Effect.runSync(platformOf(caller)).grants.list(who.login, limit, offset) : null;
      return {
        login: who.login,
        ...(caller.name ? { name: caller.name } : {}),
        ...(caller.origin ? { server: caller.origin } : {}),
        ...(who.via ? { via: who.via } : {}),
        adminPower: await dir.users.actsAsAdmin(who),
        pastedTokens: pastedTokensOn(Effect.runSync(platformOf(caller))),
        ...(token
          ? {
              token: {
                id: token.id,
                label: token.label,
                scope: token.scope,
                ...(token.docId ? { document: token.docId } : {}),
                expires: iso(token.expires),
              },
            }
          : {}),
        ...(mine
          ? {
              // Newest first, `limit` of them (expired ones never); `moreTokens`: how many come after these.
              tokens: mine.grants.map((t) => ({
                id: t.id,
                label: t.label,
                scope: t.scope,
                ...(t.docId ? { document: t.docId } : {}),
                expires: iso(t.expires),
                created: iso(t.created),
                lastUsed: iso(t.lastUsed),
                ...(t.id == token?.id ? { yours: true } : {}),
              })),
              moreTokens: Math.max(mine.total - offset - mine.grants.length, 0),
              // The person's own keys for their agent's models: never a key, only whether it's set. Pasted only in Settings, Agent.
              apiKeys: (await dir.personKeys.list(who)).map((k) => ({
                name: k.name,
                label: k.label,
                set: k.set,
                last4: k.last4,
                updated: iso(k.updated),
                ...(k.unreadable ? { unreadable: "stored, but this server can't open it: paste it again in Settings, Agent" } : {}),
              })),
              pages: await sitePages(caller),
            }
          : {}),
      };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.list_documents,
    run: legacy(async (args, caller) => {
      const { dir, who } = caller;
      const query = typeof args.query == "string" ? args.query : "";
      const limit = pageLimit(args.limit, DOCUMENTS_SHOWN);
      if (args.all === true) {
        if (!(await dir.users.actsAsAdmin(who)))
          throw new OperationError({ message: "Only an admin with admin power can list everyone's documents (all).", status: 403 });
        const { documents, total } = await Effect.runPromise(dir.lists.search(who, query, limit));
        return { documents, moreDocuments: total - documents.length };
      }
      const q = query.trim().toLowerCase();
      const named = (d: Pick<DocRow, "id" | "title" | "owner" | "slug">) => ({
        id: d.id,
        title: d.title,
        address: addressOf(d),
        ...(caller.origin ? { url: caller.origin + addressOf(d) } : {}),
        owner: d.owner,
      });
      const listed = (
        args.templates === true
          ? await templatesOf(caller, named)
          : (
              await Effect.runSync(platformOf(caller)).docs.list(who.login.toLowerCase(), {
                view: args.scratch === true ? "scratch" : args.archived === true ? "archived" : "documents",
              })
            ).map((d) => ({
              ...named(d),
              role: d.role,
              modified: iso(d.modified),
              ...(d.expires != null ? { expires: iso(d.expires) } : {}),
              ...(d.path != null ? { onDisk: d.path } : {}),
              ...(d.id == caller.here ? { here: true } : {}),
            }))
      ).filter((d) => !q || `${d.title} ${d.address} ${d.id}`.toLowerCase().includes(q));
      // Newest first (templates: the first made first), `limit` of them; `moreDocuments`: how many come after these.
      return { documents: listed.slice(0, limit), moreDocuments: Math.max(listed.length - limit, 0) };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.create_document,
    parameters: Schema.Struct({
      ...DOCUMENT_TOOL_SPECS.create_document.parameters.fields,
      template: Schema.optionalKey(
        Schema.String.annotate({
          enum: ["blank", ...TEMPLATES.map((t) => t.id)],
          description: `Without files: ${["blank", ...TEMPLATES.map((t) => t.id)].join(", ")}.`,
        })
      ),
    }),
    run: legacy(async (args, caller) => {
      const { who } = caller,
        platform = Effect.runSync(platformOf(caller));
      const scratch = args.scratch === true;
      if (scratch && args.slug)
        throw new OperationError({ message: "A scratch document's address is random until it's saved: no slug.", status: 400 });
      let files: Record<string, FileData> = decodeFiles(args.files);
      const uploaded = Object.keys(files).length > 0;
      let index: string;
      let from: string | null = null;
      let starterTemplate: string | null = null;
      if (uploaded) index = pageOf(files, args.index);
      else {
        const named = typeof args.template == "string" && args.template.trim() && args.template != "blank" ? args.template.trim() : null;
        if (named && args.from)
          throw new OperationError({ message: "Give a template or a document to copy (from), not both.", status: 400 });
        const template = named ? templateById(named) : undefined;
        if (named && !template)
          throw new OperationError({ message: `There's no template "${named}": ${TEMPLATES.map((t) => t.id).join(", ")}.`, status: 400 });
        // A standard template, by its id, is anyone's to copy; any other document, theirs to open.
        const standard = ID.test(String(args.from)) && (await caller.dir.lists.isStandard(String(args.from)));
        from = !args.from
          ? null
          : standard
            ? String(args.from)
            : (await Effect.runPromise(findDocument({ ...caller, here: undefined }, args.from, "open"))).id;
        const start = await startingFiles(platform, from, who, template);
        if (!start) throw new OperationError({ message: "There's nothing there you can copy.", status: 404 });
        ({ files, index, starterTemplate } = start);
      }
      const doc = await makeDoc(platform, who.login.toLowerCase(), files, {
        index,
        starterTemplate,
        uploaded,
        title: optString(args.title, "title"),
        slug: optString(args.slug, "slug"),
        scratch,
        origin: caller.origin,
        who,
      });
      if (!doc) throw new OperationError({ message: "Couldn't pick an address for it: try again.", status: 500 });
      return {
        ...described(doc, caller),
        page: index,
        files: Object.keys(files).sort(),
        ...(from ? { from } : {}),
        ...(doc.expires == null || (uploaded && !scratch)
          ? {}
          : { expires: `${iso(doc.expires)}, ${scratch ? "unless someone saves it (save_document)" : "unless someone edits it"}` }),
      };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.save_document,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(findDocument(caller, args.document, "edit"));
      if (!(await caller.dir.may(caller.who, "delete", doc)))
        throw new OperationError({ message: "Only its owner can save a scratch document.", status: 403 });
      if (!doc.scratch) throw new OperationError({ message: "That document is saved already: it isn't a scratch document.", status: 409 });
      const platform = Effect.runSync(platformOf(caller));
      // The document writes its own row as it keeps itself.
      await platform.docs.keep(doc);
      await forgetDecisions(doc.id, platform, { origin: caller.origin, address: addressOf(doc), who: caller.who });
      // Its address was its id: now it follows the title (the one given, one set before, or the first heading's now).
      const given = optString(args.title, "title")?.trim();
      const title = given || (doc.titleSet ? undefined : null);
      const r = await platform.docs.rename(
        doc,
        { id: caller.who.login.toLowerCase(), name: caller.name ?? caller.who.login },
        { slug: null, ...(title !== undefined ? { title } : {}) }
      );
      if (!r.ok) throw new OperationError({ message: r.error, status: 400 });
      const saved = (await platform.directory.get(doc.id)) ?? doc;
      await forgetAddress(r.name?.address ?? addressOf(saved), platform, { origin: caller.origin, who: caller.who });
      return { saved: described(saved, caller) };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.delete_document,
    asks: (args) => `Delete ${named(args.document)} for good`,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(findDocument({ ...caller, here: undefined }, args.document, "delete"));
      if (doc.id == caller.here)
        throw new OperationError({
          message: "That's the document open on the user's page: they delete it on the documents list (/documents).",
          status: 409,
        });
      const platform = Effect.runSync(platformOf(caller));
      // A folder on disk (local development) only comes off the list.
      if (!(await platform.docs.delete(doc))) await platform.directory.remove(doc.id);
      await forgetDecisions(doc.id, platform, { origin: caller.origin, address: addressOf(doc), who: caller.who });
      return { deleted: described(doc, caller) };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.archive_document,
    run: legacy(async (args, caller) => ({ archived: await archive(args, caller, true) })),
  },
  {
    ...DOCUMENT_TOOL_SPECS.unarchive_document,
    run: legacy(async (args, caller) => ({ unarchived: await archive(args, caller, false) })),
  },
  {
    ...DOCUMENT_TOOL_SPECS.template_document,
    asks: (args) =>
      args.standard === true
        ? `Add ${named(args.document)} to the standard templates: everyone on this server will be able to copy it, now and after later edits`
        : args.standard === false
          ? `Take ${named(args.document)} off the standard templates`
          : null,
    run: legacy(async (args, caller) => {
      const { dir, who } = caller;
      const admin = await dir.users.actsAsAdmin(who);
      // An admin takes any standard template off by its id, also one they may not open (and marks nothing of their own
      // in that call). Else: anyone who may open it, as Clone: a template of their own gives its maker nothing they had not.
      const byId = args.standard === false && args.make_template == null && admin && ID.test(String(args.document));
      const theirs = byId ? await dir.get(String(args.document)) : null;
      const doc =
        theirs && (await dir.lists.isStandard(theirs.id)) ? theirs : await Effect.runPromise(findDocument(caller, args.document, "open"));
      const standard = await dir.lists.isStandard(doc.id);
      // A standard template gives everyone on the server the document's content: only an admin who may share the
      // document adds it. It stays until an admin or its owner takes it off.
      const adds = admin && (await dir.may(who, "share", doc));
      const takesOff = admin || (await dir.may(who, "delete", doc));
      if (args.standard === true && !adds)
        throw new OperationError({
          message: "Only an admin who may share this document can add it to the standard templates.",
          status: 403,
        });
      if (args.standard === false && !takesOff)
        throw new OperationError({ message: "Only an admin or its owner can take a document off the standard templates.", status: 403 });
      if (typeof args.standard == "boolean") await dir.lists.setStandard(doc.id, args.standard);
      if (typeof args.make_template == "boolean") await dir.lists.template(doc.id, who.login, args.make_template);
      const now = typeof args.standard == "boolean" ? args.standard : standard;
      return {
        is_template: await dir.lists.isTemplate(doc.id, who.login),
        standard: now,
        may_standard: now ? takesOff : adds,
        document: described(doc, caller),
      };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.export_document,
    run: (args, caller) =>
      Effect.gen(function* () {
        const platform = yield* platformOf(caller);
        const doc = yield* findDocument(caller, args.document, "open");
        const snap = yield* Effect.promise(() => platform.docs.snapshot(doc));
        if (!snap) return yield* new OperationError({ message: "There's no such document.", status: 404 });
        const base = caller.origin ?? "";
        if (args.format == "zip") {
          return {
            format: "zip" as const,
            url: `${base}/d/${doc.id}/export.zip`,
            filename: `${folderSlug(doc.slug)}.zip`,
          };
        }
        const askedPage = typeof args.page == "string" ? args.page : undefined;
        const page = resolveExportPage(snap.files, askedPage, snap.index);
        if (!page) {
          return yield* new OperationError({
            message: askedPage ? `There's no page "${askedPage}" in this document.` : "This document has no HTML page to export.",
            status: 404,
          });
        }
        const query = page == snap.index ? "" : `?page=${encodeURIComponent(page)}`;
        return {
          format: "pdf" as const,
          url: `${base}/d/${doc.id}/export.pdf${query}`,
          filename: pdfFilename(doc.slug, page, snap.index),
          page,
        };
      }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.request_access,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(namedDocument(caller, args.document));
      if (await caller.dir.may(caller.who, "open", doc))
        throw new OperationError({ message: "You already have access to that document.", status: 409 });
      await Effect.runPromise(caller.dir.requests.ask(doc.id, caller.who.login));
      return { asked: doc.owner, note: `${doc.owner} sees the request on their documents list.` };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.share_document,
    beforeAsk: async (args) => {
      if (!resets(args) && (!shareLogin(args.login) !== !args.role || (args.add_user && !args.role)))
        throw new OperationError({ message: "Give a login and its role (editor, viewer or none) together.", status: 400 });
      return args;
    },
    // Only a share with everyone or by the link, or letting someone sign in: a person is named, and sees it in their list.
    // Trap: the login is read as the share reads it (shareLogin): "@*", " /s" and "/S" are "*" and "/s" there too.
    // And the link and everyone are read before add_user, which lets neither sign in: the question names the share made.
    asks: (args) =>
      resets(args)
        ? `Reset ${named(args.document)}'s share link: the old link stops working`
        : !isPerson(shareLogin(args.login))
          ? args.role != "none"
            ? `Share ${named(args.document)} with ${shareLogin(args.login) == LINK ? "anyone who has its share link" : "everyone who can sign in to this server"}${typeof args.role == "string" ? ` (${args.role})` : ""}`
            : null
          : args.add_user === true
            ? `Let ${args.login} sign in to this server, and share ${named(args.document)} with them`
            : null,
    run: legacy(async (args, caller) => {
      const { dir } = caller;
      const login = shareLogin(args.login);
      // Roles are theirs who may share it (mayShare); whether its editors may, the owner's (the directory refuses
      // anyone else: setEditorsShare); the Document LLM API, anyone's who may edit it.
      const editors = args.editors_share as boolean | undefined;
      const found = await Effect.runPromise(findWithRole(caller, args.document, login ? null : "edit"));
      const { shares } = found;
      // (Someone with no role in it is not told whether its editors may.)
      if (login && !shares) throw new OperationError({ message: noShare(found.role ? found.doc : null), status: 403 });
      const llm = args.llm_api != null || args.llm_api_model != null || args.llm_api_who != null;
      const had = llm ? await dir.pageLlm.setting(found.doc.id) : null;
      // A document token shares it with people by name, and takes shares away: no wider (AGENTS.md rule 1), also not
      // by letting its editors share, nor its model to people who aren't signed in: it neither says "all", nor leaves
      // the API on where its person chose all. Nobody asks its person first, as their own agent does (asks).
      const wider =
        (!isPerson(login) && (args.role != "none" || resets(args))) ||
        args.add_user === true ||
        editors === true ||
        args.llm_api_who == "all" ||
        (had?.who == "all" && args.llm_api_who == null && (args.llm_api ?? had.on));
      if (caller.who.onlyDoc != null && wider) throw new OperationError({ message: TOKEN_ASKS, status: 403 });
      const doc = editors == null ? found.doc : { ...found.doc, editorsShare: editors };
      if (!login && !llm && editors == null)
        throw new OperationError({
          message: "Give a login and a role, editors_share, llm_api, llm_api_model or llm_api_who.",
          status: 400,
        });
      if (!login != !args.role && !resets(args))
        throw new OperationError({ message: "Give a login and its role (editor, viewer or none) together.", status: 400 });
      const asked = args.llm_api_model as ModelChoice | undefined;
      const server = llm ? await llmApiNow(caller) : null;
      if (args.llm_api === true && !server!.enabled) throw new OperationError({ message: ADMIN_OFF, status: 409 });
      if (asked != null && !server!.models.includes(asked))
        throw new OperationError({ message: unavailable(asked, server!.keyed), status: 409 });
      if (editors != null) await Effect.runPromise(dir.setEditorsShare(caller.who, doc, editors));
      if (login) {
        // (Who holds the share link now: a change of it is a change for each of them.)
        const holders = login == LINK ? await dir.links.holders(doc.id) : [];
        // The link's role, or anyone's, as the caller's list showed it: a list that is behind changes nothing (so a
        // lower role chosen there makes no share again that was turned off elsewhere).
        if (!isPerson(login) && args.from_role != null) {
          const now = (await dir.role(doc.id, login)) ?? "none";
          if (now != args.from_role)
            throw new OperationError({
              message: `Changed elsewhere: ${login == LINK ? "the share link" : "the share with everyone"} is ${now == "none" ? "off" : now} now. Nothing changed.`,
              status: 409,
            });
        }
        // A reset makes a new link with the role the link has, whatever role came with it: it gives nothing new.
        // (A link there is: its permission alone, left by a write that failed, is nothing to reset.)
        const had = resets(args) && (await dir.links.has(doc.id)) ? ((await dir.role(doc.id, LINK)) as Grant | null) : null;
        if (resets(args) && !had)
          throw new OperationError({
            message: 'This document has no share link to reset: share_document with "/s" and a role makes one.',
            status: 409,
          });
        await Effect.runPromise(
          dir.share(caller.who, doc.id, login, had ?? (args.role == "none" ? null : (args.role as Grant)), {
            add: args.add_user === true,
            reset: args.reset_link === true,
          })
        );
        // (An email's share is its account's, if it has one.)
        await forgetDecisions(doc.id, caller.platform, {
          origin: caller.origin,
          address: addressOf(doc),
          who: caller.who,
          logins: isPerson(login) ? [login, ...(login.includes("@") ? await dir.identities.loginsOf(login) : [])] : holders,
        });
      }
      if (had) {
        // With no model chosen yet: the default, or the first the server offers where it doesn't offer that.
        const first = server!.models.includes(DEFAULT_PAGE_LLM_MODEL)
          ? DEFAULT_PAGE_LLM_MODEL
          : (server!.models[0] ?? DEFAULT_PAGE_LLM_MODEL);
        const model = args.llm_api_model ?? (had.model && isModelChoice(had.model) ? had.model : first);
        const on = args.llm_api == null ? had.on : args.llm_api === true;
        await dir.pageLlm.set(doc.id, { on, model: String(model), who: (args.llm_api_who as PageLlmWho | undefined) ?? had.who });
      }
      return { document: described(doc, caller), ...(shares ? await accessOf(caller, doc) : await viewersOf(caller, doc)) };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.write,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(findDocument(caller, args.document, "edit"));
      const one = args.path != null;
      if (one == (args.files != null))
        throw new OperationError({ message: "Give one file (path, with content or content_base64), or files.", status: 400 });
      // One file: in the document's host, as the person's agent (only the differences of a text file, one undo step).
      if (one) {
        const { path, content, content_base64 } = args;
        return Effect.runPromise(runInDocument(caller, doc, "write", { path, content, content_base64 }));
      }
      // Many: as an upload, each file an edit (open editors show it at once, and anyone's undo history stays).
      const platform = Effect.runSync(platformOf(caller));
      const files = decodeFiles(args.files, true);
      const remove = new Set<string>();
      if (args.replace === true) for (const p of await platform.docs.paths(doc)) if (!Object.hasOwn(files, p)) remove.add(p);
      if (!Object.keys(files).length && !remove.size) throw new OperationError({ message: "Nothing to do: files is empty.", status: 400 });
      // A file on the agent's own disk ({blob, size}) waits for its bytes, which come to the document's own address.
      const writer = caller.origin ? { who: caller.who, name: caller.name ?? caller.who.login, origin: caller.origin } : undefined;
      const r = await platform.docs.write(doc, files, [...remove], actOf(caller), writer, "seen");
      return {
        ...described((await platform.directory.get(doc.id)) ?? doc, caller),
        ...r,
        ...(r.unapplied?.length ? { note: describeUnapplied(r.unapplied) } : {}),
        ...(r.waiting
          ? {
              upload: `Erga doesn't have the bytes of the files that wait. Send each one in the next ${WAIT_MINUTES} minutes, from your shell, never through your conversation: curl -T <file> ${caller.origin}/d/${doc.id}/api/blobs/<its sha-256>. It goes into the document as its bytes arrive.`,
            }
          : {}),
      };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.revoke,
    beforeAsk: async (args) => {
      if ((args.token == null) === (args.api_key == null))
        throw new OperationError({ message: "Give a token's id (token) or a provider (api_key): one of them.", status: 400 });
      return args;
    },
    asks: (args) => (args.api_key != null ? `Remove your ${said(args.api_key)} API key` : `Revoke the token ${said(args.token)}`),
    run: legacy(async (args, caller) => {
      const { dir, who } = caller;
      if ((args.token == null) == (args.api_key == null))
        throw new OperationError({ message: "Give a token's id (token) or a provider (api_key): one of them.", status: 400 });
      if (args.api_key != null) {
        const k = await Effect.runPromise(dir.personKeys.clear(who, String(args.api_key)));
        return { removed: k.name, label: k.label };
      }
      const token = String(args.token);
      if (!(await Effect.runSync(platformOf(caller)).grants.revoke(who.login, token, who.via, undefined, who.grant)))
        throw new OperationError({ message: `You have no token "${token}".`, status: 404 });
      return { revoked: token };
    }),
  },
]);

/** Puts the document on the caller's archive list, or takes it off; the result: the document, as an answer names one. */
async function archive(args: Record<string, unknown>, caller: Caller, archived: boolean) {
  const doc = await Effect.runPromise(findDocument(caller, args.document, "open"));
  await Effect.runPromise(caller.dir.lists.archive(doc.id, caller.who.login, archived));
  return described(doc, caller);
}

/** What a document token is told for a share with everyone, by link, or with add_user, and for what else opens the document wider (share_document). */
const TOKEN_ASKS =
  "A document token opens a document only to people by name: ask the person to do this in the document's Share dialog or its settings.";

/** Whether share_document's arguments reset the share link (reset_link with "/s", in any spelling the share reads). */
const resets = (args: Record<string, unknown>) => args.reset_link === true && shareLogin(args.login) == LINK;

const named = (document: unknown) => (typeof document == "string" && document.trim() ? said(document) : "the document open on the page");

/**
 * The Document LLM API as the server's admin has it now: on or not, whether viewers who aren't signed in may call it,
 * the models an author may choose (pageLlmChoices), and the providers whose key the server has for it (`keyed`).
 */
async function llmApiNow(caller: Caller) {
  const { config } = caller.dir;
  const [cfg, enabled, guests, on] = await Promise.all([
    caller.platform?.agentSettings(),
    config.get("document_llm_api"),
    config.get("document_llm_guests"),
    config.get("document_llm_models"),
  ]);
  const keys = cfg && !("missing" in cfg) ? cfg : null;
  // (The scripted test model stands in for every provider's.)
  const keyed = keys?.mode == "server" ? PROVIDERS.filter((p) => keys.model == "script" || keys.server[p]) : [];
  return { enabled, guests, keyed, models: pageLlmChoices({ server: keyed, mode: "server" }, on) };
}

/** Why an author can't have `model` now: the admin has it off, or no key of the server's runs it. */
const unavailable = (model: ModelChoice, keyed: readonly string[]) =>
  keyed.includes(MODELS[model].provider)
    ? modelOff(model)
    : `The server has no API key that runs ${MODELS[model].label} for the Document LLM API.`;

/**
 * Whether the document's editors may share it, and its Document LLM API, which anyone who may edit the document may
 * see and change. `note`: why it doesn't
 * work now, or not for everyone it is on for (the admin's switch, the chosen model, viewers who aren't signed in).
 */
export async function viewersOf(caller: Caller, doc: DocRow) {
  const [llm, server] = await Promise.all([caller.dir.pageLlm.setting(doc.id), llmApiNow(caller)]);
  const model = llm.model && isModelChoice(llm.model) ? llm.model : DEFAULT_PAGE_LLM_MODEL;
  const note = !server.enabled
    ? ADMIN_OFF
    : !llm.on
      ? null
      : !server.models.includes(model)
        ? unavailable(model, server.keyed)
        : llm.who == "all" && !server.guests
          ? "On this server, viewers who aren't signed in can't use the Document LLM API: they sign in first."
          : null;
  return {
    // Whether its editors may share it (the owner's switch: share_document editors_share).
    editorsShare: doc.editorsShare,
    llmApi: {
      enabled: server.enabled,
      on: llm.on,
      model,
      models: server.models,
      who: llm.who,
      guests: server.guests,
      ...(note ? { note } : {}),
    },
  };
}

/** Who a document is shared with, as the Share dialogs show it to who may share it, and what viewersOf says: ls's `access`. */
export async function accessOf(caller: Caller, doc: DocRow) {
  const { dir } = caller;
  // All of it is asked at the same time; only who of them is no user, and their pictures, wait for the permissions.
  const reading = dir.permissions(doc.id);
  const [permissions, viewers, publicSharing, signedOutLinks, organization, requests, token] = await Promise.all([
    reading,
    viewersOf(caller, doc),
    dir.sharing(),
    dir.signedOutLinks(),
    organizationOf(dir),
    dir.requests.waiting(doc.owner, doc.id),
    // The share link itself is for the eyes of who may share, on the page: no agent's answer has it.
    caller.who.via || !caller.origin ? null : dir.links.token(doc.id),
  ]);
  const [allowed, avatars] = await Promise.all([
    Promise.all(permissions.map((p) => !isPerson(p.login) || dir.users.allowed(p.login))),
    dir.users.avatars(permissions.map((p) => p.login)),
  ]);
  return {
    permissions: permissions.map((p) => ({
      login: p.login,
      role: p.role,
      granted: iso(p.granted),
      ...(p.grantedBy ? { grantedBy: p.grantedBy } : {}),
      ...(p.grantedVia ? { grantedVia: p.grantedVia } : {}),
    })),
    notUsers: permissions.filter((_, i) => !allowed[i]).map((p) => p.login),
    avatars,
    // Whether users may share by link: off, the Share dialogs don't offer the link, and "/s" is refused.
    publicSharing,
    // Who a share with "*" is with: everyone who can sign in, by the organization's name (null: "Everyone on this
    // server"). Null where anyone may sign in: no such share there, the dialogs don't offer it, and "*" is refused.
    organization,
    // Whether the share link opens the document, to view only, for someone who isn't signed in (the admins' switch).
    signedOutLinks,
    ...(token ? { link: `${caller.origin}/s/#${token}` } : {}),
    // Who asked for access and waits for the owner's answer (request_access): share_document answers, "none" declines.
    requests: requests.map((r) => ({ login: r.login, asked: iso(r.asked) })),
    ...viewers,
  };
}

const MAX_FILE = 2_000_000,
  MAX_TOTAL = 50_000_000,
  MAX_FILES = 2000;

/** A file's path as a caller gives it, inside the document. */
export function cleanFilePath(p: string): string {
  const rel = cleanRel(p);
  if (!rel)
    throw new OperationError({
      message: `"${p}" isn't a path inside the document (no "..", no hidden files or node_modules).`,
      status: 400,
    });
  return rel;
}

/** Files as operations take them: text, or {base64} for anything else; with `blobs` (write), {blob} for a kept file. */
function decodeFiles(raw: unknown, blobs = false): Record<string, FileData> {
  if (raw == null) return {};
  if (typeof raw != "object" || Array.isArray(raw))
    throw new OperationError({ message: "files must be an object of paths to contents.", status: 400 });
  const out: Record<string, FileData> = {};
  let total = 0;
  for (const [path, v] of Object.entries(raw as Record<string, unknown>)) {
    const rel = cleanFilePath(path);
    let data: string | Uint8Array;
    if (typeof v == "string") data = v;
    else if (v && typeof v == "object" && typeof (v as { base64?: unknown }).base64 == "string") {
      const bytes = Base64.decode((v as { base64: string }).base64.replace(/\s+/g, ""));
      if (Result.isFailure(bytes)) throw new OperationError({ message: `${path}: that isn't base64.`, status: 400 });
      data = bytes.success;
    } else if (blobs && v && typeof v == "object" && typeof (v as { blob?: unknown }).blob == "string") {
      const hash = (v as { blob: string }).blob.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new OperationError({ message: `${path}: a blob is a sha-256, 64 hex digits.`, status: 400 });
      // (The size of one Erga keeps comes from the blob store, which the document asks; one it doesn't keep waits for
      // its bytes, of the size given: uploads.ts.)
      const size = (v as { size?: unknown }).size;
      Object.defineProperty(out, rel, {
        value: { hash, size: typeof size == "number" && Number.isInteger(size) && size > 0 ? size : 0, at: Date.now() },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      if (Object.keys(out).length > MAX_FILES) throw new OperationError({ message: `That's more than ${MAX_FILES} files.`, status: 413 });
      continue;
    } else if (v && typeof v == "object" && typeof (v as { text?: unknown }).text == "string") data = (v as { text: string }).text;
    else if (v && typeof v == "object" && "blob" in v)
      throw new OperationError({
        message: `${path}: a new document takes no {"blob"}. Make it without this file, then add the file with edit's write.`,
        status: 400,
      });
    else throw new OperationError({ message: `${path}: give its text as a string, or {"base64": "..."}.`, status: 400 });
    total = addFile(out, rel, data, total);
  }
  return out;
}

/** Adds a file to `out`, within the limits; answers the total size so far. */
export function addFile(out: Record<string, FileData>, rel: string, data: string | Uint8Array, total: number): number {
  const size = typeof data == "string" ? new TextEncoder().encode(data).length : data.length;
  if (size > MAX_FILE)
    throw new OperationError({ message: `${rel} is ${(size / 1e6).toFixed(1)}MB: files can be at most ${MAX_FILE / 1e6}MB.`, status: 413 });
  total += size;
  if (total > MAX_TOTAL) throw new OperationError({ message: `That's more than ${MAX_TOTAL / 1e6}MB of files.`, status: 413 });
  Object.defineProperty(out, rel, { value: data, enumerable: true, writable: true, configurable: true });
  if (Object.keys(out).length > MAX_FILES) throw new OperationError({ message: `That's more than ${MAX_FILES} files.`, status: 413 });
  return total;
}

/** The document's page among the files: the one named, else index.html. */
function pageOf(files: Record<string, unknown>, named: unknown): string {
  if (named != null && typeof named != "string") throw new OperationError({ message: "index must be a path.", status: 400 });
  const index = named ? cleanFilePath(named) : Object.hasOwn(files, "index.html") ? "index.html" : null;
  if (!index)
    throw new OperationError({
      message: `There's no page: include index.html, or name the page with "index". The files: ${Object.keys(files).slice(0, 20).join(", ")}.`,
      status: 400,
    });
  if (!/\.html?$/i.test(index)) throw new OperationError({ message: `The page must be an .html file, not ${index}.`, status: 400 });
  if (!Object.hasOwn(files, index)) throw new OperationError({ message: `${index} isn't among the files.`, status: 400 });
  return index;
}

const optString = (v: unknown, what: string): string | undefined => {
  if (v == null) return undefined;
  if (typeof v != "string") throw new OperationError({ message: `${what} must be a string.`, status: 400 });
  return v;
};
