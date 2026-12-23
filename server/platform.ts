// What the app needs from where it runs (`Platform`), and who is asking
// (`Session`, which server/identity works out). worker/platform.ts builds
// the Platform from the Worker's bindings; the unit tests build one in
// memory. The app's code takes a Platform and web Requests, and never a
// Cloudflare binding.

import type * as Effect from "effect/Effect";
import type { AgentMode } from "../gate/core.ts";
import type { AuthStorage, Grant, Grants, SignIn } from "./identity/index.ts";
import type { SiteObject } from "./sites/index.ts";
import { type Directory, type ListView, type NotAllowed, type Route, type Shares, type Who } from "./directory/index.ts";
import type { Role } from "../document/model/access.ts";
import type { RestoreResult, VersionsState } from "../document/history/versions.ts";
import type { FileList, NameAnswer, TreeAnswer, TreeState } from "../document/api/http.ts";
import type { FileData } from "../document/life/document.ts";
import type { BlobStore } from "../document/store/blobs.ts";
import type { Written } from "../document/api/uploads.ts";
import type { Writer } from "../document/api/waits.ts";
import type { ViewAnswer } from "../document/api/view.ts";
import type { CommentAnswer, CommentCall } from "../document/api/comments.ts";
import type { TreeOp } from "../document/model/pages.ts";
import { VIA, type Act } from "../shared/attribution.ts";
import type { Code } from "../shared/deployer.ts";

/** Who's signed in. */
export interface Session {
  login: string;
  name: string;
  /** In local development, the name a tab gave in ?user=, carried along in the links it follows. */
  as?: string;
  /** An agent acting as this person, by its token: the grant the token names (server/identity/grants.ts). */
  agent?: Grant;
  /**
   * Comes with admin power: a signed-in browser session does,
   * an agent only with the admin scope. Every admin-only call
   * needs it, and Users.isAdmin must say yes too (Users.mustAdmin).
   */
  admin?: boolean;
  /** An agent with the document scope, or the server's browser: this one document (its id), and no other. */
  onlyDoc?: string;
  /**
   * The server's browser, rendering the document's page in the viewer for an agent (view_page: identity/admit.ts,
   * viewRequest): the person on one document, with no admin power and no agent of theirs. It runs an agent's code
   * (eval_in_page), so what it does is an agent's (whoOf: `via`), and it makes no token (shareToken).
   */
  view?: boolean;
  /** Their picture (users.avatar, shared/avatars.ts), read with their row at each request; absent: none. */
  avatar?: string;
  /**
   * When what the caller came with ends (ms): a browser's sign-in, an agent's token. What it opened that stays open,
   * a document's room, closes then; an agent's, unless its token was renewed meanwhile.
   */
  ends?: number;
}

/** A document as its owner's list shows it. */
export interface Listed {
  id: string;
  owner: string;
  slug: string;
  title: string;
  titleSet: boolean;
  slugSet: boolean;
  created: number;
  /** When a file last changed (when it was made, if never). */
  modified: number;
  /** When it goes away if nobody edits it (only while it's never been edited); a scratch one: when it goes unless saved. */
  expires?: number;
  /** In local development, a document that's a file or folder on disk: where it is. Deleting it leaves the files be. */
  path?: string;
  /** What the person whose list it is may do with it: their own document, or one shared with them. */
  role: Role;
  /** On the list by its share link, or by the share with everyone, which the person opened: no permission of their own (so no archive of theirs). */
  held: boolean;
  /** Who has it, as far as the person whose list it is may know. */
  shares: Shares;
  /** How many pages it has; null or missing if not counted yet. */
  pages?: number | null;
  /** The folder it shows in for the person whose list it is (server/directory/folders.ts); null or missing: none. */
  folder?: string | null;
  /** It is theirs by that folder alone: taken out of it, they have it no more. */
  via?: boolean;
  /** What the document itself gives them, apart from that folder; null or missing: nothing by name. */
  own?: Role | null;
  /** Its own icon (DocRow.icon), and the built-in template it was made from: what its row's icon is drawn from. */
  icon?: string | null;
  starterTemplate?: string | null;
}

/**
 * A row of a page as an open page fetches it after it changed (live pages: server/news/): its HTML, made by the page's
 * own row function, and its place (data-sort); null: the person no longer sees it.
 */
