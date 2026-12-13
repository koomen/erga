// What an agent with a document token may not share (AGENTS.md rule 1; server/operations/documents.ts share_document):
// the document with everyone who can sign in, by a share link or its reset, or with someone it first lets sign in
// (add_user). Each opens the document to people the token's person did not name, and an outside agent has no place
// where the person is asked first (their own agent asks in its panel). The refusal says to ask the person. A share
// with a person by name, and taking any share away, still work: through the tests' server, as the owner's token and
// as an editor's.

import * as Effect from "effect/Effect";
import { guideFor, OPERATIONS, runOperation, type Caller } from "../../../server/operations/index.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "../api/fixtures.ts";

const share = OPERATIONS.find((o) => o.name == "share_document")!;

export async function checkDocumentTokenShares(failures: string[]): Promise<void> {
  const s = server();
  const check = (ok: unknown, msg: string) => void (ok || failures.push(`document token shares: ${msg}`));
  try {
    const admin = { login: "tester", admin: true };
    for (const login of ["ada", "bob", "cy"]) await s.dir.users.signedIn(login, login, { create: true });
    await Effect.runPromise(s.dir.setSignIn(admin, "people"));
    const doc = (await s.dir.add({ id: "doctok11", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "bob", "editor"));
    const as = (login: string, token: boolean): Caller => ({
      dir: s.dir,
      who: { login, ...(token ? { onlyDoc: doc.id, via: "docbot" } : {}) },
      origin: ROOT,
      platform: s.platform,
    });
    const run = (caller: Caller, args: Record<string, unknown>) =>
      runOperation(share, { document: doc.id, ...args }, caller).then(
        () => "ok",
        (e: { status?: number; message: string }) => `${e.status} ${e.message}`
      );
    const now = async () =>
      JSON.stringify([
        (await s.dir.permissions(doc.id)).map((p) => `${p.login}:${p.role}`),
        await s.dir.links.token(doc.id),
        (await Effect.runPromise(s.dir.users.list(admin))).map((u) => u.login).sort(),
      ]);
    const refused =
      "403 A document token opens a document only to people by name: ask the person to do this in the document's Share dialog or its settings.";
    // The manual says so to the token's agent, and nothing of a token to another.
    check(
      (await guideFor(as("ada", true))).includes(`one document only (id ${doc.id}), and shares it only with people by name.`),
      "the manual says it"
    );
    check(!(await guideFor(as("ada", false))).includes("token"), "the manual says nothing of a token to the person's other agents");
    // The owner's token, and the token of an editor by name: neither opens it wider.
    for (const who of ["ada", "bob"]) {
      const token = as(who, true);
      for (const [args, what] of [
        [{ login: "*", role: "viewer" }, "a share with everyone"],
        [{ login: "/s", role: "viewer" }, "a share link"],
        [{ login: "/S", role: "editor" }, "a share link, in another spelling"],
        [{ login: "/s", reset_link: true }, "a reset with no link"],
        [{ login: "newcomer@example.com", role: "viewer", add_user: true }, "a share that lets someone sign in"],
      ] as const) {
        const before = await now();
        const said = await run(token, args);
        check(said == refused, `${who}'s token: ${what} is refused with the words (${said})`);
        check((await now()) == before, `${who}'s token: ${what} changed nothing`);
      }
      // By name it shares, and takes the share away.
      check((await run(token, { login: "cy", role: "commenter" })) == "ok", `${who}'s token shares it with a person by name`);
      check((await s.dir.role(doc.id, "cy")) == "commenter", `${who}'s token: the share by name is made`);
      check((await run(token, { login: "cy", role: "none" })) == "ok", `${who}'s token takes a share by name away`);
      check((await s.dir.role(doc.id, "cy")) == null, `${who}'s token: the share by name is gone`);
    }
    // What the person made themself: the token changes no role of it and resets no link, and takes it away.
    const ada = as("ada", false);
    check((await run(ada, { login: "*", role: "viewer" })) == "ok", "the person shares it with everyone");
    check((await run(ada, { login: "/s", role: "viewer" })) == "ok", "the person makes its share link");
    const link = await s.dir.links.token(doc.id);
    const token = as("ada", true);
    const before = await now();
    check((await run(token, { login: "*", role: "editor" })) == refused, "the token raises no share with everyone");
    check((await run(token, { login: "/s", role: "editor" })) == refused, "the token raises no share link");
    check((await run(token, { login: "/s", reset_link: true })) == refused, "the token resets no share link");
    check((await run(token, { login: "/s", role: "none", reset_link: true })) == refused, "nor with the role none beside the reset");
    check((await run(token, { login: " /S ", role: "none", reset_link: true })) == refused, "nor so in another spelling of the link");
    check((await now()) == before && !!link, "and none of them changed anything");
    check(
      (await run(token, { login: "*", role: "none" })) == "ok" && (await s.dir.role(doc.id, "*")) == null,
      "the token takes the share with everyone away"
    );
    check(
      (await run(token, { login: "/s", role: "none" })) == "ok" && (await s.dir.links.token(doc.id)) == null,
      "the token turns the share link off"
    );
    // The owner's switch: a document token turns it off, and never on (on, each editor by name shares it as they like).
    check((await run(ada, { editors_share: false })) == "ok", "the person turns the switch off");
    check(
      (await run(token, { editors_share: true })) == refused,
      `the token does not turn the switch on (${await run(token, { editors_share: true })})`
    );
    check((await s.dir.get(doc.id))!.editorsShare === false, "and the switch is off still");
    check((await run(ada, { editors_share: true })) == "ok" && (await s.dir.get(doc.id))!.editorsShare === true, "the person turns it on");
    check(
      (await run(token, { editors_share: false })) == "ok" && (await s.dir.get(doc.id))!.editorsShare === false,
      "the token turns it off"
    );
    // Publishing puts the document on a domain, for anyone: no document token does it, an admin's neither (a document
    // token never has admin power), nor an editor's.
    await Effect.runPromise(s.dir.users.setRole(admin, "ada", "admin"));
    for (const who of ["ada", "bob"])
      for (const [name, args] of [
        ["publish_document", {}],
        ["set_publishing", { domain: "example.com" }],
        ["set_publishing", { domain: "" }],
      ] as const) {
        const op = OPERATIONS.find((o) => o.name == name)!;
        const said = await runOperation(op, { document: doc.id, ...args }, as(who, true)).then(
          () => "ok",
          (e: { status?: number; message: string }) => `${e.status} ${e.message}`
        );
        check(said.startsWith("403 "), `${who}'s token: ${name} ${JSON.stringify(args)} is refused (${said})`);
      }
    // (The admin's own page is not refused so: what it is told is about the domain.)
    const own = await runOperation(
      OPERATIONS.find((o) => o.name == "publish_document")!,
      { document: doc.id },
      { ...ada, who: { login: "ada", admin: true } }
    ).then(
      () => "ok",
      (e: { status?: number; message: string }) => `${e.status} ${e.message}`
    );
    check(!own.startsWith("403 "), `the admin's own publish is not refused as the token's is (${own})`);
    // The Document LLM API: "all" lets people who are not signed in call the server's model from a published page.
    // The token does not open it to them, alone or beside another setting; the rest it sets as before.
    const who = async () => (await s.dir.pageLlm.setting(doc.id)).who;
    for (const args of [
      { llm_api_who: "all" },
      { llm_api: true, llm_api_who: "all" },
      { login: "cy", role: "viewer", llm_api_who: "all" },
    ]) {
      const said = await run(token, args);
      check(said == refused, `the token does not open the Document LLM API to all (${JSON.stringify(args)}: ${said})`);
    }
    check((await who()) == "signed_in" && (await s.dir.role(doc.id, "cy")) == null, "and nothing changed");
    check((await run(token, { llm_api: true })) == "ok" && (await s.dir.pageLlm.setting(doc.id)).on, "the token turns the API on");
    check((await run(ada, { llm_api_who: "all" })) == "ok" && (await who()) == "all", "the person opens it to all");
    check((await run(token, { llm_api_who: "all" })) == refused, "which the token does not say again");
    check(
      (await run(token, { llm_api_who: "signed_in" })) == "ok" && (await who()) == "signed_in",
      "the token closes it to signed-in viewers"
    );
    check((await run(token, { llm_api: false })) == "ok" && !(await s.dir.pageLlm.setting(doc.id)).on, "and turns the API off");
    // What the call leaves counts, not only what it says: the person chose all and turned the API off. The token
    // does not turn it on for all, nor touch it while it is on for all; it turns it on for signed-in viewers, and off.
    const llm = async () => JSON.stringify(await s.dir.pageLlm.setting(doc.id).then((l) => [l.on, l.who]));
    check((await run(ada, { llm_api_who: "all" })) == "ok" && (await llm()) == '[false,"all"]', "the person chooses all, with the API off");
    for (const args of [{ llm_api: true }, { login: "cy", role: "viewer", llm_api: true }]) {
      const said = await run(token, args);
      check(said == refused, `the token does not turn on an API that is for all (${JSON.stringify(args)}: ${said})`);
    }
    check((await llm()) == '[false,"all"]' && (await s.dir.role(doc.id, "cy")) == null, "and nothing changed");
    check(
      (await run(token, { llm_api: true, llm_api_who: "signed_in" })) == "ok" && (await llm()) == '[true,"signed_in"]',
      "the token turns it on for signed-in viewers"
    );
    check((await run(ada, { llm_api_who: "all" })) == "ok" && (await llm()) == '[true,"all"]', "the person opens it to all, on");
    for (const args of [{ llm_api: true }, { llm_api_model: (await s.dir.pageLlm.setting(doc.id)).model }]) {
      const said = await run(token, args);
      check(said == refused, `the token leaves an API alone that is on for all (${JSON.stringify(args)}: ${said})`);
    }
    check((await run(token, { llm_api: false })) == "ok" && (await llm()) == '[false,"all"]', "the token turns it off");
  } finally {
    await disposeServer(s);
  }
}
