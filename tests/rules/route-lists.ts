// The router's lists, read for the rules that hold every route to something: its audit (agent-actions.test.ts) and
// its first part's place among the reserved names (reserved-names.test.ts).

import type { Action } from "../../contracts/http/index.ts";

export const ROOT = new URL("../../", import.meta.url).pathname;

/** The files that answer routes from a RouteRow list (ROUTES; server/documents/routes.ts has PAGES too). */
export const ROUTE_FILES = [
  "server/app.ts",
  "server/api.ts",
  "server/admin/routes.ts",
  "server/documents/routes.ts",
  "server/identity/tokens-page.ts",
  "server/news/routes.ts",
  "agents/person/routes.ts",
  "worker/dev.ts",
];

const listsOf = async (file: string): Promise<Action[]> => {
  const m = (await import(ROOT + file)) as { ROUTES?: Action[]; PAGES?: Action[] };
  return [...(m.ROUTES ?? []), ...(m.PAGES ?? [])];
};

/**
 * Each file's rows. Trap: worker/dev.ts reaches the Worker's platform, which only Vite loads (import.meta.glob), so
 * the test that calls this mocks that module first, in its own file: the unit runner runs a file that says
 * `mock.module` alone (dev/unit.ts), and a mock made here would reach the tests that run beside it.
 */
export const routeLists = async (): Promise<Record<string, Action[]>> =>
  Object.fromEntries(await Promise.all(ROUTE_FILES.map(async (f) => [f, await listsOf(f)] as const)));
