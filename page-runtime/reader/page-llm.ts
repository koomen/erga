// The Document LLM API in the page, window.ergaLLM (contracts/page/llm.ts): each ask goes to the viewer
// (client/common/page-llm.ts, client/viewer/viewer.ts), which asks the server and sends the answer back.

import { makeErgaLLM, type LlmAnswer, type LlmOp } from "../../contracts/page/llm";

/** Gives the page window.ergaLLM. What it returns takes each of the viewer's answers (erga-llm-answer). */
export function offerLlm(tell: (m: unknown) => void): (id: number, answer: LlmAnswer) => void {
  let llmId = 0;
  const llmWaits = new Map<number, (a: LlmAnswer) => void>();
  window.ergaLLM = makeErgaLLM(
    (o) =>
      new Promise((done) => {
        const id = ++llmId;
        llmWaits.set(id, done);
        let m: LlmOp;
        try {
          m = JSON.parse(JSON.stringify(o));
        } catch {
          llmWaits.delete(id);
          return done({ ok: false, error: "The ask isn't plain JSON.", code: "error" });
        }
        tell({ ...m, type: "erga-llm", id });
        setTimeout(
          () => {
            if (!llmWaits.delete(id)) return;
            done(
              o.op == "ask"
                ? { ok: false, error: "Erga didn't answer.", code: "error" }
                : { ok: true, result: { on: false, model: null, signedIn: false } }
            );
          },
          o.op == "ask" ? 120_000 : 10_000
        );
      })
  );
  return (id, answer) => {
    const done = llmWaits.get(id);
    llmWaits.delete(id);
    done?.(answer);
  };
}
