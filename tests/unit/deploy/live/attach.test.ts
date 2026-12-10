// deploy/live/attach.ts: the attach-self check detaches its own session, by its connection id, and says when ada's menu
// had another (2026-12-10 16:03:59Z on staging-members: two attached sessions of ada, and `#agent-menu .dc` matched both).

import { expect, test } from "bun:test";
import { menuSessions } from "../../../../deploy/live/attach.ts";

test("the attach check picks its own session in ada's menu by its connection id, and names any other there", () => {
  const ours = { id: "local:claude-code-host-a1b2c3", name: "Claude Code (otter)" };
  const leftover = { id: "local:claude-code-host-ffee00", name: "Claude Code (kiwi)" };
  expect(menuSessions([ours], "claude-code-host-a1b2c3")).toEqual({ mine: ours.id, others: "" });
  expect(menuSessions([leftover, ours], "claude-code-host-a1b2c3")).toEqual({
    mine: ours.id,
    others: " (ada's menu also had 1 other attached session: Claude Code (kiwi))",
  });
  expect(menuSessions([leftover], "claude-code-host-a1b2c3")).toEqual({
    mine: null,
    others: " (ada's menu also had 1 other attached session: Claude Code (kiwi))",
  });
});
