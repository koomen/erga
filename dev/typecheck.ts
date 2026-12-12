// Effect diagnostics share the compiler pass. Browser code has no Effect dependency.
export const typecheck = [
  ["node_modules/.bin/effect-tsgo", "tsc", "-p", "tsconfig.json"],
  ["node_modules/.bin/effect-tsgo", "tsc", "-p", "tsconfig.workers.json"],
  ["node_modules/.bin/tsc", "-p", "tsconfig.browser.json"],
];
