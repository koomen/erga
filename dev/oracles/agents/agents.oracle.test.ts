// The Agents oracle: an agent's turn, its run and models, the checkpoint and chat store, a person's sessions and
// bridge, the tools, and the page's side of a conversation (its sends and its loader). One oracle; each group of laws
// is a module beside it, with its own `Survivors:` at its top.

import "./turn-laws.ts";
import "./run-models-laws.ts";
import "./run-deep-laws.ts";
import "./models-pagellm-laws.ts";
import "./checkpoint-laws.ts";
import "./person-laws.ts";
import "./sessions-deep-laws.ts";
import "./tools-laws.ts";
import "./client-laws.ts";
import "./agent-sync-laws.ts";
import "./watch-laws.ts";
import "./watch-note.ts";
