import { esc } from "../html";

/** Standalone agent names follow asksAgent. Brackets always mean a person, even @[agent]. */
export function messageHTML(text: string, draft = false) {
  return esc(text).replace(
    /(?<![\w@.\/-])@(?:(?:agent|erga)(?![\w.-]*\w)|\[([a-z0-9][a-z0-9-]{0,38})\])/gi,
    (tag, login) =>
      `<span class="mention" title="${login ? "Person" : "Agent"}">${login && !draft && !/^(agent|erga)$/i.test(login) ? "@" + login : tag}</span>`
  );
}