export type LiveRow = { html: string; sort: number | string } | null;

/**
 * The rows `keys` name, as `session` sees them now (`origin`: the site's): what a page gives live pages for each list it
 * keeps live. It refuses who may not see them, as its page does.
 */
export type LiveRows = (
  platform: Platform,
  session: Session,
  keys: string[],
  origin: string
) => Effect.Effect<Record<string, LiveRow>, NotAllowed>;

/**
 * What the app needs from the platform it runs on. The layers above server/ add the parts that are theirs, each
 * where it is defined (a `declare module` of this file): agents/ adds `agentSettings`
 * (agents/models.ts) and `adminAgent`
 * (agents/person/sessions.ts). worker/platform.ts builds the whole of it.
 */
/**
 * What a deployer says: whether it holds a token, the head of the branch at its last look, and (shared/deployer.ts,
 * Code) the release that its own code is of and its last update of it; or why it took no token.
 */
export type DeployerSays = ({ ok: true; ready: boolean; head: string | null } & Code) | { ok: false; why: string };

/** Input to server-side PDF rendering (`GET /d/<id>/export.pdf`, `worker/render-pdf.ts`). */
export interface PdfJob {
  readonly id: string;
  readonly owner: string;
  readonly address: string;
  readonly path: string;
  readonly index: string;
  readonly files: Record<string, FileData>;
  readonly origin: string;
}

/** Result of server-side PDF rendering (`bytes` is a valid `%PDF-` document; optional `filename` from `window.ergaPdf`). */
export interface PdfResult {
  readonly bytes: Uint8Array;
  readonly filename?: string;
}

