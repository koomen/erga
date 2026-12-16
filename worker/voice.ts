// The page's voice socket joined to the server's own to Google's Live API (agents/person/voice.ts says what goes
// each way): a WebSocketPair for the page, and fetch's upgrade to Google (on Cloudflare, and on celld on AWS, whose
// fetch upgrades too: worker/browser.ts reaches its Chrome so). A host whose fetch gives no socket, or that can't
// reach Google, gets "off": the page uses the browser's own speech.
//
// The key goes to Google in a header, and every message to the page has it masked: a refusal's body, a close's
// reason, an error's message or the check's error may name it (tests/unit/worker/voice-relay.test.ts). Trap: mask a
// text before cutting it short; a cut through the key leaves a part that no mask finds. Mask each text before
// JSON.stringify: after it, a JSON-escaped key in a text is escaped twice and no mask finds it, yet the page reads it back.

import { checkOf, fromGoogle, setupMessage, toGoogle, type VoiceSetup } from "../agents/person/voice";

const LIVE = "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** The part of a WebSocket the relay uses (Cloudflare's, with accept()). */
export interface Sock {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message" | "close", f: (e: { data?: unknown; code?: number; reason?: string }) => void): void;
}
/** Opens the socket to Google: fetch, with its upgrade. */
export type Connect = (
  url: string,
  init: { headers: Record<string, string> }
) => Promise<{ status: number; webSocket?: Sock | null; text(): Promise<string> }>;

/** The page's socket, joined to one of the server's own to Google. */
export function voiceSocket(o: VoiceSetup): Response {
  const [client, page] = Object.values(new WebSocketPair());
  joinVoice(page as unknown as Sock, o, (url, init) => fetch(url, init) as ReturnType<Connect>);
  return new Response(null, { status: 101, webSocket: client });
}

/** `text` with the key in it, as it is, address-encoded or JSON-escaped, replaced. */
const masked = (text: string, key: string) =>
  [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)].reduce((t, k) => t.replaceAll(k, "[the key]"), text);

/** Joins the page's socket (accepted here) to Google's, through `connect`. */
export function joinVoice(page: Sock, o: VoiceSetup, connect: Connect) {
  page.accept();
  const key = o.key;
  // The Workers logs: what Google did, key masked (a socket's life is otherwise one "canceled" line).
  const log = (text: string) => console.log(`voice: ${key ? masked(text, key) : text}`.slice(0, 300));
  const say = (m: object) => {
    try {
      page.send(JSON.stringify(m, (_, v) => (key && typeof v === "string" ? masked(v, key) : v)));
    } catch {
      /* the page left */
    }
  };
  const off = (reason: string, error: boolean) => {
    if (error) log(`off: ${reason}`);
    say({ off: reason, error });
    page.close(1000, "off");
  };
  if (!key) return off(o.reason, false);
  void relay(key, o, page, say, off, log, connect);
}

async function relay(
  key: string,
  o: VoiceSetup,
  page: Sock,
  say: (m: object) => void,
  off: (r: string, e: boolean) => void,
  log: (text: string) => void,
  connect: Connect
) {
  let ready = false;
  try {
    const res = await connect(LIVE, { headers: { Upgrade: "websocket", "x-goog-api-key": key } });
    const up = res.webSocket;
    if (!up)
      return off(
        `Google refused the connection (${res.status}): ${masked(await res.text(), key).slice(0, 300) || "this server's fetch gave no socket"}`,
        true
      );
    up.accept();
    up.send(setupMessage());
    // Google's frames come as Blobs (workerd's fetch upgrade; a string or an ArrayBuffer elsewhere), read one after
    // another so their order holds, and the close after them. Trap: TextDecoder throws on a Blob, and a throw here
    // loses every message without a word (2026-12-11: setupComplete never reached the page).
    let inOrder = Promise.resolve();
    const then = (f: () => Promise<void> | void) =>
      (inOrder = inOrder
        .then(f)
        .catch((err: unknown) => log(`a message from Google couldn't be read: ${err instanceof Error ? err.message : err}`)));
    let heardAny = false;
    up.addEventListener("message", (e) =>
      then(async () => {
        const raw = typeof e.data == "string" ? e.data : await new Response(e.data as Blob | ArrayBuffer).text();
        const heard = fromGoogle(raw);
        if (!heardAny) log(`Google's first message: ${raw.replace(/\s+/g, " ")}`);
        heardAny = true;
        if (!heard) return;
        if ("ready" in heard) {
          ready = true;
          say({ ready: true, pause: o.pauseSeconds });
        } else if ("dropped" in heard) {
          // (Its length, not its words.) The page hears only that it was dropped: its interim goes with it.
          log(`Google's ${heard.final ? "final" : "interim"} couldn't be speech (${heard.dropped} characters): dropped`);
          say({ dropped: true });
        } else {
          if (heard.final) log(`Google's final: ${heard.text.length} characters`);
          say(heard);
        }
      })
    );
    up.addEventListener("close", (e) =>
      then(() => {
        log(`Google closed (${e.code}${e.reason ? `: ${e.reason}` : ""})`);
        if (!ready) return off(`Google closed the connection: ${e.reason || `code ${e.code}`}`, true);
        if (e.reason) say({ error: `Google closed the connection: ${e.reason}` });
        page.close(1000, "google closed");
      })
    );
    page.addEventListener("message", (e) => {
      const raw = typeof e.data == "string" ? e.data : "";
      const check = checkOf(raw);
      if (check) {
        // Each answer and its time go to the logs (not the words): which way a turn went shows there.
        const t0 = Date.now();
        return void o.check(check.text, check.last).then((r) => {
          log(
            `check ${check.seq}: ${"verdict" in r ? `${r.verdict} by ${r.by}` : "error"} in ${Date.now() - t0} ms${"error" in r ? `: ${r.error}` : ""}`
          );
          say({ seq: check.seq, ...r });
        });
      }
      const input = toGoogle(raw);
      if (input && ready) up.send(input);
    });
    page.addEventListener("close", () => {
      try {
        up.close(1000, "page closed");
      } catch {
        /* already closed */
      }
    });
  } catch (e) {
    off(`Couldn't reach Google: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}
