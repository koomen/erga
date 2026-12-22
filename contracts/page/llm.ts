// window.ergaLLM, the Document LLM API: the page-side contract shared by the reader script inside a document frame
// (page-runtime/reader/page-llm.ts), published site pages (client/inline/site-llm.ts), and the shell's fetch owner
// (client/common/page-llm.ts). Plain TypeScript (zero Effect, zero shell imports).

export type LlmOp = { op: "status" } | { op: "ask"; system?: unknown; messages?: unknown; max_tokens?: unknown } | { op: "sign-in" };
export type LlmCode = "sign_in" | "off" | "limit" | "error";
export type LlmAnswer = { ok: true; result: unknown } | { ok: false; error: string; code: LlmCode };
export interface LlmStatus {
  on: boolean;
  model: string | null;
  signedIn: boolean;
}
export interface ErgaLLM {
  status(): Promise<LlmStatus>;
  ask(o: { system?: string; messages: { role: "user" | "assistant"; content: string }[]; max_tokens?: number }): Promise<{ text: string }>;
  signIn(): void;
}

declare global {
  interface Window {
    ergaLLM?: ErgaLLM;
  }
}

const CODES: LlmCode[] = ["sign_in", "off", "limit", "error"];

/** The page's ergaLLM, over `send` (which answers each op). */
export function makeErgaLLM(send: (op: LlmOp) => Promise<LlmAnswer>): ErgaLLM {
  const run = async (op: LlmOp) => {
    const a = await send(op);
    if (a.ok) return a.result;
    throw Object.assign(new Error(a.error), { code: CODES.includes(a.code) ? a.code : "error" });
  };
  const api: ErgaLLM = {
    status: () => run({ op: "status" }) as Promise<LlmStatus>,
    ask: (o) => run({ op: "ask", system: o?.system, messages: o?.messages, max_tokens: o?.max_tokens }) as Promise<{ text: string }>,
    signIn: () => void send({ op: "sign-in" }),
  };
  return Object.freeze(api);
}
