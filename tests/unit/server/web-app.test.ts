// Erga as a Home Screen web app (shared/logo/web-app.ts): Pete asked, 15 December, for Erga with no Safari address bar on
// his iPhone. A phone opens a site added to its Home Screen as an app only from the manifest that its page names: every
// page of the site's own names it for someone signed in. (The server serves it as a built file: the law
// security-built-files-go-out-as-built, dev/oracles/security/asset-corner-laws.ts.)

import { afterAll, expect, test } from "bun:test";
import { viewerPage } from "../../../server/pages/viewer.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { person, server } from "../../helpers/app";
import type { Session } from "../../../server/platform.ts";
import { MANIFEST_PATH } from "../../../shared/logo/web-app.ts";

// The whole app in memory (tests/helpers/app.ts) names a build's files: none after this file, as before it.
afterAll(() => useAssets(null));

/** What a page's head says of the app: the manifest it names (with the person's cookies), iOS's tags, the icon. */
const appTags = (html: string) => ({
  manifest: /<link rel="manifest" href="([^"]+)" crossorigin="use-credentials">/.exec(html)?.[1] ?? null,
  capable: html.includes(`<meta name="apple-mobile-web-app-capable" content="yes">`),
  icon: /<link rel="apple-touch-icon" href="([^"]+)">/.exec(html)?.[1] ?? null,
});
const WANT = { manifest: MANIFEST_PATH, capable: true, icon: "/logo.png" };

test("every page shell names the manifest: an app page (the documents) and a document's page, a reader's with none", async () => {
  const s = server();
  const ada = await person(s);
  expect(appTags(await (await ada.get("/documents")).text())).toEqual(WANT);
  const docPage = (session: Session | null) =>
    viewerPage({
      titleSet: false,
      title: "T",
      head: {},
      file: "index.html",
      iconFiles: "/d/abcd1234/doc/",
      imageFiles: "https://erga.example/ada/notes/",
      docId: "abcd1234",
      pages: "https://abcd1234-ada.erga-pages.dev",
      meta: "",
      session,
      editable: false,
      agent: false,
      editing: false,
      clone: "",
      edit: "",
      corner: "",
    }).before;
  expect(appTags(docPage({ user: "ada", login: "ada" } as unknown as Session))).toEqual(WANT);
  expect(appTags(docPage(null))).toEqual({ manifest: null, capable: false, icon: null });
});
