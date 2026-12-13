// The Bridge oracle: the wire protocol and the turn machine, the client and its sign-in, the daemon and the CLI, the
// folder sync, the drivers and the attach subsystem, and the updater. One oracle; each group of laws is a module
// beside it, with its own `Survivors:` at its top.

import "./protocol-laws.ts";
import "./client-mcp-auth-laws.ts";
import "./daemon-laws.ts";
import "./sync-laws.ts";
import "./moves-laws.ts";
import "./drivers-auth-laws.ts";
import "./drivers-redteam-laws.ts";
import "./updater-laws.ts";
