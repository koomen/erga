// The chat's line for a tool call (client/agent/agent-chat.ts, toolLine) is HTML made from words that an agent
// chose: a call's name comes from an agent service or an outside agent, as do its file, its detail and its picture.
// None of them may become markup in the person's page.

import { describe, expect, test } from "bun:test";
import { errorLine, errorTitle, safeReason, toolLine } from "../../../client/agent/agent-chat.ts";

const VERBS: Record<string, [string, string]> = { read: ["Reading", "Read"] };
const ATTACK = `<img src=x onerror="alert(1)">`;

describe("a tool call's line", () => {
  test("a known call shows its verb, its file and its detail", () => {
    expect(toolLine({ kind: "tool", id: "c1", name: "read", path: "index.html", status: "done", detail: "the page" }, VERBS)).toBe(
      `<span>Read <code>index.html</code><span class="detail">the page</span></span>`
    );
    expect(toolLine({ kind: "tool", id: "c1", name: "read", path: null, status: "running" }, VERBS)).toBe("<span>Reading</span>");
    expect(toolLine({ kind: "tool", id: "c1", name: "read", path: null, status: "error" }, VERBS)).toBe("<div>Reading failed.</div>");
  });

  test("a name that the agent chose shows as its letters, in each state of the call", () => {
    for (const status of ["running", "done", "error"] as const) {
      const html = toolLine({ kind: "tool", id: "c1", name: ATTACK, path: ATTACK, status, detail: ATTACK }, VERBS);
      expect(html).not.toContain("<img");
      expect(html).toContain("&lt;img src=x onerror=");
    }
  });

  test("a name that is a word of every object is a name like any other", () => {
    for (const name of ["constructor", "toString", "__proto__"])
      expect(toolLine({ kind: "tool", id: "c1", name, path: null, status: "done" }, VERBS)).toBe(`<span>${name}</span>`);
  });

  test("a picture's address cannot leave its attribute", () => {
    const html = toolLine({ kind: "tool", id: "c1", name: "read", path: null, status: "done", image: `x" onerror="alert(1)` }, VERBS);
    expect(html).toContain(`src="x&quot; onerror=&quot;alert(1)"`);
  });
});

test("provider details keep the diagnostic but hide credentials and signed links", () => {
  for (const reason of [
    "https://user:secret@example.com/a",
    "https://example.com/file?signature=secret",
    "sk-secret1234",
    "ghp_secret1234",
    "Cookie: session=secret",
  ])
    expect(safeReason("Offline " + reason)).not.toContain("secret");
});

test("instructions stay visible and a provider diagnostic stays under Details", () => {
  const next = "Check the API key and its account";
  expect(errorLine("The model declined this. Ask in another way.")).not.toContain("<details");
  expect(errorLine(ATTACK.repeat(4) + " " + next)).toStartWith(next + "<details");
  expect(errorLine(ATTACK)).toContain("<summary>Details</summary>&lt;img");
  // The agent has not stopped (agents/person/waiting.ts).
  const uncertain = "The agent may not have your last message. Check before you send it again.";
  for (const text of [
    "The agent was disconnected before it got your last message.",
    "The agent didn't get your last message: the disk is full.",
    "Quartermaster may not have read your last message. Check before you send it again.",
  ])
    expect(errorTitle(text)).toBe("Check your last message");
  const goesOn = "Couldn't stop Quartermaster. It's still working.";
  expect([errorLine(uncertain), errorTitle(uncertain), errorTitle(goesOn, "Quartermaster"), errorTitle("Offline")]).toEqual([
    uncertain,
    "Check your last message",
    "Quartermaster is still working",
    "Your agent stopped",
  ]);
});