export interface Platform {
  /** Who's asking, if anyone: a signed-in person, or an agent with their token (server/identity/admit.ts). */
  sessionOf(request: Request): Promise<Session | null>;
  /** A template's text files by path ("index.html": "..."), by its folder's name (templates/doc is a blank document); null: none. */
  templates(folder: string): Promise<Record<string, string> | null>;
  /**
   * The repo's landing project (templates/landing/, built into the Worker), which the deploy makes the default homepage
   * (/_home) from when the server has none (server/documents/landing.ts, makeHome): its files by path (read only
   * then: they are large).
   */
  landing?: { files: () => Promise<Record<string, string | Uint8Array>> };
  /** The app's own static files (the editor's page and scripts, their builds, the release): the answer for this request. */
  assets(request: Request): Promise<Response>;
  /** Renders a single document page to PDF in the server's browser (running `window.ergaPdf` if declared, else CDP `printToPDF`). */
  renderPdf?: (job: PdfJob) => Promise<PdfResult>;
  /**
   * The blob store (R2 on Cloudflare, the instance's bucket on AWS): documents' files that aren't text, and a shared
   * part that is too large for the static files, each under its sha-256 (server/pages/assets.ts). Null or absent: none here.
   */
  blobs?(): BlobStore | null;
  /**
   * Local development: /new may name the document (?id=) and shorten its
   * unedited time (?unedited=<ms>). Files open from disk through the
   * dev server's /__erga/open.
   */
  dev(url: URL): boolean;
  /**
   * Where documents' pages run (see pagesOrigin): "example-pages.com", or
   * "localhost" for a request that came to this machine.
   */
  pagesDomain(url: URL): string;
  /** The server's signing secret (SESSION_SECRET): derives the gate's edge key and signs domain passes. */
  secret: string;
  /** Every document's address, title and permissions; the server's users and settings. */
  directory: Directory;
  /** The grants people gave their agents. */
  grants: Grants;
  /** What this server runs, and where its deploy put it. */
  deploy: {
    /** The release this server runs (the commit), or null where no deploy named one. */
    version: string | null;
    /** The custom domains a document can be published to (the deploy facts' domains: `bun erga deploy <host> --domain <domain>`). */
    domains: string[];
    /** The app's own host in the deploy facts (app), or null: where a custom domain sends a visitor to sign in. */
    app: string | null;
    /** Whether Cloudflare's edge is this server's front (`cloudflareOf`): only there its header names a request's caller (shared/http.ts). */
    cloudflare: boolean;
    /**
     * The instance's deployer in the cloud, where the deploy bound one (Cloudflare: deploy/hosts/cloudflare/deployer/worker.ts); null:
     * none (a machine deploys it; AWS's deployer has no token). `account`, `worker`: what a person makes the
     * deployer's token for. `ask`: what the deployer says; with a token, it checks the token first and keeps it. The
     * server keeps nothing of the token.
     */
    deployer: { account: string; worker: string; ask(token?: string): Promise<DeployerSays> } | null;
  };
  /** How people sign in: where the gate runs and its values, from the deploy (server/identity/mode.ts), and what both modes read. */
  signIn: SignIn & {
    /** Local development: the login signed in without a provider; null elsewhere. */
    devLogin: string | null;
    /** What encrypts the secrets admins store (sign-in's secret, the API keys); null where the server can't keep them. */
    encryptionKey: string | null;
  };
  /** External agents switch ("off" | "bridge" | "oauth"); defaults to "oauth" when omitted. */
  agents?: AgentMode;
  /** External agents' OAuth settings (extra allowed redirects, optional private MCP host). */
  oauth?: {
    redirects: string[];
    privateHost: string | null;
  };
  /** AWS PrivateLink agent listener config (only behind an AWS `front` or `alb` gate when PRIVATE_AGENT_HOST, PRIVATE_AGENT_KEY, and SESSION_SECRET are configured). */
  privateAgent?: {
    host: string;
    key: string;
  } | null;
  /** The news hub (server/news/): the open pages' sockets, which hear which of their rows changed. One object per server. */
  news: { fetch(request: Request): Promise<Response> };
  /** A domain's publishing: its state and its snapshot (server/sites/publishing.ts), one object for each domain (server/sites/domains.ts). */
  site(domain: string): SiteObject;
  /** What runs at the edge, around a request. */
  edge: {
    /** The edge's cache, shared by the isolates of one place; null where there's none (workers.dev). */
    cache: {
      match(key: string): Promise<Response | undefined>;
      put(key: string, response: Response): Promise<void>;
      delete(key: string): Promise<boolean>;
    } | null;
    /** Work that goes on after the response is sent. */
    background(work: Promise<unknown>): void;
    /** How often a domain's requests ask its site object whether their copy is still current (0: every time; the tests). */
    siteRecheckMs: number;
  };
  /**
   * This server's own small storage, which a database that is replaced (a restore) never
   * changes (the sign-in values set on /admin/auth live here, not in the database).
   */
  own: AuthStorage;
  docs: {
    /**
     * Makes the host of a document already in the directory, from a
     * template's files; false if it already has one. Unless someone edits
     * it, it goes at `expires`; a scratch one goes then, edited or not.
     */
    create(
      doc: Route,
      files: Record<string, FileData>,
      index: string,
      opts: { expires: number | null; modified?: number; scratch?: boolean }
    ): Promise<boolean>;
    /** A scratch document saved: its host keeps it. False if it has no host. */
    keep(doc: Route): Promise<boolean>;
    /**
     * Files arriving whole into an existing document (an upload): written,
     * and merged into its room as edits; `remove` deletes files; `by`: who, and how when not in person.
     * `writer`: who wrote, when their write may wait for a file's bytes (document/api/waits.ts). `from`: the text that
     * a file was made from (what snapshot gave), so what others typed since stays; "seen": each file from the text that
     * its writer, an agent, has read (the write tool). Else a file takes the place of the text: a restore, a copy.
     */
    write(
      doc: Route,
      files: Record<string, FileData>,
      remove: string[],
      by?: Act,
      writer?: Writer,
      from?: Record<string, string> | "seen"
    ): Promise<Written>;
    /** Every file a document holds. */
    paths(doc: Route): Promise<string[]>;
    /** A document's page, or null if it has no host. */
    index(doc: Route): Promise<string | null>;
    /** A document's files as they are now (a blob as its ref), and its page: what a copy starts from. Null if it has no host. */
    snapshot(doc: Route): Promise<{ index: string; files: Record<string, FileData> } | null>;
    /** A document's versions and the current one; null if it has no host. */
    versions(doc: Route, opts: { before?: string | null; limit?: number }): Promise<VersionsState | null>;
    /** Brings a version back as a new current version, by `by`. The caller checks the person may edit. */
    restore(doc: Route, ref: string, by: Act, path?: string | null): Promise<RestoreResult>;
    /** Its file tree (pages with titles, files, folders) and its latest moves; null if it has no host. */
    tree(doc: Route): Promise<TreeState | null>;
    /** A tree operation, as `by`: the tree after it, or why not. The caller checks the person may edit. */
    treeOp(doc: Route, op: TreeOp, by: Act): Promise<TreeAnswer>;
    /** Every file (its kind, size, time) and folder; null if it has no host. */
    files(doc: Route): Promise<FileList | null>;
    /** Renames it as `person` (title and/or slug; "" or null goes back to following): its open tabs follow. The caller checks they may. */
    rename(doc: Route, person: { id: string; name: string }, patch: { title?: string | null; slug?: string | null }): Promise<NameAnswer>;
    /** Its comments: a list, or a change (document/api/comments.ts). The caller checks what the person may do. */
    comments(doc: Route, call: CommentCall): Promise<CommentAnswer>;
    /** Deletes a document (its host takes it out of the directory too); false if it had no host. */
    delete(doc: Route): Promise<boolean>;
    /** `owner`'s documents, most recently changed first; with `ids`, only those of them; `view`: another of their lists. */
    list(owner: string, o?: { ids?: readonly string[]; view?: ListView }): Promise<Listed[]>;
    /** Hands a request to the document's host, its path already the one inside the document. */
    fetch(doc: Route, request: Request): Promise<Response>;
    /**
     * A viewer's page, in one call to the document's host (document/life/document.ts, view): what `who` may do (`anyone`:
     * one everyone may view), which file the address `page` is, the version viewers see, and the file's text unless the caller
     * has that version (`have`). Null if there's no such document. Asks the database nothing.
     */
    view(id: string, who: Who | null, opts: { page: string; anyone?: boolean }): Promise<ViewAnswer | null>;
  };
}

