// Oracles for Document Model (access, names, content).
// Owned modules: document/model/access.ts, document/model/names.ts, document/model/content.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { ChangeSet, Text } from "@codemirror/state";
import * as Y from "yjs";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { accessOf, askerFrom, endsFrom, personOf, viaOf, type Role } from "../../../document/model/access.ts";
import {
  agentName,
  applyChanges,
  authorOf,
  authors,
  deltaToChanges,
  DocSet,
  EDITORS_READ_VERSIONS,
  folders,
  hasSeen,
  introduce,
  isTextPath,
  roomInfo,
  stamp,
  stateVector,
  putAsset,
  putText,
} from "../../../document/model/content.ts";
import {
  addressOf,
  HOME_ADDRESS,
  HOME_OWNER,
  NameError,
  nameOf,
  namingFor,
  type NamedRow,
  type NamesDirectory,
} from "../../../document/model/names.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";
import { toyAccessOf, toyAddressOf, toyAskerFrom, toyNameOf, toyPersonOf, toyViaOf } from "./toy.ts";

// 1. Access & Names differential (`document/model/access.ts`, `document/model/names.ts`)
// ============================================================================

const AccessNamesSchema = Schema.Struct({
  whoHeader: Schema.Literals([
    "missing",
    "null",
    '{"login":"ada"}',
    '{"login":"ada","by":"token","admin":true}',
    '{"by":"no-login"}',
    "not-json",
    "[]",
  ]),
  personHeader: Schema.Literals([
    "missing",
    '{"id":"u1","name":"Ada"}',
    '{"id":"u2","name":"Bo","avatar":"https://example.com/a.png"}',
    '{"id":"u3","name":"Cy","avatar":123}',
    '{"id":42,"name":"Bad"}',
    "null",
    "{broken",
  ]),
  viaHeader: Schema.Literals(["missing", '""', '"their agent"', '"a shared agent"', "123", "{bad"]),
  endsHeader: Schema.Literals(["missing", "", "soon", "Infinity", "1800000000000"]),
  role: Schema.Literals(["owner", "editor", "commenter", "viewer", "none"]),
  owner: Schema.Literals(["ada", HOME_OWNER, "bo"]),
  slug: Schema.Literals(["trip", "home", "notes-2"]),
  titleSet: Schema.Boolean,
  slugSet: Schema.Boolean,
  dirMode: Schema.Literals(["ok", "missing", "nameError", "plainError", "stringThrow"]),
});
type AccessNamesCase = typeof AccessNamesSchema.Type;

function makeNamingRow(c: AccessNamesCase): NamedRow {
  return { id: "doc1", owner: c.owner, title: "My Page", slug: c.slug, titleSet: c.titleSet, slugSet: c.slugSet };
}

function runToyAccessNames(c: AccessNamesCase) {
  const asker = toyAskerFrom(c.whoHeader === "missing" ? null : c.whoHeader);
  const person = toyPersonOf(c.personHeader === "missing" ? null : c.personHeader);
  const via = toyViaOf(c.viaHeader === "missing" ? undefined : c.viaHeader);
  // A sign-in's end is a number of milliseconds, or none.
  const ends = c.endsHeader === "1800000000000" ? 1_800_000_000_000 : null;
  const access = toyAccessOf(c.role === "none" ? null : (c.role as Role));
  const row = makeNamingRow(c);
  const addr = toyAddressOf(row);
  const docName = toyNameOf(row);

  const get =
    c.dirMode === "ok"
      ? { ok: true, value: docName }
      : c.dirMode === "missing"
        ? { ok: false, isNameError: true, message: "This document isn't in the directory." }
        : c.dirMode === "nameError"
          ? { ok: false, isNameError: true, message: "taken" }
          : c.dirMode === "plainError"
            ? { ok: false, isNameError: true, message: "db down" }
            : { ok: false, isNameError: true, message: "raw fail" };

  const set =
    c.dirMode === "ok" || c.dirMode === "missing"
      ? { ok: true, value: toyNameOf({ ...row, title: "New Title" }), pt: "Heading 1" }
      : c.dirMode === "nameError"
        ? { ok: false, isNameError: true, message: "taken" }
        : c.dirMode === "plainError"
          ? { ok: false, isNameError: true, message: "db down" }
          : { ok: false, isNameError: true, message: "raw fail" };

  return { asker, person, via, ends, access, addr, docName, get, set, homeAddr: HOME_ADDRESS };
}

