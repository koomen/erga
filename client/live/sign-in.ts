/** A cancelled sign-in or a clock change must not stop background work indefinitely. */
const SIGN_IN_MS = 60_000;
export const signInPending = (until: number, now: number) => now < until && until <= now + SIGN_IN_MS;

// A background GET can start another sign-in and replace the cookie the first one needs.
// Share only a deadline across tabs, never a destination or a sign-in response.
const KEY = "erga:sign-in-until";
declare global {
  interface Window {
    ergaSignInUntil?: number;
  }
}

export function signingIn(): boolean {
  let until = window.ergaSignInUntil ?? 0;
  try {
    until ||= Number(window.localStorage.getItem(KEY));
  } catch {
    // Storage is disabled.
  }
  return signInPending(until, Date.now());
}

export function pauseRefreshes(until: number) {
  try {
    if (until) window.localStorage.setItem(KEY, String(until));
    else window.localStorage.removeItem(KEY);
    delete window.ergaSignInUntil;
  } catch {
    // With storage disabled we can still pause this tab.
    window.ergaSignInUntil = until;
  }
  navigator.serviceWorker?.controller?.postMessage({ type: "erga-sign-in", until });
}

/** Leave unsent work in this tab and keep its document address out of the sign-in tab. */
export function signInLink(keepOpen: boolean) {
  const link = document.createElement("a");
  link.textContent = "Sign in";
  link.addEventListener("click", () => pauseRefreshes(Date.now() + SIGN_IN_MS));
  if (keepOpen) {
    link.href = "/documents";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  } else {
    link.href = "/auth/sign-in";
    link.addEventListener("click", () => {
      link.href = `/auth/sign-in?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    });
  }
  return link;
}
