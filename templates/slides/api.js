// The deck's own edits (<meta name="erga-api" content="api.js">): Erga's deck edits, always the newest
// (/erga/deck/api.js: slides, and the boxes on them). The deck's editor calls them for every button and every drag,
// and agents call them (call_edit).
//
// An edit of this deck's own goes here, before the deck's:
//   export default {
//     ...deck,
//     edits: [...deck.edits, { name: "add_logo", description: "...", input: { type: "object", properties: {} } }],
//     apply: (html, edit, input) => (edit == "add_logo" ? [{ op: "insert", html: "...", into: "body > section:nth-of-type(1)" }] : deck.apply(html, edit, input)),
//   };
import deck from "/erga/deck/api.js";

export default deck;
