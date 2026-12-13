// The HTML the server renders, and nothing of the routing: the viewer's scripts and styles,
// the documents list, the page's own script (reader.ts), the account corner, the
// templates, and what every page shares (pages/chrome.ts). The rest of the app imports
// pages through this file.

export {
  appPage,
  crumbsFont,
  documentHelp,
  fromThisSite,
  homeGoesToDocuments,
  ICON,
  link,
  safeNext,
  signInFirst,
  TIMES_SCRIPT,
  withEdit,
} from "./chrome.ts";
export { documentsPage, documentsRows, facesOf } from "./documents.ts";
export { readerPage, readerVersion } from "./reader.ts";
export { scratchMakeTip, scratchSave } from "./scratch.ts";
export { hasAgent } from "./agent.ts";
export { editButton, RESTORE_KEY, VIEW_STYLE, viewerPage } from "./viewer.ts";
export { AGENT_ICON, barsHtml, confirmAction, notFound, page, pageBars } from "./bars.ts";
export {
  type Account,
  ACCOUNT_STYLE,
  accountHtml,
  accountMarkup,
  accountOf,
  OWN_ACCOUNT,
  signInUrl,
  withAccount,
} from "./account-menu.ts";
export { GUIDE_BUNDLE, type Template, templateById, TEMPLATES, templatesOf } from "./templates.ts";
export { inlineCall, inlineScript, inlineStyle } from "./inline.ts";
export { CLEAR_PATH, serveClear, serveParentFetchLoader, serveParentFetchWorker, serveWorker, WORKER_PATH } from "./worker.ts";
export { SHARED_DOCUMENT, serveShared, sharedParts, sharedPathOf, sharedText } from "./shared.ts";
export { serveBridgeBundle, serveBridgeInstaller, serveBridgeLatest } from "./bridge.ts";
export {
  ASKS_FOR_TEXT,
  asset,
  assetManifest,
  assetScripts,
  fontTags,
  isAssetPath,
  libraryOf,
  serveLibrary,
  loadAssets,
  scriptTag,
  serveAsset,
  useAssets,
} from "./assets.ts";
