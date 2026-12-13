// The Sheet oracle: the spreadsheet template's edits of the page, where a fault loses a person's cells or leaves two
// people with different sheets. The page's API against a small model, for one person and for two at the same moment
// (api-laws.ts), and the grid's undo of rows, columns and sheets, which must keep what other people typed since
// (undo-laws.ts). One oracle; each group of laws is a module.

import "./api-laws.ts";
import "./undo-laws.ts";
