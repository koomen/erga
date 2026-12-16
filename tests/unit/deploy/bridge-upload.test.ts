// The release's bridge step (.github/workflows/release.yml), run as GitHub runs it, with a gh, a curl and a sleep of
// this test's: gh keeps what it uploads in a directory, and curl answers from it as GitHub's download URL does.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const yml = readFileSync(join(import.meta.dir, "../../../.github/workflows/release.yml"), "utf8");
const step = yml.slice(yml.indexOf("      - name: bridge\n"));
const lines = step.slice(step.indexOf("        run: |\n") + 15).split("\n");
const run = lines
  .slice(
    0,
    lines.findIndex((l) => !l.startsWith(" ".repeat(10)))
  )
  .map((l) => l.slice(10))
  .join("\n");

// gh fails its first `failures` uploads of a file named `of` with GitHub's 502.
function bridgeStep(failures: number, of = "") {
  const dir = mkdtempSync(join(tmpdir(), "bridge-upload-"));
  const [bin, served, out] = ["bin", "served", "bridge-release"].map((d) => join(dir, d));
  for (const d of [bin, served, out]) mkdirSync(d);
  writeFileSync(join(out, "bridge.js"), "bridge\n");
  writeFileSync(join(out, "install.sh"), "install\n");
  writeFileSync(join(out, "latest.json"), '{"version":"2"}\n');
  writeFileSync(join(dir, "fails"), `${failures}`);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >>"${dir}/log"\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  tool(
    "gh",
    `[ "$2" = upload ] || exit 0
n=$(cat "${dir}/fails"); if [[ "$*" == *"${of}"* ]] &&  [ "$n" -gt 0 ]; then echo $((n - 1)) >"${dir}/fails"; echo "HTTP 502: Bad Gateway" >&2; exit 1; fi
for f in "$@"; do [ -f "$f" ] && cp "$f" "${served}/"; done; exit 0`
  );
  tool("curl", `f="${served}/$(basename "\${@: -1}")"; [ -f "$f" ] || exit 22; cat "$f"`);
  tool("sleep", "");
  const p = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", run], {
    cwd: dir,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      GITHUB_REF_NAME: "main",
      GITHUB_REF_TYPE: "branch",
      GITHUB_REPOSITORY: "example/erga",
      GITHUB_SERVER_URL: "https://github.com",
    },
  });
  const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  const has = (f: string) => {
    try {
      return readFileSync(join(served, f), "utf8");
    } catch {
      return null;
    }
  };
  return { ok: p.exitCode === 0, log, latest: has("latest.json"), bridge: has("bridge.js") };
}

test("the bridge step tries an upload again after GitHub's 502, and puts latest.json up last", () => {
  const r = bridgeStep(2);
  expect(r).toMatchObject({ ok: true, latest: '{"version":"2"}\n', bridge: "bridge\n" });
  const uploads = r.log.filter((l) => l.startsWith("gh release upload"));
  expect(uploads.map((l) => l.split(" ").slice(4, -3).join(" "))).toEqual([
    "bridge-release/install.sh bridge-release/bridge.js",
    "bridge-release/install.sh bridge-release/bridge.js",
    "bridge-release/install.sh bridge-release/bridge.js",
    "bridge-release/latest.json",
  ]);
  expect(r.log.filter((l) => l.startsWith("sleep"))).toEqual(["sleep 10", "sleep 20"]);
  // It ends after the download URL answered with this build's latest.json.
  expect(r.log.at(-1)).toBe(
    "curl --fail --silent --show-error --location https://github.com/example/erga/releases/download/bridge-latest/latest.json"
  );
});

test("a bridge step whose uploads all fail fails after 4 tries, with no latest.json up", () => {
  const r = bridgeStep(99);
  expect(r).toMatchObject({ ok: false, latest: null, bridge: null });
  expect(r.log.filter((l) => l.startsWith("gh release upload")).length).toBe(4);
  // A 502 on latest.json alone: the step tries it again, and fails if it never answers.
  const late = bridgeStep(99, "latest.json");
  expect(late).toMatchObject({ ok: false, latest: null, bridge: "bridge\n" });
});
