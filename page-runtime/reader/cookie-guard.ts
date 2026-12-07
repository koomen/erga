// Cookie-presence probe and pass-relay bridge for a document frame (page-runtime/reader/reader.ts).
// If the browser blocked the third-party partitioned cookie (Safari < 26.2, ITP, WebKit), an early same-origin probe
// (/erga-cookie-check) catches it immediately — even on canvas documents with no per-document subresources — and asks
// the viewer to arm the partitioned /erga-sw.js?pass=1 fallback via /erga-boot. Also relays `erga-need-pass` from the
// service worker back to the viewer so SW restarts and >1 h sessions renew transparently.

import { COOKIE_CHECK_PATH } from "../../shared/offline";

/** Strips ?erga-pass= (and ?erga-offline) synchronously before <body> or page scripts parse; returns true when this load bootstrapped online. */
export function stripBootstrapPass(): boolean {
  if (!/[?&]erga-(?:pass|offline)(=|&|$)/.test(location.search)) return false;
  let boot = false;
  try {
    const clean = new URL(location.href);
    boot = clean.searchParams.has("erga-pass") && !clean.searchParams.has("erga-offline");
    clean.searchParams.delete("erga-pass");
    clean.searchParams.delete("erga-offline");
    History.prototype.replaceState.call(history, history.state, "", clean.pathname + clean.search + clean.hash);
  } catch {}
  return boot;
}

export function watchCookieBlocked(prefix: () => string, shell: string, bootstrapped: boolean): void {
  const tell = (m: unknown) => {
    try {
      parent.postMessage(m, shell);
    } catch {}
  };
  let notified = false;
  const notifyNoCookie = () => {
    if (notified) return;
    notified = true;
    try {
      sessionStorage.removeItem("erga:cookie");
    } catch {}
    tell({ type: "erga-no-cookie" });
  };
  // Relay pass-refresh requests from /erga-sw.js?pass=1 (when Safari kills an idle SW or a 1-hour pass expires).
  navigator.serviceWorker?.addEventListener("message", (e) => {
    if (e.data?.type == "erga-need-pass") tell({ type: "erga-need-pass" });
  });
  addEventListener("message", (e) => {
    if (e.source == parent && e.origin == shell && e.data?.type == "erga-sw-failed") showCard();
  });
  if (!bootstrapped) return;
  let cookieOk = false;
  try {
    cookieOk = sessionStorage.getItem("erga:cookie") == "ok";
  } catch {}
  if (!cookieOk) {
    void fetch(`${COOKIE_CHECK_PATH}?at=${encodeURIComponent(prefix())}`, { credentials: "same-origin", cache: "no-store" })
      .then((r) => {
        if (r.status == 204) {
          try {
            sessionStorage.setItem("erga:cookie", "ok");
          } catch {}
        } else if (r.status == 401) {
          notifyNoCookie();
        }
      })
      .catch(() => {});
  }
  let probed = false;
  const onError = (e: Event) => {
    if (probed || notified) return;
    const el = e.target;
    if (!(el instanceof Element)) return;
    const raw = el.getAttribute("href") || el.getAttribute("src");
    if (!raw) return;
    let target: URL;
    try {
      target = new URL(raw, location.href);
    } catch {
      return;
    }
    if (target.origin != location.origin || !target.pathname.startsWith(prefix())) return;
    probed = true;
    document.removeEventListener("error", onError, true);
    void fetch(target.href, { credentials: "same-origin", cache: "no-store" })
      .then((r) => {
        if (r.status == 403) notifyNoCookie();
      })
      .catch(() => {});
  };
  document.addEventListener("error", onError, true);
}

function showCard(): void {
  if (document.getElementById("erga-cookie-blocked")) return;
  const card = document.createElement("div");
  card.id = "erga-cookie-blocked";
  card.setAttribute("role", "alert");
  card.setAttribute("data-erga", "");
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  card.style.cssText = `position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:${dark ? "#111113" : "#fff"};color:${dark ? "#f4f4f5" : "#1c1c1f"};font:15px/1.5 system-ui,sans-serif`;
  const box = document.createElement("div");
  box.style.cssText = "max-width:440px";
  const h = Object.assign(document.createElement("h1"), { textContent: "Can't load this document's files" });
  h.style.cssText = "margin:0 0 8px;font-size:18px;font-weight:600";
  const p = Object.assign(document.createElement("p"), {
    textContent:
      "Your browser blocked the cookie this frame needs to load its styles, scripts, and images. Allow cookies for this site and reload.",
  });
  p.style.cssText = `margin:0 0 16px;color:${dark ? "#a1a1aa" : "#52525b"}`;
  const btn = Object.assign(document.createElement("button"), { type: "button", textContent: "Reload" });
  btn.style.cssText = `font:500 14px system-ui,sans-serif;padding:8px 14px;border-radius:8px;border:1px solid ${dark ? "#3f3f46" : "#d4d4d8"};background:${dark ? "#27272a" : "#f4f4f5"};color:inherit;cursor:pointer`;
  btn.addEventListener("click", () => location.reload());
  box.append(h, p, btn);
  card.append(box);
  (document.body || document.documentElement).append(card);
}
