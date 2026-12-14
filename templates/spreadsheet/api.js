// This spreadsheet's own edits (<meta name="erga-api" content="api.js">): Erga's sheet edits, always the newest
// (/erga/sheet/api.js: cells, rows and columns, sheets, formats). The grid calls them for each change a person makes,
// and agents call them (call_edit).
//
// An edit of this spreadsheet's own goes here, before the sheet's:
//   export default {
//     ...sheet,
//     edits: [...sheet.edits, { name: "add_month", description: "...", input: { type: "object", properties: {} } }],
//     apply: (html, edit, input) => (edit == "add_month" ? sheet.apply(html, "add_sheet", { name: "..." }) : sheet.apply(html, edit, input)),
//   };
import sheet from "/erga/sheet/api.js";

export default sheet;
