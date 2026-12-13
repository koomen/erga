import { AFTER, BEFORE } from "../agent-tag";
import { esc } from "../html";

const MENTION = new RegExp(String.raw`${BEFORE}@(?:agent${AFTER}|\[([a-z0-9][a-z0-9-]{0,38})\])`, "gi");

/** Standalone agent names follow asksAgent. Brackets always mean a person, even @[agent]. */
export function messageHTML(text: string, draft = false) {
  return esc(text).replace(
    MENTION,
    (tag, login) =>
      `<span class="mention" title="${login ? "Person" : "Agent"}">${login && !draft && !/^agent$/i.test(login) ? "@" + login : tag}</span>`
  );
}
