// The "@" list: in the shell's comment box (client/common/comment-box.ts), and in the text editor's page
// (templates/shared/text/ui/slash.ts). One lookup per new @. A reply belongs only to the list that asked for it.

import type { People } from "../../contracts/page/editor";
type Choice = People[number] | { login: string; role: "agent" };

/** A row's role, as the list shows it. */
export const ROLE = { agent: "Agent", owner: "Owner", editor: "Editor" } as const;

/** What goes after a picked mention: a space, unless the text after it (`next`, its first character) has one or a stop. */
export const spaced = (next: string) => (/^[\s.,!?;:)]/.test(next) ? "" : " ");

export type State =
  | { kind: "closed"; request: number }
  | { kind: "open"; request: number; start: number; end: number; query: string; people: People | null; options: Choice[]; index: number };

export type Event =
  | { type: "input"; text: string; end: number; handle?: string }
  | { type: "loaded"; request: number; people: People }
  | { type: "move"; by: number }
  | { type: "pick"; index: number }
  | { type: "close" };

type Effect = { do: "read"; request: number } | { do: "insert"; start: number; end: number; text: string };
export const initial: State = { kind: "closed", request: 0 };

export function step(s: State, e: Event): { state: State; effect?: Effect } {
  const closed = { state: { kind: "closed", request: s.request } } as const;
  if (e.type == "close") return closed;
  if (e.type == "input") {
    // Same left boundary as asksAgent. Don't offer a name inside an email address.
    const match = /(?<![\w@.\/-])@([a-z0-9-]*)$/i.exec(e.text.slice(0, e.end));
    if (!match) return s.kind == "closed" ? { state: s } : closed;
    const start = match.index,
      query = match[1].toLowerCase();
    const same = s.kind == "open" && s.start == start;
    const request = same ? s.request : s.request + 1;
    const people = same ? s.people : null;
    const agent: Choice = { login: e.handle?.slice(1) || "agent", role: "agent" };
    const options = [agent, ...(people ?? [])].filter((c) => c.login.includes(query));
    return {
      state: { kind: "open", request, start, end: e.end, query, people, options, index: 0 },
      ...(!same ? { effect: { do: "read" as const, request } } : {}),
    };
  }
  if (s.kind == "closed") return { state: s };
  if (e.type == "loaded") {
    if (e.request != s.request || s.people) return { state: s };
    return { state: { ...s, people: e.people, options: [...s.options, ...e.people.filter((p) => p.login.includes(s.query))] } };
  }
  const count = s.options.length;
  if (e.type == "move") return { state: count ? { ...s, index: (s.index + e.by + count) % count } : s };
  const choice = s.options[e.index];
  if (!choice) return { state: s };
  const text = choice.role == "agent" ? "@" + choice.login : "@[" + choice.login + "]";
  return { ...closed, effect: { do: "insert", start: s.start, end: s.end, text } };
}
