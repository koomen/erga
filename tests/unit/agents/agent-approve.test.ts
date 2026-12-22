// The calls of a person's own agent that wait for the person's Approve (an operation's `asks`): a delete, a share with
// anyone, a revoke, and each change an admin makes. The run's side is in tests/unit/agents/agent-turn.test.ts.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { Directory } from "../../../server/directory/index.ts";
import { agentTools, toolsFor } from "../../../agents/tools";
import { OPERATIONS } from "../../../server/operations/index.ts";
import { memory } from "../../helpers/memory-sql";

/** The admin operations that only read. */
const ADMIN_READS = ["settings", "test_connection", "sign_in", "people", "analytics", "feedback", "deploys"];

test("every admin operation that changes the server asks first, and no read does", () => {
  for (const op of OPERATIONS.filter((o) => o.admin)) {
    const asks = op.asks?.({}) ?? null;
    if (ADMIN_READS.includes(op.name)) expect([op.name, asks]).toEqual([op.name, null]);
    else expect([op.name, typeof asks]).toEqual([op.name, "string"]);
  }
});

test("the agent's tools ask for a delete, a share with everyone and a revoke, in words; other calls run at once", async () => {
  const dir = new Directory(memory(), { admins: ["root"] });
  const root = { dir, who: { login: "root", admin: true } };
  await dir.add({ id: "aaaaaaaa", owner: "root", slug: "notes", title: "Notes", created: 1 });
  const tools = agentTools(await toolsFor(root, true), root);
  const asks = (tool: string, args: Record<string, unknown>) => tools.find((t) => t.name == tool)!.asks!(args);
  expect(await asks("documents", { op: "delete_document", document: "/root/notes" })).toBe("Delete Notes (/root/notes) for good");
  await expect(asks("documents", { op: "delete_document" })).rejects.toThrow(/needs/);
  expect(await asks("documents", { op: "share_document", document: "/root/notes", login: "*", role: "viewer" })).toBe(
    "Share Notes (/root/notes) with everyone who can sign in to this server (viewer)"
  );
  expect(await asks("documents", { op: "revoke", token: "tok_1" })).toBe("Revoke the token tok_1");
  expect(await asks("settings", { op: "set_setting", key: "public_sharing", value: true })).toBe(
    "Set the server's setting public_sharing to true"
  );
  // Turning link sharing off deletes every share link at one click: the question says so, by either tool.
  expect(await asks("settings", { op: "set_setting", key: "public_sharing", value: false })).toBe(
    "Set the server's setting public_sharing to false: this deletes every share link"
  );
  // Another default agent gives an outside service each connected person's documents: the question says so.
  for (const change of [
    { key: "agent_service_url", value: "https://agents.example.com" },
    { key: "embedded_agent", reset: true },
  ])
    expect(await asks("settings", { op: "set_setting", ...change })).toContain("may read and edit the documents of each person");
  expect(await asks("people", { op: "set_access", action: "public", on: false })).toBe(
    "Turn link sharing off for the whole server: this deletes every share link"
  );
  expect(await asks("people", { op: "set_access", action: "public", on: true })).toBe("Turn link sharing on for the whole server");
  // The special logins in another spelling ask as they do, and a reset of the share link asks as a reset.
  for (const login of ["@*", " *"])
    expect(await asks("documents", { op: "share_document", document: "/root/notes", login, role: "viewer" })).toBe(
      "Share Notes (/root/notes) with everyone who can sign in to this server (viewer)"
    );
  for (const login of ["/s", " /S", "@/s"]) {
    expect(await asks("documents", { op: "share_document", document: "/root/notes", login, role: "editor" })).toBe(
      "Share Notes (/root/notes) with anyone who has its share link (editor)"
    );
    expect(await asks("documents", { op: "share_document", document: "/root/notes", login, reset_link: true })).toBe(
      "Reset Notes (/root/notes)'s share link: the old link stops working"
    );
  }
  expect(
    await asks("documents", { op: "share_document", document: "/root/notes", login: "bob", role: "viewer", reset_link: true })
  ).toBeNull();
  expect(await asks("people", { op: "set_user", action: "add", provider: "github", handle: "mallory", role: "admin" })).toBe(
    "Add the user mallory with the role admin"
  );
  // Publishing: each change asks, in its own words.
  expect(await asks("documents", { op: "publish_document", document: "/root/notes" })).toBe(
    "Publish Notes (/root/notes) to its domain as it is now"
  );
  expect(await asks("documents", { op: "set_publishing", document: "/root/notes", domain: "erga.dev" })).toBe(
    "Link Notes (/root/notes) to erga.dev"
  );
  expect(await asks("documents", { op: "set_publishing", document: "/root/notes", domain: "erga.dev", replace: true })).toBe(
    "Link Notes (/root/notes) to erga.dev in place of the document that has it"
  );
  expect(await asks("documents", { op: "set_publishing", document: "/root/notes", domain: "" })).toBe(
    "Unpublish Notes (/root/notes): its domain answers with nothing from then on"
  );
  expect(await asks("documents", { op: "set_publishing", document: "/root/notes", bars: false })).toBe(
    "Turn off the Erga header bar on the published site of Notes (/root/notes)"
  );
  // A share with a person, the end of a share, and the reads and edits: no question.
  expect(await asks("documents", { op: "share_document", document: "/root/notes", login: "bo", role: "editor" })).toBeNull();
  expect(await asks("documents", { op: "share_document", document: "/root/notes", login: "*", role: "none" })).toBeNull();
  expect(await asks("documents", {})).toBeNull();
  await expect(asks("documents", { op: "no_such_op" })).rejects.toThrow(/no op/);
  expect(await asks("edit", { op: "write", path: "a.html", content: "x" })).toBeNull();
  expect(await asks("settings", { op: "settings" })).toBeNull();
});