async function driveRealAccessNames(c: AccessNamesCase, observe: (cp: string, val: unknown) => void): Promise<void> {
  const h = new Headers();
  if (c.whoHeader !== "missing") h.set(DOC_HEADERS.who, c.whoHeader);
  if (c.personHeader !== "missing") h.set(DOC_HEADERS.person, c.personHeader);
  if (c.endsHeader !== "missing") h.set(DOC_HEADERS.ends, c.endsHeader);

  const asker = askerFrom(h);
  const person = personOf(h);
  const via = viaOf(c.viaHeader === "missing" ? undefined : c.viaHeader);
  const access = accessOf(c.role === "none" ? null : (c.role as Role));

  const row = makeNamingRow(c);
  const addr = addressOf(row);
  const docName = nameOf(row);

  let lastPageTitle: string | null = null;
  const dir: NamesDirectory = {
    get: async () => {
      if (c.dirMode === "missing") return null;
      if (c.dirMode === "nameError") throw new NameError({ message: "taken" });
      if (c.dirMode === "plainError") throw new Error("db down");
      if (c.dirMode === "stringThrow") throw "raw fail";
      return row;
    },
    rename: async (_id, patch, pt) => {
      lastPageTitle = pt;
      if (c.dirMode === "nameError") throw new NameError({ message: "taken" });
      if (c.dirMode === "plainError") throw new Error("db down");
      if (c.dirMode === "stringThrow") throw "raw fail";
      return { doc: { ...row, title: patch.title ?? pt ?? row.title, slug: patch.slug ?? row.slug } };
    },
  };
  const naming = namingFor(dir, "doc1", async () => "Heading 1");
  const getRes = await Effect.runPromise(Effect.result(naming.get()));
  const setRes = await Effect.runPromise(Effect.result(naming.set({ title: "New Title" })));

  observe("out", {
    asker,
    person,
    via,
    ends: endsFrom(h) ?? null,
    access,
    addr,
    docName,
    get:
      getRes._tag === "Success"
        ? { ok: true, value: getRes.success }
        : { ok: false, isNameError: getRes.failure instanceof NameError, message: getRes.failure.message },
    set:
      setRes._tag === "Success"
        ? { ok: true, value: setRes.success, pt: lastPageTitle }
        : { ok: false, isNameError: setRes.failure instanceof NameError, message: setRes.failure.message },
    homeAddr: HOME_ADDRESS,
  });
}

