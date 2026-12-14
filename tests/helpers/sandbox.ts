// The sandbox a page's own API runs in, for the tests (bun): the same main module as the Worker Loader's
// (document/api/page-api.ts, SANDBOX_MAIN), the code beside it in a folder of its own, imported in this process.
// Erga's shared modules that the code imports (/erga/deck/api.js) are the repo's (templates/shared/), beside it as the
// Worker has them (worker/sandbox.ts): each one that it names, and those that these import from their own place. So a
// module that the Worker would lack is lacking here too.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sharedImports, sharedParts } from "../../contracts/page/ops";
import { SANDBOX_MAIN, type Sandbox } from "../../document/api/page-api";

const SHARED = join(import.meta.dir, "../../templates/shared");

export const testSandbox: Sandbox = async (code, call) => {
  const dir = mkdtempSync(join(tmpdir(), "erga-sandbox-"));
  const own = sharedImports(code, (path) => `./erga/${path}`);
  const parts = await sharedParts(own.paths, async (path) =>
    existsSync(join(SHARED, path)) ? readFileSync(join(SHARED, path), "utf8") : null
  );
  for (const [path, text] of Object.entries(parts)) {
    mkdirSync(dirname(join(dir, "erga", path)), { recursive: true });
    writeFileSync(join(dir, "erga", path), text);
  }
  writeFileSync(join(dir, "main.js"), SANDBOX_MAIN);
  writeFileSync(join(dir, "api.js"), own.code);
  const main = (await import(join(dir, "main.js"))).default as { fetch(r: Request): Promise<Response> };
  const answer = (await (await main.fetch(new Request("http://sandbox/", { method: "POST", body: JSON.stringify(call) }))).json()) as {
    ok: boolean;
    value?: unknown;
    error?: string;
  };
  if (!answer.ok) throw new Error(answer.error ?? "it failed");
  return answer.value;
};
