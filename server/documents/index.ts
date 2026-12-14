// The app for documents: a document's address resolved and its access checked, the
// request passed on to the document; the pages origin and parent-fetch file serving; new documents, the
// list, delete and share; the default homepage. The rest of the app imports documents
// through this file.

export { forwarded, forwardedAs, documentRoutes, ergaAddress } from "./routes.ts";
export { forgetAddress, forgetDecisions } from "./view.ts";
export { makeHome } from "./landing.ts";
export { makeDoc, startingFiles, templateFiles } from "./make.ts";
export { placeTemplatePage } from "./template-page.ts";
export { isPagesSite, pagesHost, pagesOrigin, serveParentFetchFile } from "./pages-origin.ts";
export { folderSlug } from "./export-zip.ts";
export { pdfFilename, resolveExportPage } from "./export-pdf.ts";
