// Erga as a Home Screen web app: a phone opens it from its Home Screen as an app, with no browser's address bar
// (iOS: Safari 26 opens every site added to the Home Screen as a web app; Android Chrome: an installed app).
//
// The manifest is a static file, as the logo is (client/build.ts; served at MANIFEST_PATH: server/app.ts). Every page
// of the site's own names it, its icon and its colours in its head (WEB_APP_HEAD: server/pages/chrome.ts, appPage, and
// server/pages/viewer.ts, a document's page). The manifest is fetched with the person's cookies (use-credentials): a
// server behind a sign-in gate in front of it (Cloudflare Access) answers a request without them with its sign-in page.
// The app opens at the person's documents, from whichever page was added: a document's page names the manifest only for
// someone signed in (a reader of a public page gets no "Erga" app that opens at a sign-in). A manifest has one colour:
// the launch screen is light; the browser's bars follow the person's light or dark (theme-color).
// The status bar is iOS's default one, the app below it: its "black-translucent" puts white text over the top of
// the page, which a white page doesn't show; below it, the bars keep clear of the notch with nothing more.

/** Where the manifest is served. */
export const MANIFEST_PATH = "/manifest.webmanifest";

/** The page's colour, light and dark (client/style.css, --bg). */
const LIGHT = "#ffffff",
  DARK = "#18181b";

/** The manifest: the app opens at the person's documents, and its address bar is gone (standalone). */
export const WEB_APP_MANIFEST = `${JSON.stringify(
  {
    id: "/documents",
    name: "Erga",
    short_name: "Erga",
    start_url: "/documents",
    scope: "/",
    display: "standalone",
    background_color: LIGHT,
    theme_color: LIGHT,
    icons: [{ src: "/logo.png", sizes: "512x512", type: "image/png", purpose: "any" }],
  },
  null,
  1
)}\n`;

/** What a page's head says of the app: the manifest, iOS's own tags, the icon, the colour of the browser's bars. */
export const WEB_APP_HEAD = [
  `<link rel="manifest" href="${MANIFEST_PATH}" crossorigin="use-credentials">`,
  `<meta name="apple-mobile-web-app-capable" content="yes">`,
  `<meta name="apple-mobile-web-app-title" content="Erga">`,
  `<meta name="apple-mobile-web-app-status-bar-style" content="default">`,
  `<link rel="apple-touch-icon" href="/logo.png">`,
  `<meta name="theme-color" content="${LIGHT}" media="(prefers-color-scheme: light)">`,
  `<meta name="theme-color" content="${DARK}" media="(prefers-color-scheme: dark)">`,
].join("\n");
