// The app for documents: a document's address resolved and its access checked, the
// request passed on to the document; the pages origin and its tokens; new documents, the
// list, delete and share; the default homepage. The rest of the app imports documents
// through this file.

export { forwarded, forwardedAs, documentRoutes, ergaAddress, isKeyedOp, keyedOp } from "./routes.ts";
export { forgetDecisions } from "./view.ts";
export { makeHome } from "./landing.ts";
export { makeDoc, startingFiles } from "./make.ts";
export {
  BOOT_TTL,
  bootPagesFrame,
  checkPagesCookie,
  clearPassCookies,
  COOKIE_TTL,
  isCrossSitePages,
  isPagesSite,
  isSameSite,
  isSharedPagesHost,
  pagesCookieToken,
  pagesHost,
  pagesOrigin,
  pagesPath,
  pagesToken,
  passCookieName,
  passSetCookie,
  readPagesBoot,
  readPagesCookie,
  tabAddress,
  workerHere,
} from "./pages-origin.ts";
