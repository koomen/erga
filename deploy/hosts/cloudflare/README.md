# Erga on Cloudflare

For a new server, follow [Install on Cloudflare](../../../README.md#setup) through the first admin's sign-in.

## Auditing a deployment

`bun erga audit <host> [--out <dir>]` answers one question for an outside reviewer: does this Cloudflare instance run
exactly what the code and its entry say, with the security posture the code claims? It only reads. It needs a
Cloudflare token that can read the account's Workers and D1 databases (`CLOUDFLARE_API_TOKEN`, or `bunx cf auth
login`), a clone of the repository with the running commit, and the instance's entry (`.erga/config.json`: no
secrets), which the operator hands over. It prints each fact and writes an evidence folder with `SHA256SUMS`
(default `.erga/audits/<worker>-evidence-<time>/`); any fact that differs, or that it could not read, fails the command.

What it proves, at the moment it runs:

- **Code.** One Worker version serves every request, and the public health answer names that version's own upload
  (`ERGA_UPLOAD`), so it is the one that answers. Its modules, as Cloudflare gives them back, are byte for byte
  GitHub's build of its commit in `ghcr.io` (`.github/workflows/release.yml`); the main module holds the gate. Its
  compatibility date and flags, Durable Object exports and static files' config (with `_headers`) are the build's.
  Every static file the front door serves is the build's, byte for byte: a page may differ only by what the server
  puts before its `</body>` (the account corner), and a file it does not serve (404) is no risk.
- **Settings.** Every plain setting is what a deploy of the build gives the entry (`workerMetadata`), with the deploy
  facts (`ERGA_DEPLOY`) compared as JSON. Every other binding (database, bucket, Durable Objects, deployer) names the
  instance's own. The Worker holds only the secrets the code reads, and `SECRETS_KEY` and `SESSION_SECRET`; no
  development sign-in; external agents as the entry says (unset means `oauth`). Secrets appear only by name, or as
  `(set)`.
- **Front door.** Requests with no sign-in from the reviewer's network: plain HTTP is not served; `/mcp` and
  `/api/agent/bridge` are refused (401), `/tokens/new` and `/oauth/token` too; with external agents off, `/mcp` and the
  OAuth metadata do not exist (404); on an instance for members only (`SSO`), pages are refused.

What it does not prove: that GitHub's build is the source (rebuild the commit with `bun deploy/pipeline/build.ts` and
compare `release-github.sha256`); the static files of an instance for members only, which Cloudflare cannot give back
and a stranger never gets (a known gap: the fact proves only that each is refused to a stranger); Cloudflare's own settings around the Worker (Access, DNS, WAF); anything
after it ran.
