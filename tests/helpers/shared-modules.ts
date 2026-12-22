// Before the unit tests (bunfig.toml): a template's api.js imports Erga's shared modules by their path on an Erga
// ("/erga/html.js"). A test that imports the api.js itself gets the repository's (templates/shared/).

import { join } from "node:path";

const SHARED = join(import.meta.dir, "../../templates/shared");

Bun.plugin({
  name: "erga-shared-modules",
  setup(build) {
    build.onResolve({ filter: /^\/erga\// }, ({ path }) => ({ path: join(SHARED, path.slice("/erga/".length)) }));
  },
});
