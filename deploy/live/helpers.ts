// Pure decision, URL-masking, and bounded-concurrency helpers for `bun erga live` (deploy/live/checks.ts).

const AUTH_TRANSIT = /^\/(?:auth\/(?:oidc|sign-in|logout|callback)|_edge\/|oauth2\/)/;

/** Whether a browser navigating to sign in reached `issuer`, already landed at `doneAt`, or is still in transit. */
export function issuerLanding(rawUrl: string, o: { origin: string; issuer: string; doneAt?: string }): "issuer" | "done" | null {
  try {
    const u = new URL(rawUrl);
    if (u.origin == o.issuer) return "issuer";
    if (
      o.doneAt &&
      u.origin == o.origin &&
      !AUTH_TRANSIT.test(u.pathname) &&
      (u.pathname.startsWith(o.doneAt) || u.pathname == "/auth/username")
    )
      return "done";
  } catch {}
  return null;
}

/** Masks sensitive OAuth callback query parameters (`code`, `state`) before printing a URL in diagnostics. */
export function maskCallbackUrl(raw: string): string {
  try {
    const u = new URL(raw);
    for (const k of ["code", "state"]) if (u.searchParams.has(k)) u.searchParams.set(k, "<masked>");
    return u.toString();
  } catch {
    return raw;
  }
}

/** Pure decision for the frame stylesheet check: every browser must load style.css with parent-fetch. */
export function frameCssResult(o: { h1Color: string }): { ok: true; note: string } | { ok: false; error: string } {
  if (o.h1Color != "rgb(0, 128, 128)")
    return { ok: false, error: `style.css did not apply in frame (h1 color: ${o.h1Color || "missing"})` };
  return { ok: true, note: "CSS ok" };
}

/** Removes `id` from `tokens` by value (safe under concurrent checks pushing/revoking tokens). */
export function removeToken(tokens: string[], id: string): void {
  const idx = tokens.indexOf(id);
  if (idx >= 0) tokens.splice(idx, 1);
}

/** Runs async tasks with at most `concurrency` active at once, draining in order. */
export async function runPool(tasks: (() => Promise<void>)[], concurrency: number): Promise<void> {
  const queue = [...tasks];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await next();
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), queue.length) }, worker));
}

/** Per-host concurrency budget: Cloudflare scales horizontally; single-node AWS EC2 `celld` keeps gentle concurrency. */
export function liveConcurrency(isAwsHost: boolean): {
  browserParallel: boolean;
  overlapOnceWithBrowsers: boolean;
  phase1Concurrency: number;
  cleanupConcurrency: number;
} {
  return isAwsHost
    ? { browserParallel: true, overlapOnceWithBrowsers: true, phase1Concurrency: 3, cleanupConcurrency: 4 }
    : { browserParallel: true, overlapOnceWithBrowsers: true, phase1Concurrency: 3, cleanupConcurrency: 6 };
}
