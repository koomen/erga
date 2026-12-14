// The Edits oracle: edits merged into the source: a person's, an agent's write, a file that arrives, a page that
// comes back. The document's model and its merge (../page), the form of an edit and its anchors, the page's ops and
// their diff, the page that comes back with its kept replica, and the shared pure logic under them (../text: diff,
// text edits, the manuscript, attribution and bytes). One oracle; each group of laws is a module, with its own
// `Survivors:` at its top.

import "../page/merge-tree-laws.ts";
import "../page/anchors-laws.ts";
import "../page/contracts-laws.ts";
import "../page/ops-laws.ts";
import "../page/board-laws.ts";
import "../page/returning-laws.ts";
import "../page/talk-edits-laws.ts";
import "../text/shared-diff-glob-html-laws.ts";
import "../text/shared-manuscript-page-laws.ts";
import "../text/shared-state-format-laws.ts";
