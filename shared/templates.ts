// A standard template that is a document, as New's dialog (client/inline/new-doc.ts) and the admins' list
// (server/admin/documents.ts) show it.

/** Its line: the page's description, as a sentence, then whose document it is: "Wins and asks. By maya." */
export const templateLine = (description: string | undefined, owner: string, me: string): string =>
  `${description ? `${description.replace(/([^.!?…])$/, "$1.")} ` : ""}By ${owner.toLowerCase() == me.toLowerCase() ? "you" : owner}.`;