/**
 * A document's object doesn't know a request: it still runs the code from before a deploy (it moves to the new code
 * when it restarts, some minutes later). The request can go again then.
 */
export class DocumentBehind extends Error {
  /** Its kind, among an operation's refusals (server/operations/operation.ts). */
  readonly _tag = "DocumentBehind";
  readonly status = 503;
  constructor(readonly request: string) {
    super("This document still runs the code from before the last update. Try again in a minute.");
  }
}

/**
 * The document's object restarted for an update while it ran a call that does not go again by itself (a write, or one
 * that failed three times: worker/objects/document-door.ts). A 503 too, as DocumentBehind: try again, after a look.
 */
export class DocumentReset extends DocumentBehind {
  constructor(request: string) {
    super(request);
    this.message = "This document restarted for an update during the call, which may or may not have been done. Look, then try again.";
  }
}

/** Who a session is, to the directory's `may`. */
export const whoOf = (session: Session): Who => ({
  login: session.login.toLowerCase(),
  ...(session.admin ? { admin: true } : {}),
  ...(session.onlyDoc != null ? { onlyDoc: session.onlyDoc } : {}),
  // An agent with their token acts for them: what it does is theirs, via it (and its grant id).
  // The server's browser runs an agent's code: an agent's too.
  ...(session.agent ? { via: VIA.token(session.agent.label), grant: session.agent.id } : session.view ? { via: VIA.view } : {}),
});

/**
 * Whether the deploy facts are a Cloudflare deploy's (they name its account; AWS's name `aws`): Cloudflare's edge is in
 * front of the server then. With no facts, no: a server run any other way trusts no header of Cloudflare's.
 */
export const cloudflareOf = (facts: unknown): boolean => typeof (facts as { account?: unknown } | null)?.account == "string";

/** The app's host in the deploy facts (ERGA_DEPLOY JSON: Cloudflare domain/workers.dev or AWS aws.app), or null. */
export const appOf = (facts: unknown): string | null => {
  const f = (facts && typeof facts == "object" ? facts : {}) as {
    app?: { kind?: string; hostname?: unknown };
    worker?: unknown;
    subdomain?: unknown;
    aws?: { app?: unknown };
  };
  if (f.app?.kind == "domain" && typeof f.app.hostname == "string" && f.app.hostname) return f.app.hostname.toLowerCase();
  if (f.app?.kind == "workers.dev" && typeof f.worker == "string" && typeof f.subdomain == "string")
    return `${f.worker}.${f.subdomain}.workers.dev`;
  if (typeof f.aws?.app == "string" && f.aws.app) return f.aws.app.toLowerCase();
  return null;
};
