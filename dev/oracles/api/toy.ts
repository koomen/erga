// Pure executable toy model of Erga System 5: API, Operations, Rule 1 Authz, Route Dispatch, and MCP.
// Zero IO, zero production runtime imports.

export type ToyScope = "document" | "documents" | "admin";
export type ToyDocRole = "owner" | "editor" | "commenter" | "viewer" | "none";
export type ToyAction = "open" | "edit" | "rename" | "share" | "delete" | "comment";
export type ToyRouteRow = { readonly method: string; readonly path: string; readonly id: string };
export type ToyPrincipal = { kind: "signedOut" } | { kind: "browser"; login: string } | { kind: "token"; grantId: string };
export type ToyGrant = { id: string; login: string; scope: ToyScope; docId: string | null; revoked: boolean };
export type ToyDoc = {
  id: string;
  owner: string;
  slug: string;
  scratch: boolean;
  perms: Record<string, Exclude<ToyDocRole, "owner" | "none">>;
};
export type ToyAdmitted = { login: string; isAgent: boolean; adminCap: boolean; onlyDoc: string | null };
export type ToyHttpRes = {
  status: number;
  ok: boolean;
  bodyOk?: boolean;
  wwwAuth?: boolean;
  invalidToken?: boolean;
  errorTag?: string;
  body?: unknown;
};

export const TOY_ORIGIN = "http://localhost";
export const TOY_MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const TOY_KINDS = ["skill", "documents", "read", "edit", "page", "settings", "people"] as const;
const ROLE_ALLOWS: Record<ToyDocRole, string> = { owner: "oersdc", editor: "oersc", commenter: "oc", viewer: "o", none: "" };
const ACT_CODE: Record<ToyAction, string> = { open: "o", edit: "e", rename: "r", share: "s", delete: "d", comment: "c" };

// "name:kind[:flags(a=admin,w=wide,f=feedback,s=shared)][:docAction]"
export const TOY_OPS =
  "skill:skill list_documents:documents:w create_document:documents:w save_document:documents::delete rename_document:documents::rename share_document:documents::share set_publishing:documents:a:edit publish_document:documents:a:edit request_access:documents:w archive_document:documents::open unarchive_document:documents::open delete_document:documents::delete whoami:documents revoke:documents:w send_feedback:documents:wf read:read:s:open ls:read:s:open comments:read::comment edit:edit::edit write:edit::edit comment:edit::comment view_page:page::open settings:settings:a set_setting:settings:a people:people:a set_user:people:a"
    .split(" ")
    .map((s) => {
      const [name, kind, f = "", act] = s.split(":");
      return {
        name: name!,
        kind: kind!,
        admin: f.includes("a"),
        wide: f.includes("w"),
        feedback: f.includes("f"),
        shared: f.includes("s"),
        act: (act || undefined) as ToyAction | undefined,
      };
    });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const parseJson = (s: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
};
const fail = (status: number, extra: Partial<ToyHttpRes> = {}): ToyHttpRes => ({
  status,
  ok: false,
  bodyOk: false,
  wwwAuth: status === 401,
  ...extra,
});
const okRes = (body?: unknown): ToyHttpRes => ({
  status: 200,
  ok: true,
  bodyOk: true,
  wwwAuth: false,
  ...(body !== undefined ? { body } : {}),
});

export function compileRoutePattern(path: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const parts = path.split(/(<[^>]+>|:\w+)/);
  const src = parts
    .map((p, i) =>
      i % 2 === 0
        ? p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : (names.push(p.replace(/^[<:]|>$/g, "")), i === parts.length - 2 && parts[i + 1] === "" ? "(.+)" : "([^/]+)")
    )
    .join("");
  return { re: new RegExp(`^${src}$`), names };
}

export function matchRoute<R extends ToyRouteRow>(
  rows: readonly R[],
  method: string,
  path: string
): { route: R; params: Record<string, string> } | null {
  for (const route of rows) {
    if (route.method !== method) continue;
    const { re, names } = compileRoutePattern(route.path);
    const m = re.exec(path);
    if (m) return { route, params: Object.fromEntries(names.map((n, i) => [n, m[i + 1] ?? ""])) };
  }
  return null;
}

export const matchRouteAt = <R extends ToyRouteRow>(rows: readonly R[], path: string): R | null =>
  rows.find((r) => compileRoutePattern(r.path).re.test(path)) ?? null;

