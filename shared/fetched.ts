// The typefaces that the Typst engine asks for and no build holds. Not in shared/assets.ts: the editor's scripts import
// that file, and have no use for this list.

import { SHARED_BUILDS, type SharedPart } from "./assets.ts";

/**
 * The typefaces that are too large for the repository (Noto Serif for Chinese, Japanese and Korean, SIL OFL 1.1), as
 * shared parts by path. The Typst engine asks for one at /erga/<path> when a paper first has its script
 * (templates/shared/typst/worker.js). No build has their bytes, and the build's list does not name them: each one
 * is served from the instance's blob store, under its `sha256` (server/pages/assets.ts). Where the store lacks one,
 * the server gets it from `from` the first time it is asked for, checks it and keeps it (server/pages/fetched.ts).
 * Where that fails, its address is a 404 and the paper says that no typeface has the text, as on a plain server.
 */
export const FETCHED: Record<string, SharedPart & { sha256: string; at: string; from: string }> = Object.fromEntries(
  (
    [
      ["SC", "e8f396decc1f0963a016a989c3d8852e863d1350996f573860a80767c83a1cd3", 11625800],
      ["TC", "63515eb0622d589a2f4062e8757c598b3da3bffd053f69abd181c210158ef10c", 7936104],
      ["JP", "2c9a12dbd4f2408c4610c7ee84a108b62d7236c3775baed618c64d9cb44b2f04", 6210492],
      ["KR", "5ea012e15cb7eacc1f680aee1703f3b164791b1443ea3e52b65080cca5d179cf", 7669020],
    ] as const
  ).map(([region, sha256, size]) => [
    `typst/fonts/NotoSerif${region}-Regular.otf`,
    {
      size,
      type: "font/otf",
      about: "",
      sha256,
      at: `${SHARED_BUILDS}${sha256}/NotoSerif${region}-Regular.otf`,
      from: `https://raw.githubusercontent.com/notofonts/noto-cjk/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Serif/SubsetOTF/${region}/NotoSerif${region}-Regular.otf`,
    },
  ])
);
