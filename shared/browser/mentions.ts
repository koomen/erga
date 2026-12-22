import { AFTER, BEFORE } from "../comment-tags";
import { agentNames } from "../agent-tag";
import { esc } from "../html";

const mention = (handle?: string, flags = "gi") =>
  new RegExp(String.raw`${BEFORE}@(?:${agentNames(handle)}${AFTER}|\[([a-z0-9][a-z0-9-]{0,38})\])`, flags);

export const mentionAt = (handle?: string) => mention(handle, "iy");

/** Standalone agent names follow asksAgent. Brackets always mean a person, even @[agent]. */
export function messageHTML(text: string, draft = false, handle?: string) {
  return esc(text).replace(
    mention(handle),
    (tag, login) =>
      `<span class="mention" title="${login ? "Person" : "Agent"}">${login && !draft && !/^agent$/i.test(login) ? "@" + login : tag}</span>`
  );
}