async function panel() {
  const dir = new Directory(memory(), { admins: ["root"], providers: ["google"] });
  const who = { login: "root", admin: true };
  const caller = { dir, who };
  const tools = agentTools(await toolsFor(caller, true), caller);
  const get = (name: string) => tools.find((t) => t.name === name)!;
  const ask = async (name: string, args: Record<string, unknown>) => get(name).asks!(args);
  return { dir, who, get, ask };
}

test("admin card names the waiting address for role and removal", async () => {
  const { dir, who, ask } = await panel();
  const { person } = await Effect.runPromise(dir.people.addUser(who, { provider: "google", handle: "ada@example.com" }, "user"));
  for (const action of ["role", "remove"])
    expect(await ask("people", { op: "set_user", action, person: person!.id, ...(action === "role" ? { role: "admin" } : {}) })).toContain(
      "ada@example.com"
    );
  await expect(ask("people", { op: "set_user", action: "remove", person: person!.id, login: "other" })).rejects.toThrow();
});
test("admin card names a document by title and address", async () => {
  const { dir, ask } = await panel();
  await dir.add({ id: "aaaaaaaa", owner: "root", slug: "notes", title: "Field notes", created: 1 });
  expect(await ask("documents", { op: "publish_document", document: "aaaaaaaa" })).toBe(
    "Publish Field notes (/root/notes) to its domain as it is now"
  );
});
test("admin card refuses malformed changes before asking", async () => {
  const { ask } = await panel();
  await expect(ask("settings", { op: "deploy" })).rejects.toThrow(/action/);
  await expect(ask("settings", { op: "set_setting", key: "public_sharing" })).rejects.toThrow(/value/);
  await expect(ask("people", { op: "set_user", action: "add", role: "user" })).rejects.toThrow(/provider|handle/);
  await expect(ask("people", { op: "set_access", action: "public" })).rejects.toThrow(/on/);
});
test("invalid document changes do not prompt for approval", async () => {
  const { dir, ask } = await panel();
  await dir.add({ id: "aaaaaaaa", owner: "root", slug: "notes", title: "Notes", created: 1 });
  await expect(ask("documents", { op: "share_document", document: "aaaaaaaa", login: "*" })).rejects.toThrow(/role/);
  await expect(ask("documents", { op: "set_publishing", document: "aaaaaaaa" })).rejects.toThrow(/domain/);
  await expect(ask("documents", { op: "revoke" })).rejects.toThrow(/token/);
});

test("admin card stays closed when a listed deploy is blocked", async () => {
  const { ask } = await panel();
  await expect(ask("settings", { op: "deploy", action: "rollback" })).rejects.toThrow(/No cloud deployer/);
});
test("admin card and execution infer only an unambiguous operation", async () => {
  const { ask, get, dir, who } = await panel();
  const args = { action: "add", provider: "google", handle: "ada@example.com", role: "user" };
  expect(await ask("people", args)).toBe("Add the user ada@example.com with the role user");
  expect(await Effect.runPromise(dir.people.list(who))).toHaveLength(0);
  await get("people").execute("add", args);
  expect((await Effect.runPromise(dir.people.list(who))).map((p) => p.handle)).toEqual(["ada@example.com"]);
  await expect(get("people").execute("wrong", { ...args, op: "people" })).rejects.toThrow();
});
test("admin card warns when the daily limit would stop this user", async () => {
  const { ask, dir } = await panel();
  await dir.activity.add("root", { "in:server": 3000000, "out:server": 900000, "in:own": 1000000 });
  const change = (value: unknown) => ask("settings", { op: "set_setting", key: "agent_daily_tokens", value });
  for (const limit of [2000000, "2000000", 3900000]) expect(await change(limit)).toMatch(/3,900,000.*midnight UTC/);
  for (const limit of [3900001, null, "off"]) expect(await change(limit)).not.toContain("midnight UTC");
});
test("admin card is unnecessary for test_connection and it reports missing configuration", async () => {
  const { ask, get } = await panel();
  const args = { op: "test_connection" };
  expect(await ask("settings", args)).toBeNull();
  expect((await get("settings").execute("test", args)).content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("No agent service"),
  });
});

test("test_connection checks only the deployed service without credentials or redirects", async () => {
  const requests: Request[] = [];
  const origin = "https://erga.example.com";
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(req.clone());
      return requests.length === 1
        ? new Response(null, {
            status: 401,
            headers: { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true" },
          })
        : Response.redirect(new URL("/next", req.url));
    },
  });
  try {
    const url = fake.url.origin;
    const dir = new Directory(memory(), { admins: ["root"], defaults: { agent_service_url: url } });
    const who = { login: "root", admin: true };
    const caller = { dir, who, origin };
    const testService = () => Effect.runPromise(OPERATIONS.find((op) => op.name === "test_connection")!.run({}, caller));
    expect(await testService()).toMatchObject({ reachable: true, allowsErga: true, status: 401 });
    expect(requests[0].url).toBe(url + "/me");
    expect(requests[0].headers.get("Origin")).toBe(origin);
    for (const h of ["Cookie", "Authorization"]) expect(requests[0].headers.has(h)).toBe(false);
    expect(await testService()).toMatchObject({ reachable: true, allowsErga: false, status: 302 });
    await Effect.runPromise(dir.config.set(who, "agent_service_url", "http://127.0.0.1:1"));
    expect(await testService()).toMatchObject({ reachable: null });
    expect(requests.length).toBe(2);
  } finally {
    fake.stop(true);
  }
});
