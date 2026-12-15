// A stall's console line (shared/browser/stalls.ts): what page_log gives the agent when the person's page froze. It
// names the longest scripts first, with their function, file and caller, and what happened before: the room's messages, the tab shown.

import { expect, test } from "bun:test";
import { messageNote, stallLine } from "../../../shared/browser/stalls";

test("a stall's line names the culprit, what the room did, and the tab", () => {
  const line = stallLine({
    where: "editor",
    at: 0,
    duration: 5400,
    blocking: 5300,
    scripts: [
      { duration: 40, invoker: "TimerHandler:setTimeout", sourceURL: "https://x.example.com/_erga/a.js", sourceFunctionName: "tick" },
      {
        duration: 5200,
        invoker: "WebSocket.onmessage",
        sourceURL: "https://x.example.com/_erga/room.js?v=1",
        sourceFunctionName: "receive",
        sourceCharPosition: 1234,
      },
    ],
    notes: ["shown after 45.0 s hidden, heap 700 MB", "the room sent 300 KB", "it changed projects/a/report.md"],
    heapMB: 812,
    after: "900 elements, a layout 2 ms",
  });
  expect(line).toBe(
    "Erga stall: 5.4 s frame in the editor (5.3 s blocking) · scripts: 5.2 s receive in room.js@1234 ← WebSocket.onmessage; 40 ms tick in a.js ← TimerHandler:setTimeout · before it: shown after 45.0 s hidden, heap 700 MB; the room sent 300 KB; it changed projects/a/report.md · heap 812 MB · after it: 900 elements, a layout 2 ms"
  );
});

test("a socket's message as a note: its type and size", () => {
  expect(messageNote("agent", `{"type":"log","log":{"items":[${"1,".repeat(2000)}1]}}`)).toBe("the agent socket sent log of 4 KB");
  expect(messageNote("news", "[1,2]".repeat(300))).toBe("the news socket sent a message of 2 KB");
});
