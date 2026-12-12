// Two independent paths for a title change: a pending edit in the naming card and updates on a commenter’s socket.
import { expect, test } from "bun:test";
import { until } from "../../helpers/until";
import type { Shell } from "../../../client/shell/shell";
import { createViewerEnv, makeEvent } from "../../../dev/oracles/client/viewer-dom-harness";

test("a second rename stays visible and queued until its own acknowledgement", async () => {
  const env = createViewerEnv({ base: "/d/paper", page: "index.html", title: "Original" });
  try {
    env.doc.body.innerHTML = `<button id="doc-title"><span id="doc-title-text"></span></button><a id="btn-edit"></a>
      <div id="pages" hidden></div><div id="naming" hidden></div>`;
    const form = env.doc.createElement("form");
    form.id = "naming-form";
    form.innerHTML = '<input id="naming-title"><input id="naming-slug"><button id="naming-cancel"></button>';
    env.doc.getElementById("naming")!.appendChild(form);
    const sends: string[] = [];
    let acknowledge!: (ok: boolean) => void;
    const name = { id: "paper", owner: "ada", title: "Original", slug: "paper", address: "/ada/paper", titleSet: true, slugSet: true };
    const { mountNaming } = await import("../../../client/shell/naming");
    const card = mountNaming({
      info: { docName: name },
      as: "",
      pagePath: "index.html",
      editor: { state: { editing: false } },
      unsaved: { edit() {} },
      socket: {
        connected: true,
        sendTitle(title: string) {
          sends.push(title);
          return new Promise<boolean>((resolve) => {
            acknowledge = resolve;
          });
        },
      },
    } as unknown as Shell);
    const rename = (title: string) => {
      (document.getElementById("naming-title") as HTMLInputElement).value = title;
      form.dispatchEvent(makeEvent("submit"));
    };
    const kept = () => env.storage.get("erga:title:/d/paper");
    rename("First");
    // Observe the in-flight request. The next submit must send itself after this one finishes.
    const first = card.flushTitle();
    rename("Second");
    card.showName({ ...name, title: "First" });
    expect(env.doc.getElementById("doc-title-text")!.textContent).toBe("Second");
    expect(env.doc.title).toBe("Second");
    expect(sends).toEqual(["First"]);
    acknowledge(true);
    expect(await first).toBe(false);
    expect(kept()).toContain("Second");
    expect(sends).toEqual(["First", "Second"]);
    const second = card.flushTitle();
    acknowledge(true);
    expect(await second).toBe(true);
    expect(kept()).toBeUndefined();
  } finally {
    env.teardown();
  }
});

test("a commenter sees the name on hello and each subsequent rename", async () => {
  const env = createViewerEnv({ page: "index.html", title: "Original", mockWs: true });
  try {
    const { mountComment } = await import("../../../client/viewer/comment");
    env.sendReturns = false; // No frame to take the comment port in this test.
    mountComment("/d/paper", { user: "bo", name: "Bo", color: "blue" });
    const ws = await until(() => env.sockets[0]);
    ws.emitOpen();
    ws.emitMessage(JSON.stringify({ type: "hello", info: { docName: { title: "On connect", titleSet: true } } }));
    expect(env.doc.title).toBe("On connect");
    ws.emitMessage(JSON.stringify({ type: "name", name: { title: "Renamed", titleSet: true } }));
    expect(env.doc.title).toBe("Renamed");
  } finally {
    env.triggerSignedOut();
    env.sockets[0]?.close();
    env.teardown();
  }
});
