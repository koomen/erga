// What every page of the site's own shares: escaping, the plain page, the app page's
// shell and style, the icons, and the small helpers around redirects.

import { inlineCall, inlineStyle } from "./inline.ts";
import { FAVICON_LINK } from "../../shared/logo/logo.ts";
import { WEB_APP_HEAD } from "../../shared/logo/web-app.ts";
import type { Session } from "../platform.ts";
import { fontTags, styleTag } from "./assets.ts";
import { esc, escapeHtmlText } from "../../shared/html.ts";
import { NO_STORE, redirect, text } from "../http.ts";

/** A link on this site, keeping the name a local tab gave (?user=) if it gave one. */
export const link = (path: string, session: Session | null) =>
  session?.as ? `${path}${path.includes("?") ? "&" : "?"}user=${encodeURIComponent(session.as)}` : path;

/** An address with ?edit (its query kept): the editor on it. */
export const withEdit = (href: string) => href + (href.includes("?") ? "&" : "?") + "edit";

/** The footer at the foot of Erga's own pages (not the editor's, nor a document's): the copyright, this year. */
export const siteFooter = () => `<footer class="site-foot">© ${new Date().getUTCFullYear()} Erga</footer>`;

/** The breadcrumbs' type (Inter, as the editor's), for a page that shows them (viewCrumbs) but has none of the app's style: its rules only, which wait for nothing. Signed out, only where they show (`signedOut`). */
export const crumbsFont = (session: Session | null, signedOut = false) => ((session ? !session.agent : signedOut) ? fontTags() : "");

/** Every <time datetime> in the reader's own language and zone (client/inline/times.ts): a statement, inside a page's script. */
export const TIMES_SCRIPT = inlineCall("times");

export const ICON = {
  delete: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>`,
  share: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9.5" cy="8.5" r="3.5"/><path d="M3.5 19c.6-3.2 3-5 6-5s5.4 1.8 6 5"/><path d="M18.5 8v6M15.5 11h6"/></svg>`,
  close: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>`,
  archive: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="4" rx="1"/><path d="M5.5 9v9a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9M10 13h4"/></svg>`,
  unarchive: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="4" rx="1"/><path d="M5.5 9v9a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9M12 17v-5M9.5 14.5 12 12l2.5 2.5"/></svg>`,
  save: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h11l3 3v11H5zM8.5 5v4h6V5M8 19v-6h8v6"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.75 7.5 4.5 4.5-4.5 4.5"/></svg>`,
  // The documents list's Shared column: everyone in the organization, the share link (a globe where it opens signed
  // out), and the marks of a role on those two (a pencil: can edit; a bubble: can comment).
  org: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h16M6 20V6a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v14M10 9h1M13 9h1M10 13h1M13 13h1M10 20v-3h4v3"/></svg>`,
  link: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.7 5.22"/><path d="M14 11a5 5 0 0 0-7.07 0l-2.12 2.12a5 5 0 0 0 7.07 7.07l1.41-1.41"/></svg>`,
  globe: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.6 5.4 3.6 8.5s-1.1 5.9-3.6 8.5c-2.5-2.6-3.6-5.4-3.6-8.5s1.1-5.9 3.6-8.5Z"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19h3.5L19 8.5 15.5 5 5 15.5V19Z"/></svg>`,
  comment: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v10H10l-5 4V5Z"/></svg>`,
  home: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.75 10.5 12 4.75l7.25 5.75v8a1 1 0 0 1-1 1h-4v-5.5h-4.5v5.5h-4a1 1 0 0 1-1-1z"/></svg>`,
};

/** The page around a view (/documents, /admin): its title, the shared look and the view's own style. */
export const appPage = (title: string, style: string, body: string, footer = true) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Erga</title>
${FAVICON_LINK}
${WEB_APP_HEAD}
${fontTags(true)}
${styleTag()}
<style>${inlineStyle("app")}${style}</style>
${body}
${footer ? siteFooter() : ""}
</html>`;

/**
 * Only paths on this site: "/koomen/abc", never "//elsewhere" or a full URL.
 * No backslashes or control characters either: browsers read "/\elsewhere"
 * as "//elsewhere", and drop tabs and newlines ("/\t/elsewhere").
 */
export const safeNext = (next: string | null) =>
  next && next.startsWith("/") && !/[\\\x00-\x1f\x7f]/.test(next) && !next.startsWith("//") ? next : "/";

/**
 * Whether a request comes from this site, not from another site's link, form or image: the check before an action
 * that another site may not take on someone's behalf. A POST says where it comes from (its Origin). Of any other, the
 * browser reports it (Sec-Fetch-Site); clients that don't say (scripts, tests) aren't browsers carrying someone's
 * cookie, so they count as this site.
 */
export const fromThisSite = (request: Request, url: URL) => {
  if (request.method == "POST") return request.headers.get("origin") == url.origin;
  const site = request.headers.get("sec-fetch-site");
  return site == null || site == "same-origin" || site == "none";
};

/**
 * / sends someone signed in to their documents, however they came. Not an agent's token; signed out, always the
 * Erga domain's published site.
 */
export const homeGoesToDocuments = (session: Session | null) => !!session && !session.agent;

/** Only the address the caller supplied. Quote it as one shell argument, then escape it for the page. */
export function documentHelp(origin: string, next: string, format: "text" | "html") {
  const guide = origin + "/llms.txt";
  const command = `erga-bridge connect '${(origin + next).replaceAll("'", "'\\''")}'`;
  const link = format == "html" ? `<a href="${esc(guide)}">${esc(guide)}</a>` : guide;
  const run = format == "html" ? `<code>${escapeHtmlText(command)}</code>` : command;
  return `This is an Erga document. Agents, read ${link} to install the bridge, then run ${run}`;
}

/** A document fetcher may stop here or follow the redirect. Both answers tell it how to connect. */
export function signInFirst(next: string, documentOrigin?: string) {
  const path = safeNext(next);
  const location = `/auth/sign-in?next=${encodeURIComponent(path)}`;
  if (!documentOrigin) return redirect(location);
  return text(documentHelp(documentOrigin, path, "text") + "\n", 302, {
    ...NO_STORE,
    Location: location + "&open=document",
    Link: '</llms.txt>; rel="help"',
  });
}
