// The Security oracle: laws across systems about who sees what: the private-address guard, headers and signed strings,
// admission of a caller, the approval page and the device flow, accounts, sign-in and its providers, the custom
// domain's pass and cookies, what an attacker's content may do, revoked grants and live sockets, the caches of an
// isolate, a reader who may no longer read, reading by a share link, and two fixes (the account corner, the members'
// front door), Connected agents, and the gate of a tag typed in a page's text. One oracle; each group of laws is a module beside it, with its own `Survivors:` at its top.

import "./ssrf-signed-laws.ts";
import "./admit-caller-laws.ts";
import "./oauth-device-laws.ts";
import "./accounts-laws.ts";
import "./signin-providers-laws.ts";
import "./domain-cookies-laws.ts";
import "./sanitization-ssrf-laws.ts";
import "./agent-auth-fixes-laws.ts";
import "./isolate-caches-laws.ts";
import "./reader-recheck-laws.ts";
import "./link-reader-laws.ts";
import "./link-reader-cookie-laws.ts";
import "./asset-corner-laws.ts";
import "./members-front-laws.ts";
import "./connected-agents-laws.ts";
import "./watch-laws.ts";
import "./agent-tag-laws.ts";
import "./span-laws.ts";