export class ToyApi {
  readonly users = new Map<string, { admin: boolean; allowed: boolean }>();
  readonly docs = new Map<string, ToyDoc>();
  readonly grants = new Map<string, ToyGrant>();
  feedbackOn = true;
  private seq = 0;

  addUser = (login: string, admin = false) => void this.users.set(login.toLowerCase(), { admin, allowed: true });
  setAdmin = (login: string, admin: boolean) => {
    const u = this.users.get(login.toLowerCase());
    if (u) u.admin = admin;
  };
  addDoc = (id: string, owner: string, slug: string, scratch = false) => {
    const d: ToyDoc = { id, owner: owner.toLowerCase(), slug: slug.toLowerCase(), scratch, perms: {} };
    this.docs.set(id, d);
    return d;
  };
  shareDoc = (id: string, login: string, role: ToyDocRole) => {
    const d = this.docs.get(id);
    if (d) {
      if (role === "none" || role === "owner") delete d.perms[login.toLowerCase()];
      else d.perms[login.toLowerCase()] = role;
    }
  };
  roleOf = (login: string, doc: ToyDoc): ToyDocRole => (doc.owner === login ? "owner" : (doc.perms[login] ?? "none"));
  revokeGrant = (id: string) => {
    const g = this.grants.get(id);
    if (!g || g.revoked) return false;
    g.revoked = true;
    return true;
  };
  actsAsAdmin = (s: ToyAdmitted) => s.adminCap && (this.users.get(s.login)?.admin ?? false);
  offered = (op: (typeof TOY_OPS)[number], s: ToyAdmitted) =>
    !(op.wide && s.onlyDoc !== null) && !(op.admin && !this.actsAsAdmin(s)) && !(op.feedback && !this.feedbackOn);

  mintGrant(
    p: ToyPrincipal,
    scope: ToyScope,
    docId: string | null = null,
    origin: string | null = TOY_ORIGIN
  ): { status: number; grant?: ToyGrant } {
    if (p.kind !== "browser" || origin !== TOY_ORIGIN) return { status: 403 };
    const login = p.login.toLowerCase();
    const u = this.users.get(login);
    if (!u?.allowed) return { status: 403 };
    if (scope === "admin" && !u.admin) return { status: 400 };
    if (scope === "document" && (!docId || !this.docs.has(docId) || this.roleOf(login, this.docs.get(docId)!) === "none"))
      return { status: 400 };
    const grant: ToyGrant = { id: `g${++this.seq}`, login, scope, docId: scope === "document" ? docId : null, revoked: false };
    this.grants.set(grant.id, grant);
    return { status: 200, grant };
  }

  setGrantScope(p: ToyPrincipal, grantId: string, scope: "documents" | "admin", origin: string | null = TOY_ORIGIN): number {
    if (p.kind !== "browser" || origin !== TOY_ORIGIN) return 403;
    const login = p.login.toLowerCase();
    const u = this.users.get(login);
    if (!u || (scope === "admin" && !u.admin)) return 403;
    const g = this.grants.get(grantId);
    if (!g || g.revoked || g.login !== login) return 404;
    if (g.scope === "document") return 403;
    g.scope = scope;
    return 200;
  }

  admit(p: ToyPrincipal): { session: ToyAdmitted | null; refusedAgent: boolean } {
    if (p.kind === "signedOut") return { session: null, refusedAgent: false };
    if (p.kind === "browser") {
      const login = p.login.toLowerCase();
      return {
        session: this.users.get(login)?.allowed ? { login, isAgent: false, adminCap: true, onlyDoc: null } : null,
        refusedAgent: false,
      };
    }
    const g = this.grants.get(p.grantId);
    if (!g || g.revoked || !this.users.get(g.login)?.allowed) return { session: null, refusedAgent: true };
    return {
      session: { login: g.login, isAgent: true, adminCap: g.scope === "admin", onlyDoc: g.scope === "document" ? (g.docId ?? "-") : null },
      refusedAgent: false,
    };
  }

  toolsList(s: ToyAdmitted) {
    const avail = TOY_OPS.filter((o) => this.offered(o, s));
    return TOY_KINDS.flatMap((k) => {
      const m = avail.filter((o) => o.kind === k);
      return m.length ? [{ name: k, ops: m.map((x) => x.name), admin: m.every((x) => x.admin) }] : [];
    });
  }

