// Before the unit tests (bunfig.toml): a unit test asks no server outside this machine. A request to one gets no
// answer here, as with no network, and the test that made it fails at its end, with the address.
//
// Trap: code that asks a provider (GitHub, Google, a model) takes the answer's delay and the provider's limits into the
// test. tests/unit/server/auth.test.ts asked github.com two times in one test: 0.3 s on a desk, over the test's 5 s on GitHub's
// runner. Give the code a fake of the provider (fakeGithub in tests/unit/server/auth.test.ts), on an origin of the test's own.
import { afterEach } from "bun:test";

const real = globalThis.fetch;
const HERE = /^(127\.0\.0\.1|localhost|\[::1\]|.+\.localhost)$/;
let asked: string[] = [];

globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
  if (!/^https?:$/.test(url.protocol) || HERE.test(url.hostname)) return real(input, init);
  asked.push(url.origin + url.pathname);
  return Promise.reject(new TypeError(`no network in a unit test: ${url.origin}`));
}, real) as typeof fetch;

// Nor a program of this machine's that the test didn't start: a socket file (`ws+unix:`) outside the temp folders.
// Trap: a daemon in a test that attaches a Codex and gives no `codexPort` joins the desk's real Codex app server
// (bridge/attach/codex-join.ts). On 2026-12-21 one did, and asked it for a conversation.
const RealSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends RealSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const path = /^ws\+unix:\/\/(.*)$/.exec(String(url))?.[1];
    if (path !== undefined && !/^(\/private)?(\/tmp|\/var\/folders)\//.test(path)) {
      asked.push(String(url));
      throw new TypeError(`no socket of this machine's programs in a unit test: ${path}`);
    }
    super(url, protocols);
  }
};

afterEach(() => {
  const outside = asked;
  asked = [];
  if (outside.length)
    throw new Error(
      `This test asked ${outside.join(", ")}. A unit test asks no server outside this machine: give the code a fake (tests/helpers/no-network.ts).`
    );
});
