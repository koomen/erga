import { randomBytes } from "node:crypto";
import { resolve, sep } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import { quietLogger } from "./dev/quiet-logger.ts";
import { ergaDev } from "./dev/vite-plugin.ts";

/** Markdown imported as text (`with { type: "text" }`), as Bun does natively. */
const markdownAsText: Plugin = {
  name: "erga:markdown-as-text",
  transform: (code, id) => (id.endsWith(".md") ? { code: `export default ${JSON.stringify(code)};`, map: null } : undefined),
};

// The Worker's local state: its Durable Objects' storage, and the files linked to documents.
const stateDir = resolve(process.env.ERGA_STATE_DIR || ".cloudflare/state");
// What the dev server proves itself to the Worker with (cloudflare.config.ts reads it): new each run unless dev/start.ts set it.
process.env.ERGA_LINK_SECRET ||= randomBytes(24).toString("hex");

export default defineConfig({
  // A test server runs the Worker that the tests built one time (vite preview): the build is under this folder.
  root: process.env.ERGA_PREVIEW_ROOT || undefined,
  customLogger: quietLogger(),
  // The editor's own files, gathered by client/build.ts: they're the Worker's static assets.
  publicDir: process.env.ERGA_BUILD_DIR || ".build",
  // Tests point these elsewhere: their own .dev.vars, and a cache of their own so servers started at once don't trip on each other.
  // The cache is the checkout's own, not node_modules/.vite: a worktree's node_modules may be a link to another checkout's.
  envDir: process.env.ERGA_ENV_DIR || undefined,
  cacheDir: process.env.ERGA_VITE_CACHE || ".cloudflare/vite",
  // The deploy's build (cf build) minifies the Worker: a new copy of it reads all its code before its first answer.
  build: { minify: true },
  // Only this machine: in development anyone who reaches the server is signed in (DEV_LOGIN).
  // Agents' scratch copies of this repo (its .claude/worktrees) are no part of it. Only this checkout's own
  // .claude: a checkout that is itself one of those worktrees still watches its own files.
  // The Worker reads its static files at assets.invalid (server/pages/assets.ts: templates.json); a name that never
  // resolves, so Vite's check of the Host header lets it through and still keeps other sites out.
  server: {
    host: "127.0.0.1",
    allowedHosts: ["assets.invalid"],
    watch: { ignored: [(path: string) => path.startsWith(resolve(".claude") + sep)] },
  },
  plugins: [
    markdownAsText,
    ergaDev({
      stateDir,
      secret: process.env.ERGA_LINK_SECRET,
      open: process.env.ERGA_OPEN || undefined,
      browser: process.env.ERGA_BROWSER == "1",
      cwd: process.env.ERGA_CWD || process.cwd(),
      reload: process.env.ERGA_RELOAD == "1",
    }),
    // The Worker's debugger: off for tests (ERGA_INSPECTOR=0), else on the port dev/start.ts picked beside the server's.
    cloudflare({
      persistState: { path: stateDir },
      ...(process.env.ERGA_INSPECTOR == "0"
        ? { inspectorPort: false }
        : process.env.ERGA_INSPECTOR_PORT
          ? { inspectorPort: Number(process.env.ERGA_INSPECTOR_PORT) }
          : {}),
    }),
  ],
});
