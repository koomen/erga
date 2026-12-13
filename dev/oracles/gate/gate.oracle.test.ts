// The Gate oracle: who a caller is and what the gate lets through: sign-in, callback and sign-out, the core's
// security regressions, the web mount, OAuth and the agents' side of it, the AWS front's identity, the private
// listener, the server's identity (modes, usernames, grants), and the shared code of signing in (redirect addresses,
// providers), and local development's exceptions to it (worker/dev-only.ts). One oracle; each group of laws is a module beside it, with its own `Survivors:` at its top.

import "./auth-laws.ts";
import "./core-regressions-laws.ts";
import "./mounts-laws.ts";
import "./http-access-laws.ts";
import "./oauth-laws.ts";
import "./agents-core-laws.ts";
import "./agent-auth-laws.ts";
import "./metadata-methods-laws.ts";
import "./alb-laws.ts";
import "./private-split-laws.ts";
import "./identity-laws.ts";
import "./shared-sign-in-laws.ts";
import "./dev-only-laws.ts";