  private resolveDoc(s: ToyAdmitted, ref: unknown): { status: number; doc?: ToyDoc; shared?: boolean } {
    if (typeof ref !== "string" || !ref.trim()) return { status: 400 };
    let p = ref.trim();
    try {
      p = new URL(p).pathname;
    } catch {
      p = p.replace(/[?#].*$/, "");
    }
    const parts = p.split("/").filter(Boolean);
    if (`/${parts.join("/")}` === "/erga/shared") return { status: 200, shared: true };
    const all = [...this.docs.values()];
    const doc =
      parts.length >= 2
        ? parts[0] === "d"
          ? this.docs.get(parts[1]!)
          : all.find((d) => d.owner === parts[0]!.toLowerCase() && (d.slug === parts[1]!.toLowerCase() || d.id === parts[1]!))
        : parts.length === 1
          ? (this.docs.get(parts[0]!) ?? all.find((d) => d.owner === s.login && d.slug === parts[0]!.toLowerCase()))
          : undefined;
    return !doc ? { status: 404 } : s.onlyDoc !== null && doc.id !== s.onlyDoc ? { status: 403 } : { status: 200, doc };
  }

  runOp(s: ToyAdmitted, rawName: string, args: Record<string, unknown>): ToyHttpRes {
    let opName = rawName;
    if ((TOY_KINDS as readonly string[]).includes(rawName)) {
      const kind = this.toolsList(s).find((k) => k.name === rawName);
      if (!kind) return fail(403);
      opName = typeof args.op === "string" ? args.op : kind.ops[0]!;
      if (!kind.ops.includes(opName)) return fail(TOY_OPS.some((o) => o.name === opName && o.kind === rawName) ? 403 : 400);
    }
    const op = TOY_OPS.find((o) => o.name === opName);
    if (!op) return fail(404);
    if (!this.offered(op, s)) return fail(403);
    if (op.name === "skill") return okRes("Erga manual");
    if (op.name === "whoami")
      return Object.keys(args).some((k) => k !== "limit" && k !== "offset")
        ? fail(400)
        : okRes({ login: s.login, adminPower: this.actsAsAdmin(s), wide: s.onlyDoc === null });
    if (op.name === "list_documents") return args.all === true && !this.actsAsAdmin(s) ? fail(403) : okRes();
    if (op.name === "create_document") {
      if (args.scratch === true && args.slug) return fail(400);
      const id = `doc${++this.seq}`;
      this.addDoc(id, s.login, typeof args.slug === "string" && args.slug ? args.slug : id, args.scratch === true);
      return okRes({ id });
    }
    if (op.name === "request_access") {
      const r = this.resolveDoc(s, args.document);
      return r.shared ? fail(403) : !r.doc ? fail(r.status) : this.roleOf(s.login, r.doc) !== "none" ? fail(409) : okRes();
    }
    if (op.name === "send_feedback") return typeof args.text === "string" && args.text.trim() ? okRes() : fail(400);
    if (!op.act) return okRes();
    const r = this.resolveDoc(s, args.document);
    if (r.shared) return !op.shared ? fail(403) : args.path === "nope.html" ? fail(404) : okRes({ shared: true, text: "body" });
    if (!r.doc) return fail(r.status, r.status === 403 ? { errorTag: "onlyDoc" } : {});
    if (!ROLE_ALLOWS[this.roleOf(s.login, r.doc)].includes(ACT_CODE[op.act])) return fail(403, { errorTag: op.act });
    if (op.name === "save_document") {
      if (!r.doc.scratch) return fail(409);
      r.doc.scratch = false;
    }
    if (op.name === "read") return args.path === "nope.html" ? fail(400) : okRes({ docId: r.doc.id, text: "Alpha" });
    if (
      (op.name === "rename_document" && args.title === undefined && args.slug === undefined) ||
      (op.name === "write" && args.path == null && args.files == null)
    )
      return fail(400);
    if (op.name === "delete_document") this.docs.delete(r.doc.id);
    return okRes({ docId: r.doc.id });
  }

  adminRoute(p: ToyPrincipal, method: "GET" | "POST", origin: string | null = TOY_ORIGIN): number {
    const { session, refusedAgent } = this.admit(p);
    if (refusedAgent) return 401;
    if (!session) return method === "GET" ? 302 : 401;
    if (session.isAgent || !this.actsAsAdmin(session)) return method === "GET" ? 404 : 403;
    return method === "POST" && origin !== TOY_ORIGIN ? 403 : 200;
  }

  httpApi(req: {
    principal: ToyPrincipal;
    method: string;
    path: string;
    origin?: string | null;
    rawBody?: string;
    fromPage?: boolean;
  }): ToyHttpRes {
    const { session, refusedAgent } = this.admit(req.principal);
    if (refusedAgent) return fail(401, { invalidToken: true });
    const path = req.path.replace(/\/+$/, "") || "/";
    // Pages origin serves no API endpoints; all /api/* requests there are refused 403.
    if (req.fromPage) return fail(403);
    const method = path === "/mcp" ? "POST" : req.method === "HEAD" ? "GET" : req.method;
    if (method === "GET" && path === "/llms.txt") return okRes({ hasHttpApi: true });
    if (method === "GET" && path === "/api/tools") return session ? okRes({ tools: this.toolsList(session) }) : fail(401);
    if (method === "POST" && path.startsWith("/api/tools/")) {
      if (!session) return fail(401);
      const rawName = path.slice("/api/tools/".length);
      if (rawName.includes("/")) return fail(404);
      if (!session.isAgent && req.origin !== TOY_ORIGIN) return fail(403);
      let name: string;
      try {
        name = decodeURIComponent(rawName);
      } catch {
        return fail(400);
      }
      const parsed = !req.rawBody ? { ok: true as const, value: {} } : parseJson(req.rawBody);
      return !parsed.ok || (parsed.value != null && !isObj(parsed.value))
        ? fail(400)
        : this.runOp(session, name, (parsed.value ?? {}) as Record<string, unknown>);
    }
    if (path === "/mcp") {
      if (!session?.isAgent) return fail(401);
      if (req.method !== "POST") return { status: 405, ok: false };
      const parsed = parseJson(req.rawBody ?? "");
      if (!parsed.ok) return { status: 400, ok: false, body: { jsonrpc: "2.0", id: null, error: { code: -32700 } } };
      const batch = Array.isArray(parsed.value);
      if (batch && !(parsed.value as unknown[]).length) return okRes({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
      const answers = (batch ? (parsed.value as unknown[]) : [parsed.value]).map((m) => this.rpcOne(m, session)).filter(Boolean);
      return answers.length ? okRes(batch ? answers : answers[0]) : { status: 202, ok: true };
    }
    if (method === "POST" && path === "/api/upload") {
      if (!session?.isAgent) return fail(401);
      const parsed = parseJson(req.rawBody ?? "");
      if (!parsed.ok || !isObj(parsed.value)) return fail(400);
      const a = parsed.value;
      if (a.document) {
        const r = this.runOp(session, "write", { replace: true, ...a });
        return r.ok ? okRes({ updated: true }) : r;
      }
      if (!isObj(a.files) || !Object.keys(a.files).length) return fail(400);
      const r = this.runOp(session, "create_document", a);
      return r.ok ? okRes({ created: true }) : r;
    }
    return (path === "/api/tools" || path.startsWith("/api/tools/")) && !session ? fail(401) : fail(404);
  }

  private rpcOne(raw: unknown, s: ToyAdmitted): Record<string, unknown> | null {
    const idRaw = isObj(raw) ? raw.id : undefined;
    const validId =
      idRaw === undefined || idRaw === null || typeof idRaw === "string" || (typeof idRaw === "number" && Number.isFinite(idRaw));
    if (!isObj(raw) || raw.jsonrpc !== "2.0" || !validId || typeof raw.method !== "string")
      return { jsonrpc: "2.0", id: validId ? (idRaw ?? null) : null, error: { code: -32600 } };
    const { id, method, params } = raw as { id?: string | number | null; method: string; params?: Record<string, unknown> };
    if (id === undefined) return null;
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "initialize")
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (TOY_MCP_VERSIONS as readonly string[]).includes(String(params?.protocolVersion ?? ""))
            ? String(params?.protocolVersion)
            : TOY_MCP_VERSIONS[0],
          listChanged: false,
          serverInfo: { name: "erga" },
        },
      };
    if (method === "tools/list")
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this.toolsList(s).map((t) => ({ name: t.name, ops: t.ops, alwaysLoad: !t.admin && t.name !== "skill" })) },
      };
    if (method === "tools/call") {
      const args = params?.arguments ?? {};
      if (!isObj(args)) return { jsonrpc: "2.0", id, result: { isError: true } };
      const r = this.runOp(s, String(params?.name ?? ""), args);
      return { jsonrpc: "2.0", id, result: { isError: !r.ok, rawText: typeof r.body === "string" } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601 } };
  }
}
