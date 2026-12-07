// Erga-only bootstrap page on a pages origin (/erga-boot, server/documents/pages-origin.ts): when a browser drops
// third-party Partitioned cookies (Safari < 26.2, ITP, WebKit), this page registers /erga-sw.js?pass=1 and hands it
// the 1-hour pass token in private worker memory before navigating cleanly to the document's public URL (or notifying
// the viewer on a silent background refresh). Zero document HTML or scripts run here.

import { PASS_WORKER_PATH } from "../../shared/offline";

export interface BootConfig {
  prefix: string;
  token: string;
  shell: string;
  to: string | null;
  silent: boolean;
  /** False on cookie-only silent refresh in CHIPS browsers: Set-Cookie on this response already renewed the cookie. */
  sw: boolean;
}

export default function pagesBoot(c: BootConfig): void {
  const tell = (type: string) => {
    try {
      parent.postMessage({ type }, c.shell);
    } catch {}
  };
  if (c.silent && !c.sw) {
    tell("erga-boot-ready");
    return;
  }
  const showBlocked = () => {
    tell("erga-boot-failed");
    if (c.silent || document.getElementById("erga-cookie-blocked")) return;
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const card = document.createElement("div");
    card.id = "erga-cookie-blocked";
    card.setAttribute("role", "alert");
    card.style.cssText = `position:fixed;inset:0;display:grid;place-items:center;padding:24px;background:${dark ? "#111113" : "#fff"};color:${dark ? "#f4f4f5" : "#1c1c1f"};font:15px/1.5 system-ui,sans-serif`;
    const box = document.createElement("div");
    box.style.cssText = "max-width:440px";
    const h = Object.assign(document.createElement("h1"), { textContent: "Can't load this document's files" });
    h.style.cssText = "margin:0 0 8px;font-size:18px;font-weight:600";
    const p = Object.assign(document.createElement("p"), {
      textContent:
        "Your browser blocked the cookie and service worker this frame needs to load its styles, scripts, and images. Allow cookies for this site and reload.",
    });
    p.style.cssText = `margin:0 0 16px;color:${dark ? "#a1a1aa" : "#52525b"}`;
    const btn = Object.assign(document.createElement("button"), { type: "button", textContent: "Reload" });
    btn.style.cssText = `font:500 14px system-ui,sans-serif;padding:8px 14px;border-radius:8px;border:1px solid ${dark ? "#3f3f46" : "#d4d4d8"};background:${dark ? "#27272a" : "#f4f4f5"};color:inherit;cursor:pointer`;
    btn.addEventListener("click", () => location.reload());
    box.append(h, p, btn);
    card.append(box);
    (document.body || document.documentElement).append(card);
  };

  const hasPassWorker = (w: ServiceWorker | null | undefined) => {
    if (!w) return false;
    try {
      return new URL(w.scriptURL).searchParams.has("pass");
    } catch {
      return false;
    }
  };

  void (async () => {
    const sw = navigator.serviceWorker;
    if (!sw) return showBlocked();
    try {
      const reg = await sw.register(PASS_WORKER_PATH, { scope: "/" });
      await sw.ready;
      if (!hasPassWorker(sw.controller)) {
        await new Promise<void>((resolve) => {
          const onCtrl = () => {
            if (!hasPassWorker(sw.controller)) return;
            sw.removeEventListener("controllerchange", onCtrl);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            sw.removeEventListener("controllerchange", onCtrl);
            resolve();
          }, 2500);
          sw.addEventListener("controllerchange", onCtrl);
          if (hasPassWorker(sw.controller)) onCtrl();
        });
      }
      const target = hasPassWorker(sw.controller) ? sw.controller! : hasPassWorker(reg.active) ? reg.active! : null;
      if (!target) return showBlocked();
      const ack = await new Promise<boolean>((resolve) => {
        const mc = new MessageChannel();
        const timer = setTimeout(() => resolve(false), 2000);
        mc.port1.onmessage = (e) => {
          clearTimeout(timer);
          resolve(e.data?.ok === true);
        };
        target.postMessage({ type: "erga-pass", prefix: c.prefix, token: c.token }, [mc.port2]);
      });
      if (!ack) return showBlocked();
      if (c.silent) {
        tell("erga-boot-ready");
      } else if (c.to) {
        location.replace(c.to + location.hash);
      }
    } catch {
      showBlocked();
    }
  })();
}
