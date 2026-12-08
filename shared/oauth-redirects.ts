// Pure parsers for deploy-configured external-agent OAuth settings (shared by Worker startup and `bun erga setup`).

/** Validates one OAuth redirect URI (https://, or http:// loopback; no fragment or whitespace; <= 500 chars). */
export function validRedirectUri(raw: string): string | null {
  const u = raw.trim();
  if (!u || u.length > 500 || u.includes("#") || /\s/.test(u) || !URL.canParse(u)) return null;
  const parsed = new URL(u);
  if (parsed.protocol == "https:") return u;
  if (parsed.protocol == "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return u;
  return null;
}

/** Parses an env var of OAuth redirect URIs (JSON string array or comma/whitespace-separated list). Throws on invalid input. */
export function parseRedirectList(raw: string | undefined, name: string): string[] {
  const text = (raw ?? "").trim();
  if (!text) return [];
  let items: unknown[];
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${name} must be a JSON array of redirect URIs or a comma/space-separated list.`);
    }
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v == "string")) throw new Error(`${name} must be a JSON array of strings.`);
    items = parsed;
  } else {
    items = text.split(/[\s,]+/).filter(Boolean);
  }
  const out: string[] = [];
  for (const item of items) {
    const valid = validRedirectUri(String(item));
    if (!valid)
      throw new Error(`${name} has an invalid redirect URI ("${String(item)}"): use https:// or http://localhost, with no # fragment.`);
    if (!out.includes(valid)) out.push(valid);
  }
  return out;
}

const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Parses PRIVATE_AGENT_HOST (lowercase hostname, or null when unset). Throws on invalid input. */
export function parsePrivateHost(raw: string | undefined): string | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v) return null;
  if (!HOST_RE.test(v)) throw new Error(`PRIVATE_AGENT_HOST isn't a hostname (got "${raw}").`);
  return v;
}
