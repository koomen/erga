// The comments, and the people to mention, for the page's editor: the shell answers.

import type { FromPage } from "../../contracts/page/messages";
import type { People } from "../../contracts/page/editor";

const COMMENT_TIMEOUT_MS = 15_000;

/**
 * Narrow comments shell bridge: sends only `list`, `seen`, `resolve`, `reopen`, `people` and a picture's `image` requests to the
 * viewer shell over postMessage (handled by client/common/comment-box.ts with the person's first-party session), so the document frame
 * needs no edit key for comments. Comment writes (add, reply, edit) stay strictly inside the shell's comment box.
 */
export function makeCommentBridge(shell: string) {
  let seq = 0;
  const waits = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function call(op: "comment" | "comments" | "mention_people" | "image", args: Record<string, unknown>): Promise<unknown> {
    const id = ++seq;
    const base = { type: "erga-comment-op", id } as const;
    const { action, thread, page, replies } = args;
    let msg: Extract<FromPage, { type: "erga-comment-op" }>;
    if (op == "mention_people") msg = { ...base, op: "people" };
    else if (op == "image" && typeof args.id == "string") msg = { ...base, op: "image", image: args.id };
    else if (op == "comments") msg = { ...base, op: "list", ...(typeof page == "string" ? { page } : {}) };
    else if (action === "seen" && typeof thread == "string" && Array.isArray(replies)) msg = { ...base, op: action, thread, replies };
    else if ((action === "resolve" || action === "reopen") && typeof thread == "string" && thread) msg = { ...base, op: action, thread };
    else return Promise.reject(new Error("Unsupported comment action."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!waits.delete(id)) return;
        reject(new Error("The server didn't answer. Check the connection, and try again."));
      }, COMMENT_TIMEOUT_MS);
      waits.set(id, { resolve, reject, timer });
      try {
        window.parent.postMessage(msg, shell);
      } catch {
        clearTimeout(timer);
        waits.delete(id);
        reject(new Error("The viewer connection is gone."));
      }
    });
  }

  function receive(data: Record<string, unknown>): void {
    const id = typeof data.id == "number" ? data.id : null;
    if (id == null) return;
    const w = waits.get(id);
    if (!w) return;
    waits.delete(id);
    clearTimeout(w.timer);
    if (data.ok === true) w.resolve(data.result);
    else
      w.reject(
        new Error(
          typeof data.error == "string" && data.error ? data.error : "The server didn't answer. Check the connection, and try again."
        )
      );
  }

  function stop(): void {
    for (const [, w] of waits) {
      clearTimeout(w.timer);
      w.reject(new Error("The editor stopped."));
    }
    waits.clear();
  }

  /** The editors to mention with "@" in the page's text (templates/shared/text/ui/slash.ts). */
  const people = () => call("mention_people", {}).then((r) => (r as { people: People }).people);
  /** A comment's picture's bytes, by its id. */
  const picture = (id: string) => call("image", { id }).then((b) => (b instanceof Blob ? b : Promise.reject(new Error("No picture."))));

  return { call, receive, stop, people, picture };
}
