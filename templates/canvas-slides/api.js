// The talk's own edits (<meta name="erga-api" content="api.js">): Erga's talk edits, always the newest
// (/erga/talk/api.js: stops, and the images on them). The talk's editor calls them for every button and every drag,
// and agents call them (call_edit).
//
// An edit of this talk's own goes here, before the talk's:
//   export default {
//     ...talk,
//     edits: [...talk.edits, { name: "add_logo", description: "...", input: { type: "object", properties: {} } }],
//     apply: (html, edit, input) => (edit == "add_logo" ? [{ op: "insert", html: "...", into: "#s1" }] : talk.apply(html, edit, input)),
//   };
import talk from "/erga/talk/api.js";

export default talk;