defineOracle<AccessNamesCase, AccessNamesCase, ReturnType<typeof runToyAccessNames>>({
  id: "workspace.access-names",
  owns: ["document/model/access.ts", "document/model/names.ts"],
  law: {
    id: "workspace.access-names",
    statement:
      "Header parsers (askerFrom, personOf, viaOf, endsFrom: a number of milliseconds or none), role accessOf, addressOf (including HOME_OWNER -> /_home), nameOf, and namingFor match their pure specifications.",
    authority: "document/model/access.ts, document/model/names.ts",
  },
  arbitrary: Arbitrary.schema(AccessNamesSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "home-owner-and-valid-headers",
        history: {
          whoHeader: '{"login":"ada","by":"token","admin":true}',
          personHeader: '{"id":"u2","name":"Bo","avatar":"https://example.com/a.png"}',
          viaHeader: '"their agent"',
          endsHeader: "1800000000000",
          role: "owner",
          owner: HOME_OWNER,
          slug: "home",
          titleSet: true,
          slugSet: false,
          dirMode: "ok",
        },
      },
      {
        name: "editor-and-avatar-non-string",
        history: {
          whoHeader: '{"login":"ada"}',
          personHeader: '{"id":"u3","name":"Cy","avatar":123}',
          viaHeader: '"a shared agent"',
          endsHeader: "soon",
          role: "editor",
          owner: "ada",
          slug: "trip",
          titleSet: false,
          slugSet: true,
          dirMode: "nameError",
        },
      },
      {
        name: "malformed-headers-and-missing-dir",
        history: {
          whoHeader: "not-json",
          personHeader: "{broken",
          viaHeader: '""',
          endsHeader: "",
          role: "commenter",
          owner: "ada",
          slug: "trip",
          titleSet: false,
          slugSet: true,
          dirMode: "missing",
        },
      },
      {
        name: "viewer-and-plain-error",
        history: {
          whoHeader: "null",
          personHeader: "null",
          viaHeader: "123",
          endsHeader: "missing",
          role: "viewer",
          owner: "bo",
          slug: "notes-2",
          titleSet: true,
          slugSet: true,
          dirMode: "plainError",
        },
      },
      {
        name: "string-throw-and-none-role",
        history: {
          whoHeader: "missing",
          personHeader: "missing",
          viaHeader: "missing",
          endsHeader: "Infinity",
          role: "none",
          owner: "bo",
          slug: "notes-2",
          titleSet: false,
          slugSet: false,
          dirMode: "stringThrow",
        },
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealAccessNames },
    { name: "toy", kind: "toy", drive: (c, o) => o("out", runToyAccessNames(c)) },
  ],
  differential: { against: ["real", "toy"] },
  model: (c) => runToyAccessNames(c),
  check: (_p, trace, expected) =>
    differs("workspace.access-names", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// ============================================================================
// 2. Content helpers (`document/model/content.ts`)
// ============================================================================

const ContentSchema = Schema.Struct({
  base: Schema.Literals(["hello world again", "line1\nline2\nline3", "abcdef", ""]),
  from: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
  delLen: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  ins: Schema.Literals(["", "XYZ", "a\nb", "1"]),
  twoChanges: Schema.Boolean,
  deleteOnlyStamp: Schema.Boolean,
  path: Schema.Literals(["index.html", "a.ts", "doc.typ", "paper.tex", "pic.png", "data.bin", "STYLE.CSS"]),
});
type ContentCase = typeof ContentSchema.Type;

const realContentTarget: OracleTarget<ContentCase> = {
  name: "real",
  kind: "real",
  drive(c, observe) {
    const doc1 = new DocSet();
    const doc2 = new DocSet();
    const doc3 = new DocSet(); // Unregistered client
    const author = { user: "ada", name: "Ada", color: "#12a594", kind: "person" as const };
    const otherAuthor = { user: "bo", name: "Bo", color: "#ff0000", kind: "person" as const };
    introduce(doc1.tree, author);
    introduce(doc2.tree, otherAuthor);
    const t = new Y.Text(c.base);
    doc1.transact(() => {
      putText(doc1, "index.html", t);
      putAsset(doc1, "pic.png", "h1");
      folders(doc1).set("sub", true);
      roomInfo(doc1).set("epoch", "e1");
    });

    // Verify exact underlying Yjs map names!
    const idOf = (path: string) => [...doc1.tree.getMap<string>("paths")].find(([, p]) => p === path)?.[0] ?? "";
    const exactMapNames =
      doc1.tree.getMap("files").has(idOf("index.html")) &&
      doc1.tree.getMap("assets").get(idOf("pic.png")) === "h1" &&
      doc1.tree.getMap("authors").has(String(doc1.clientID)) &&
      doc1.tree.getMap("folders").get("sub") === true &&
      doc1.tree.getMap("room").get("epoch") === "e1";

    // Sync doc1 <-> doc2 so doc1 has TWO known clients in its state vector!
    Y.applyUpdate(doc2.tree, Y.encodeStateAsUpdate(doc1.tree));
    Y.applyUpdate(doc1.tree, Y.encodeStateAsUpdate(doc2.tree));
    const sv1Before = stateVector(doc1);
    const seenSynced = hasSeen(doc2, sv1Before) === true;

    // Unknown client (doc3) edit synced into doc1 -> authorOf must return null (not another client)!
    let unknownTxAuthor: unknown = "unset";
    const unknownHandler = (tr: Y.Transaction) => {
      unknownTxAuthor = authorOf(doc1.tree, tr);
    };
    doc1.tree.on("afterTransaction", unknownHandler);
    doc3.transact(() => roomInfo(doc3).set("anon", "1"));
    Y.applyUpdate(doc1.tree, Y.encodeStateAsUpdate(doc3.tree));
    doc1.tree.off("afterTransaction", unknownHandler);
    const unknownClientNull = unknownTxAuthor === null;

    const from = Math.min(c.from, c.base.length);
    const to = Math.min(from + c.delLen, c.base.length);
    const ins = c.deleteOnlyStamp ? "" : c.ins;
    const specs: { from: number; to: number; insert: string }[] = [{ from, to, insert: ins }];
    if (c.twoChanges && c.base.length >= to + 3) {
      specs.push({ from: to + 1, to: to + 3, insert: c.deleteOnlyStamp ? "" : "Q" });
    }
    const cs = ChangeSet.of(specs, c.base.length);
    const cmDoc = Text.of(c.base.split("\n"));
    const expectedText = cs.apply(cmDoc).toString();

    let observedDelta: ChangeSet | null = null;
    t.observe((ev) => {
      observedDelta = deltaToChanges(ev.delta, c.base.length);
    });

    let txAuthor: unknown = null;
    doc1.tree.on("afterTransaction", (tr) => {
      const a = authorOf(doc1.tree, tr);
      if (a) txAuthor = a;
    });

    let applyRes = { inserted: false, deleted: false };
    doc1.transact(() => {
      applyRes = applyChanges(t, cs);
      if (c.deleteOnlyStamp && !applyRes.inserted && applyRes.deleted) stamp(doc1.tree, author);
    });

    const textMatches = t.toString() === expectedText;
    const expectedInserted = specs.some((s) => s.insert.length > 0);
    const expectedDeleted = specs.some((s) => s.to > s.from);
    const flagsMatch = applyRes.inserted === expectedInserted && applyRes.deleted === expectedDeleted;
    const deltaRoundtrip =
      observedDelta == null ? expectedText === c.base : (observedDelta as ChangeSet).apply(cmDoc).toString() === expectedText;

    const didChange = expectedInserted || (c.deleteOnlyStamp && expectedDeleted);
    const authorMatched = !didChange || (txAuthor != null && (txAuthor as { user: string }).user === "ada");

    // Verify strict boolean `false` from hasSeen before sync, and `true` after sync!
    const sv1After = stateVector(doc1);
    const unseenBeforeSync = !didChange || hasSeen(doc2, sv1After) === false;
    Y.applyUpdate(doc2.tree, Y.encodeStateAsUpdate(doc1.tree));
    const seenAfterSync = hasSeen(doc2, sv1After) === true;

    const textExt = /\.(html?|md|markdown|css|js|mjs|cjs|ts|json|svg|txt|xml|csv|ya?ml|toml|typ|tex)$/i.test(c.path);
    const pathMatch = isTextPath(c.path) === textExt;
    const agentNameOk = agentName("Ada") === "Ada’s agent";
    const mapsOk = authors(doc1.tree).get(String(doc1.clientID))?.user === "ada" && roomInfo(doc1).get("epoch") === "e1";
    const versionsMsgOk = EDITORS_READ_VERSIONS.includes("edit");

    observe("out", {
      exactMapNames,
      seenSynced,
      unknownClientNull,
      textMatches,
      flagsMatch,
      deltaRoundtrip,
      authorMatched,
      unseenBeforeSync,
      seenAfterSync,
      pathMatch,
      agentNameOk,
      mapsOk,
      versionsMsgOk,
    });
  },
};

defineOracle<ContentCase, ContentCase, Record<string, boolean>>({
  id: "workspace.content",
  owns: ["document/model/content.ts"],
  law: {
    id: "workspace.content",
    statement:
      "applyChanges (including multi-hunk adj) and deltaToChanges agree with CodeMirror ChangeSet, stamp attributes delete-only transactions, authorOf skips unadvanced/unknown clients, and stateVector/hasSeen return strict booleans.",
    authority: "document/model/content.ts",
  },
  arbitrary: Arbitrary.schema(ContentSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "delete-only-stamped",
        history: { base: "hello world again", from: 0, delLen: 4, ins: "", twoChanges: true, deleteOnlyStamp: true, path: "doc.typ" },
      },
      {
        name: "two-hunk-replace-multiline",
        history: { base: "line1\nline2\nline3", from: 1, delLen: 3, ins: "XYZ", twoChanges: true, deleteOnlyStamp: false, path: "pic.png" },
      },
      {
        name: "empty-noop",
        history: { base: "", from: 0, delLen: 0, ins: "", twoChanges: false, deleteOnlyStamp: false, path: "STYLE.CSS" },
      },
    ],
  },
  targets: [realContentTarget],
  model: () => ({
    exactMapNames: true,
    seenSynced: true,
    unknownClientNull: true,
    textMatches: true,
    flagsMatch: true,
    deltaRoundtrip: true,
    authorMatched: true,
    unseenBeforeSync: true,
    seenAfterSync: true,
    pathMatch: true,
    agentNameOk: true,
    mapsOk: true,
    versionsMsgOk: true,
  }),
  check: (_p, trace, expected) => differs("workspace.content", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
