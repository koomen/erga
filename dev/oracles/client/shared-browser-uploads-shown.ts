// What the uploads show a person (shared/browser/uploads.ts: sizes, alerts, rows, the page's files, problems and their
// fixes), expected and real: a part of the law `shared.browser.uploads-machine`, which ./shared-browser-uploads.ts
// defines (its `Survivors:` list is there).

import {
  agentAlert,
  agentKey,
  alertsOf,
  batchKey,
  elementOf,
  fileKey,
  neverCame,
  noPlace,
  pageOf,
  placeKey,
  problemOf,
  raiseTo,
  sizeText,
  swept,
  type State,
  type Up,
} from "../../../shared/browser/uploads.ts";

const MB = 1_000_000;

const REMOVE = { id: "remove", label: "Remove" };
const RAISE = { id: "raise", label: "Raise the limit to 100 MB", primary: true };
const RETRY = { id: "retry", label: "Try again", primary: true };
/** A batch's row for a file: a file that is done has no × any more. */
const row = (id: string, detail: string, state: "running" | "waiting" | "done", p: number) => ({
  id,
  title: id,
  detail,
  state,
  p,
  actions: state == "done" ? [] : [{ id: "cancel", label: "×" }],
});

/** What the views are expected to show (the model's words). */
export const SHOWN = {
  sizes: {
    tiny: "1 KB",
    kb: "86 KB",
    mbDec: "1.5 MB",
    mbWhole: "2 MB",
    mbBig: "64 MB",
    gb: "4.98 GB",
    gbWhole: "2 GB",
    mbExact: "1 MB",
    mbTens: "12 MB",
    gbExact: "1 GB",
  },
  raises: { r1: 50, r75: 100, r500: 500, r501: null },
  keys: { batch: "upload:7", file: "upload-file:a.png", agent: "upload-agent:a.png", place: "upload-place:a.png" },
  problems: {
    none: null,
    failedActions: ["retry", "remove"],
    sizeAdminActions: ["raise", "remove"],
    sizeAdminLabel: "Raise the limit to 100 MB",
    sizeNonAdminActions: ["remove"],
    sizeTooBigAdminActions: ["remove"],
    spaceTitle: "“big.zip” does not fit",
    otherLead: "Not added.",
  },
  shown: {
    active: {
      alerts: [
        {
          key: "upload:1",
          kind: "progress",
          source: "upload",
          title: "Uploading 6 files",
          // 500 KB + 2 MB + 3 MB are left (a file that pauses starts again from its first byte), at 100 KB a second.
          line: "6 files · 55 s left",
          head: "6 files · 55 s left",
          by: { name: "you", agent: false },
          // Half of 1 MB and of 3 MB went, and all of 500 KB, of 6.5 MB.
          p: 2_500_000 / 6_500_000,
          actions: [{ id: "cancel-all", label: "Cancel all" }],
          rows: [
            row("p1.png", "1 MB · 5 s left", "running", 0.5),
            row("p2.png", "1 KB · waiting", "waiting", 0),
            row("p3.png", "2 MB", "waiting", 0),
            row("p4.png", "3 MB · trying again", "waiting", 0.5),
            row("p5.png", "500 KB · uploaded", "done", 1),
            row("empty.txt", "1 KB · uploaded", "done", 1),
          ],
        },
        {
          key: "upload-file:bad.bin",
          kind: "error",
          source: "upload",
          title: "“bad.bin” is too large",
          detail: "it has 70 MB. The limit here is 50 MB.",
          actions: [RAISE, REMOVE],
        },
        {
          key: "upload-file:gone.bin",
          kind: "error",
          source: "upload",
          title: "“gone.bin” was not uploaded",
          detail: "the server failed. You can try again.",
          actions: [RETRY, REMOVE],
        },
        {
          key: "upload-file:nospace.zip",
          kind: "error",
          source: "upload",
          title: "“nospace.zip” does not fit",
          detail: "the files here have 4.98 GB. This file does not fit in the 5 GB.",
          actions: [REMOVE],
        },
        {
          key: "upload-file:docs",
          kind: "error",
          source: "upload",
          title: "“docs” was not added",
          detail: "A folder is at its path.",
          actions: [REMOVE],
        },
      ],
      ended: [],
    },
    // The files that are not in yet, on the page: a file that is done is not among them.
    activePage: [
      { path: "p1.png", p: 0.5, text: "5 s left" },
      { path: "p2.png", p: 0, text: "waiting" },
      { path: "p3.png", p: 0, text: "" },
      { path: "p4.png", p: 0.5, text: "trying again" },
      {
        path: "bad.bin",
        p: 0,
        text: "",
        problem: { lead: "Too large.", text: "bad.bin has 70 MB. The limit here is 50 MB.", actions: [RAISE, REMOVE] },
      },
      {
        path: "gone.bin",
        p: 0,
        text: "",
        problem: { lead: "Not uploaded.", text: "The server failed. You can try again.", actions: [RETRY, REMOVE] },
      },
      {
        path: "nospace.zip",
        p: 0,
        text: "",
        problem: { lead: "No space.", text: "The files here have 4.98 GB. This file does not fit in the 5 GB.", actions: [REMOVE] },
      },
      { path: "docs", p: 0, text: "", problem: { lead: "Not added.", text: "A folder is at its path.", actions: [REMOVE] } },
    ],
    activeNotAdmin: [REMOVE],
    // With the connection lost every file says so, whatever its state, and a batch of one counts it.
    offline: {
      alerts: [
        {
          key: "upload:1",
          kind: "progress",
          source: "upload",
          title: "Uploading solo.png",
          line: "1 file · waiting for the connection",
          head: "1 file · waiting for the connection",
          by: { name: "you", agent: false },
          p: 0.5,
          actions: [],
          rows: [row("solo.png", "1 KB · waiting for the connection", "waiting", 0.5)],
        },
        {
          key: "upload:2",
          kind: "progress",
          source: "upload",
          title: "Uploading 2 files",
          line: "2 files · waiting for the connection",
          head: "2 files · waiting for the connection",
          by: { name: "you", agent: false },
          p: 0,
          actions: [{ id: "cancel-all", label: "Cancel all" }],
          rows: [
            row("next.png", "2 KB · waiting for the connection", "waiting", 0),
            row("later.png", "3 KB · waiting for the connection", "waiting", 0),
          ],
        },
      ],
      ended: [],
    },
    offlinePage: ["solo.png", "next.png", "later.png"].map((path, i) => ({
      path,
      p: i ? 0 : 0.5,
      text: "waiting for the connection",
    })),
    speed: {
      alerts: [
        {
          key: "upload:1",
          kind: "progress",
          source: "upload",
          title: "Uploading 3 files",
          // 90 KB + 1 MB at 1 KB a second.
          line: "3 files · 18 min left",
          head: "3 files · 18 min left",
          by: { name: "you", agent: false },
          p: 190_000 / 1_280_000,
          actions: [{ id: "cancel-all", label: "Cancel all" }],
          rows: [
            // 90 s is "2 min", not "90 s".
            row("slow.bin", "180 KB · 2 min left", "running", 0.5),
            row("full.bin", "100 KB", "running", 1),
            row("new.bin", "1 MB · 17 min left", "running", 0),
          ],
        },
      ],
      ended: [],
    },
    alone: {
      alerts: [
        {
          key: "upload:1",
          kind: "progress",
          source: "upload",
          title: "Uploading new.bin",
          line: "new.bin",
          head: "1 file",
          by: { name: "you", agent: false },
          p: 0,
          actions: [],
          rows: [row("new.bin", "1 MB", "running", 0)],
        },
      ],
      ended: [],
    },
  },
  alertsEnded: [{ key: "upload:1", title: "1 file uploaded" }, { key: "upload:2" }],
  agentAlerts: {
    genericMine: {
      key: "upload-agent:dir/a.png",
      kind: "progress",
      source: "upload",
      title: "Uploading a.png",
      line: "a.png",
      head: "1 file",
      by: { name: "your agent", agent: true },
      p: 0,
      actions: [{ id: "cancel", label: "Cancel" }],
      rows: [{ ...row("dir/a.png", "1 KB", "waiting", 0), title: "a.png" }],
    },
    genericOther: {
      key: "upload-agent:a.png",
      kind: "progress",
      source: "upload",
      title: "Uploading a.png",
      line: "a.png · 5 s left",
      head: "1 file · 5 s left",
      by: { name: "Bob’s agent", agent: true },
      p: 0.5,
      actions: [{ id: "cancel", label: "Cancel" }],
      rows: [row("a.png", "1 KB · 5 s left", "running", 0.5)],
    },
    namedMine: "Alice, your agent",
    namedOther: {
      key: "upload-agent:a.png",
      kind: "progress",
      source: "upload",
      title: "Uploading a.png",
      line: "a.png",
      head: "1 file",
      by: { name: "Bob, Bob’s agent", agent: true },
      p: 0,
      actions: [{ id: "cancel", label: "Cancel" }],
      rows: [row("a.png", "1 KB", "running", 0)],
    },
    // All its bytes came: no time left to say.
    allGone: { line: "a.png", head: "1 file", p: 1, detail: "1 KB" },
  },
  neverCame: {
    key: "upload-agent:videos/clip.mp4",
    kind: "error",
    source: "upload",
    title: "“clip.mp4” never came",
    fixLabel: "Ask the agent again",
    actions: [REMOVE],
  },
  noPlace: {
    key: "upload-place:img/a.png",
    kind: "error",
    source: "upload",
    title: "“a.png” has no place on this page",
    fixLabel: "Ask the agent to place it",
    actions: [{ id: "copy", label: "Copy its address" }],
  },
  noPlaceWithWhyPoint: true,
  noPlacePlain: true,
  sweptSameRefWhenActive: true,
  sweptDropsDoneBatch: true,
  elements: {
    centeredP: { from: 9, to: 73 },
    inlineImg: { from: 3, to: 30 },
    anchorEscaped: { from: 4, to: 40 },
    missing: null,
  },
};

