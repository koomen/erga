// The Client oracle: the app's own pages: the admin's pages, the document's settings and versions, the list of who a
// document is shared with, fields that save by themselves, the viewer, links, uploads and dropped files, an open page
// across a redeploy, and offline: the unsaved mark, the service worker's cache, a document's files kept for a person,
// and the files a frame gets through its parent; and the shared helpers under them: the live socket's phases, the
// offline addresses, the coalescing of writes, where a caller is, and the engine of the state machines. One oracle;
// each group of laws is a module beside it, with its own `Survivors:` at its top. (The editor's start, its socket and
// the runtime's reader are the Editor oracle's.)

import "./admin-laws.ts";
import "./pages-laws.ts";
import "./auth-tools-laws.ts";
import "./autosave-pressed-protocol.ts";
import "./viewer-laws.ts";
import "./layout-zoom-laws.ts";
import "./zoom-paper-laws.ts";
import "./machines-laws.ts";
import "./offline-browser-laws.ts";
import "./offline-sw-cache-laws.ts";
import "./doc-files-cache-laws.ts";
import "./parent-fetch-offline-laws.ts";
import "./shared-socket-offline-laws.ts";
import "./shared-coalesce-laws.ts";
import "./shared-http-machine-laws.ts";
import "./live-retry-laws.ts";