/** What they show. */
export function shownByUploads() {
  // problemOf checks
  const mkUp = (id: string, name: string, size: number, state: Up["state"]): Up => ({
    id,
    batch: 1,
    name,
    size,
    state,
    received: 0,
    samples: [],
    tries: 0,
  });
  const pFailed = problemOf(mkUp("f", "doc.pdf", 100, { t: "failed", why: "500" }), true)!;
  const pSizeAdmin = problemOf(mkUp("s", "vid.mp4", 75 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }), true)!;
  const pSizeUser = problemOf(mkUp("s", "vid.mp4", 75 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }), false)!;
  const pSizeHuge = problemOf(mkUp("h", "huge.bin", 600 * MB, { t: "refused", why: { t: "size", limitMb: 500 } }), true)!;
  const pSpace = problemOf(mkUp("sp", "big.zip", 100 * MB, { t: "refused", why: { t: "space", limitGb: 5, used: 4.98 * 1e9 } }), true)!;
  const pOther = problemOf(mkUp("o", "dir", 10, { t: "refused", why: { t: "other", text: "exists" } }), true)!;

  // What a person sees. One drop of files in every state, with the connection up: one sends at 100 KB a
  // second, one pauses with half its bytes gone on its last try, two are done (one with no bytes at all, one
  // whose samples are still there), and four can't go in.
  const sAct: State = {
    online: true,
    maxMb: 50,
    files: [
      {
        ...mkUp("p1.png", "p1.png", 1_000_000, { t: "sending" }),
        received: 500_000,
        samples: [
          [1000, 400_000],
          [2000, 500_000],
        ],
      },
      mkUp("p2.png", "p2.png", 0, { t: "waiting" }),
      mkUp("p3.png", "p3.png", 2_000_000, { t: "checking" }),
      { ...mkUp("p4.png", "p4.png", 3_000_000, { t: "pausing", next: "waiting" }), received: 1_500_000, tries: 1 },
      {
        ...mkUp("p5.png", "p5.png", 500_000, { t: "done" }),
        received: 500_000,
        samples: [
          [1000, 0],
          [2000, 500_000],
        ],
      },
      mkUp("empty.txt", "empty.txt", 0, { t: "done" }),
      mkUp("bad.bin", "bad.bin", 70 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }),
      mkUp("gone.bin", "gone.bin", 12_400_000, { t: "failed", why: "503" }),
      mkUp("nospace.zip", "nospace.zip", 100 * MB, { t: "refused", why: { t: "space", limitGb: 5, used: 4.98 * 1e9 } }),
      mkUp("docs", "docs", 10, { t: "refused", why: { t: "other", text: "A folder is at its path." } }),
    ],
  };
  // The connection is lost: a drop of one file, and a drop of two.
  const sOff: State = {
    online: false,
    maxMb: 50,
    files: [
      { ...mkUp("solo.png", "solo.png", 1000, { t: "waiting" }), received: 500 },
      { ...mkUp("next.png", "next.png", 2000, { t: "checking" }), batch: 2 },
      { ...mkUp("later.png", "later.png", 3000, { t: "pausing", next: "checking" }), batch: 2 },
    ],
  };
  // The edges of the speed and of the time left, at 5 s: 90 KB left at 1 KB a second (a sample of exactly 3 s
  // ago does not count); a file whose bytes all went, with two samples of the same moment; one that has just begun.
  const sSpeed: State = {
    online: true,
    maxMb: 50,
    files: [
      {
        ...mkUp("slow.bin", "slow.bin", 180_000, { t: "sending" }),
        received: 90_000,
        samples: [
          [2000, 0],
          [4000, 89_000],
          [5000, 90_000],
        ],
      },
      {
        ...mkUp("full.bin", "full.bin", 100_000, { t: "sending" }),
        received: 100_000,
        samples: [
          [5000, 90_000],
          [5000, 100_000],
        ],
      },
      mkUp("new.bin", "new.bin", 1_000_000, { t: "sending" }),
    ],
  };
  // One file that has just begun: no speed yet, so no time left.
  const sAlone: State = { online: true, maxMb: 50, files: [mkUp("new.bin", "new.bin", 1_000_000, { t: "sending" })] };

  const sEnded: State = {
    online: true,
    maxMb: 50,
    files: [
      { ...mkUp("done1", "done1", 10, { t: "done" }), batch: 1 },
      { ...mkUp("canc2", "canc2", 10, { t: "cancelled" }), batch: 2 },
    ],
  };
  const aEnded = alertsOf(sEnded, 2000, false).ended;

  const agGenMine = agentAlert("dir/a.png", { login: "alice", name: "Alice", via: "api", size: 1000, until: 1 }, 0, true);
  const agGenOther = agentAlert("a.png", { login: "bob", name: "Bob", via: "api", size: 1000, got: 500, until: 1 }, 100, false);
  const agNamedMine = agentAlert("a.png", { login: "alice", name: "Alice", size: 1000, got: 500, until: 1 }, 100, true);
  const agNamedOther = agentAlert("a.png", { login: "bob", name: "Bob", size: 0, got: 0, until: 1 }, 0, false);
  const agAllGone = agentAlert("a.png", { login: "alice", name: "Alice", size: 1000, got: 1000, until: 1 }, 100, true);

  const nc = neverCame("videos/clip.mp4");
  const npFull = noPlace("img/a.png", "read-only block", "about.html", { x: 10, y: 20 });
  const npPlain = noPlace("a.png", "", "index.html");
  const said = (r: ReturnType<typeof neverCame>) => ({
    key: r.key,
    kind: r.kind,
    source: r.source,
    title: r.title,
    fixLabel: r.fixLabel,
    actions: r.actions,
  });

  const sweptSameRefWhenActive = swept(sAct) === sAct;
  const sweptDropsDoneBatch = swept(sEnded).files.length === 0;

  const centeredHtml = `<p>hi</p>\n  <p style="text-align: center"><img alt="x" src="a+b.png"></p><p>z</p>`;
  const inlineHtml = `<p><img src="a+b.png" alt="y"></p>`;
  const linkHtml = `see <a href="a&amp;b&quot;c.pdf">a&b</a> ok`;

  return {
    sizes: {
      tiny: sizeText(10),
      kb: sizeText(86_000),
      mbDec: sizeText(1_500_000),
      mbWhole: sizeText(2_000_000),
      mbBig: sizeText(64_000_000),
      gb: sizeText(4_980_000_000),
      gbWhole: sizeText(2_000_000_000),
      mbExact: sizeText(1_000_000),
      mbTens: sizeText(12_400_000),
      gbExact: sizeText(1_000_000_000),
    },
    raises: { r1: raiseTo(1), r75: raiseTo(75 * MB), r500: raiseTo(500 * MB), r501: raiseTo(501 * MB) },
    keys: { batch: batchKey(7), file: fileKey("a.png"), agent: agentKey("a.png"), place: placeKey("a.png") },
    problems: {
      none: problemOf(mkUp("w", "w", 10, { t: "waiting" }), true),
      failedActions: pFailed.actions.map((a) => a.id),
      sizeAdminActions: pSizeAdmin.actions.map((a) => a.id),
      sizeAdminLabel: pSizeAdmin.actions[0].label,
      sizeNonAdminActions: pSizeUser.actions.map((a) => a.id),
      sizeTooBigAdminActions: pSizeHuge.actions.map((a) => a.id),
      spaceTitle: pSpace.title,
      otherLead: pOther.lead,
    },
    shown: {
      active: alertsOf(sAct, 2000, true),
      activePage: pageOf(sAct, 2000, true),
      activeNotAdmin: alertsOf(sAct, 2000, false).alerts.find((a) => a.key == fileKey("bad.bin"))?.actions,
      offline: alertsOf(sOff, 2000, false),
      offlinePage: pageOf(sOff, 2000, false),
      speed: alertsOf(sSpeed, 5000, false),
      alone: alertsOf(sAlone, 5000, false),
    },
    alertsEnded: aEnded,
    agentAlerts: {
      genericMine: agGenMine,
      genericOther: agGenOther,
      namedMine: agNamedMine.by?.name ?? "",
      namedOther: agNamedOther,
      allGone: { line: agAllGone.line, head: agAllGone.head, p: agAllGone.p, detail: agAllGone.rows?.[0]?.detail },
    },
    neverCame: said(nc),
    noPlace: said(npFull),
    noPlaceWithWhyPoint: (npFull.detail?.includes("read-only block") ?? false) && (npFull.fix?.includes("(10, 20)") ?? false),
    noPlacePlain: !(npPlain.detail?.includes("The page gave this reason") ?? true) && !(npPlain.fix?.includes("at the point") ?? true),
    sweptSameRefWhenActive,
    sweptDropsDoneBatch,
    elements: {
      centeredP: elementOf(centeredHtml, "a+b.png"),
      inlineImg: elementOf(inlineHtml, "a+b.png"),
      anchorEscaped: elementOf(linkHtml, 'a&b"c.pdf'),
      missing: elementOf("<p>nothing</p>", "missing.png"),
    },
  };
}
