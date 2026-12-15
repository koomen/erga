// Presence: the avatars of who's here, and your own avatar's account menu. (The page's editor draws everyone's carets.)

import type { ShellPresence } from "./shell-room";
import { $, type Shell } from "./shell";
import { safeAvatar } from "../../shared/avatars";
import { quickLink } from "../common/quick-search";

export function mountPeople(shell: Shell) {
  // The avatars at the top say who's here and what each agent is doing. A person with several
  // tabs open is shown by the one they used last, and your own other tabs
  // not at all (ShellRoom.shown).
  // The others' stack (client/styles/editor.css, .people): its faces' size and overlap, and how many show at rest.
  // (On a phone, two: the breadcrumbs need the room.)
  const FACE = 26,
    OVERLAP = 9,
    phone = matchMedia("(max-width: 759.98px)");
  const shown = () => (phone.matches ? 2 : 4);
  phone.addEventListener("change", () => renderPeople());
  const people = $("people"),
    meSlot = $("me");
  let lastRender = "";
  function renderPeople() {
    const SHOWN = shown();
    // One avatar per person: everyone else in a stack left of the buttons' bar, you
    // at its far right. A person's agent, once it has done
    // something, is a small badge on their avatar that spins while it works.
    const persons = new Map<string, ShellPresence>(),
      agents = new Map<string, ShellPresence>();
    for (const p of shell.socket.shown(shell.me.user)) {
      if (p.user.kind == "agent") {
        if (!p.busy && !p.cursorPath) continue;
        const prev = agents.get(p.user.user);
        if (!prev || (p.busy && !prev.busy)) agents.set(p.user.user, p);
      } else if (p.user.kind == "person") persons.set(p.user.user, p);
    }
    const all: { p: ShellPresence; here: boolean }[] = [
      { p: { client: -1, user: shell.me }, here: true },
      ...[...persons.values()].map((p) => ({ p, here: true })),
    ];
    // An agent keeps working with its person's tabs closed: show them, faded, to carry it.
    for (const [user, a] of agents) {
      if (user != shell.me.user && !persons.has(user))
        all.push({
          p: { client: -2, user: { user, name: a.user.name.replace(/[’']s agent$/, ""), color: a.user.color, kind: "person" } },
          here: false,
        });
    }
    const key =
      `${SHOWN}|${shell.pagePath}|` +
      all
        .map(({ p, here }) => {
          const a = agents.get(p.user.user);
          return `${p.client}:${p.user.user}:${p.user.name}:${p.user.color}:${p.user.avatar ?? ""}:${here}:${p.cursorPath ?? ""}:${a ? `${a.user.name}:${a.user.color}:${!!a.busy}:${a.activity ?? ""}:${a.cursorPath ?? ""}` : ""}`;
        })
        .join(";");
    if (key == lastRender) return;
    lastRender = key;
    people.textContent = meSlot.textContent = "";
    for (const { p, here } of all) {
      const wrap = document.createElement("span");
      wrap.className = "person";
      const b = document.createElement("button");
      b.type = "button";
      b.className = "avatar" + (p.client == -1 ? " me" : "") + (here ? "" : " away");
      b.style.setProperty("--c", p.user.color);
      b.textContent = (p.user.name.trim()[0] ?? "?").toUpperCase();
      // Only GitHub's and Google's pictures (shared/avatars.ts): anyone in the room can put anything in their presence.
      const picture = safeAvatar(p.user.avatar);
      if (picture) {
        const img = document.createElement("img");
        img.src = picture;
        img.alt = "";
        img.draggable = false; // a click, not the browser's drag of the picture
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => img.remove()); // the initial shows through
        b.append(img);
      }
      b.dataset.name = p.user.name;
      b.dataset.tip = p.client == -1 ? `You (${shell.me.name})` : here ? p.user.name : `${p.user.name} (not here)`;
      if (p.client == -1) accountButton(b);
      else if (here) sayNoCaret(b, p, " (not in the text yet)");
      else b.setAttribute("aria-disabled", "true");
      b.setAttribute("aria-label", b.dataset.tip);
      wrap.append(b);
      const a = agents.get(p.user.user);
      if (a) {
        const badge = document.createElement("button");
        badge.type = "button";
        badge.className = "agent-badge" + (a.busy ? " busy" : "");
        badge.style.setProperty("--c", a.user.color);
        badge.innerHTML = `<span aria-hidden="true">✦</span>`;
        badge.dataset.tip = `${a.user.name}: ${a.busy ? (a.activity ?? "working") : "idle"}`;
        sayNoCaret(badge, a, " (hasn't edited yet)");
        badge.setAttribute("aria-label", badge.dataset.tip);
        wrap.append(badge);
      }
      if (p.client != -1 && people.childElementCount >= SHOWN) wrap.classList.add("extra");
      (p.client == -1 ? meSlot : people).append(wrap);
    }
    // Past SHOWN faces, the stack ends in "+N"; the spread shows them all, and takes the "+N" away.
    const others = people.childElementCount,
      extra = others - SHOWN;
    if (extra > 0) {
      const more = document.createElement("span");
      more.className = "more";
      more.textContent = `+${extra}`;
      more.setAttribute("aria-hidden", "true");
      people.append(more);
    }
    // The stack's width at rest, for the breadcrumbs' room (client/common/quick.ts, barEdge).
    const faces = Math.min(others, SHOWN) + (extra > 0 ? 1 : 0);
    people.dataset.w = String(faces ? FACE + (faces - 1) * (FACE - OVERLAP) : 0);
  }
  // A finger has no hover: a tap on the stack spreads it first, and the next tap on a face is that face's click.
  // A tap anywhere else stacks them again.
  let spreadByTap = false;
  people.addEventListener("pointerdown", (e) => {
    spreadByTap = e.pointerType != "mouse" && !people.classList.contains("spread");
  });
  function tapSpreads(e: MouseEvent) {
    if (!spreadByTap) return;
    spreadByTap = false;
    e.stopPropagation();
    people.classList.add("spread");
  }
  people.addEventListener("click", tapSpreads, true);
  // (A press on the page, in its frame, is main.ts's onPress.)
  const stackPeople = () => people.classList.remove("spread");
  document.addEventListener("pointerdown", (e) => {
    if (!e.composedPath().includes(people)) stackPeople();
  });
  // Your avatar opens a small menu: who you are, Go to… (the quick search), Documents, Settings, Connected agents,
  // Admin settings if you're an admin, Send feedback, Sign out (the same as every other page's upper
  // right, server/pages/account-menu.ts). The app says which links (meta erga-account).
  const account = $("account");
  const accountLinks = (() => {
    try {
      return JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="erga-account"]')?.content ?? "") as {
        docs?: string;
        settings?: string;
        agents?: string;
        admin?: string;
        feedback?: string;
        signOut?: string;
      };
    } catch {
      return null;
    }
  })();
  quickLink($("account-go"), () => toggleAccount(false));
  // A link that opens a dialog on this page (Connected agents, Send feedback) leaves the menu closed behind it.
  account.addEventListener("click", (e) => {
    if ((e.target as Element).closest('a[href^="#"]')) toggleAccount(false);
  });
  let accountBtn: HTMLElement | null = null;
  function accountButton(b: HTMLElement) {
    accountBtn = b;
    if (!accountLinks) {
      b.setAttribute("aria-disabled", "true");
      return;
    }
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-controls", "account");
    b.setAttribute("aria-expanded", String(!account.hidden));
    b.addEventListener("click", () => toggleAccount());
  }
  function toggleAccount(force?: boolean) {
    const open = typeof force == "boolean" ? force : account.hidden;
    if (open && !accountLinks) return;
    account.hidden = !open;
    accountBtn?.setAttribute("aria-expanded", String(open));
    if (!open) return;
    shell.chrome.cardOpened("account");
    $("account-name").textContent = shell.me.name;
    $("account-login").textContent = shell.me.name.toLowerCase() == shell.me.user ? "" : shell.me.user;
    const set = (id: string, href: string | undefined) => {
      const a = $(id) as HTMLAnchorElement;
      a.hidden = !href;
      if (href) a.href = href;
    };
    set("account-documents", accountLinks!.docs);
    set("account-settings", accountLinks!.settings);
    set("account-agents", accountLinks!.agents);
    set("account-admin", accountLinks!.admin);
    set("account-feedback", accountLinks!.feedback);
    set("account-out", accountLinks!.signOut);
  }
  /**
   * A participant with no caret in this page's text says so (the page's editor shows the others' where they are).
   * One whose caret is in a text file that a page draws itself (a paper's source: file-handle.ts) says nothing.
   */
  function sayNoCaret(b: HTMLElement, p: ShellPresence, none: string) {
    if (shell.socket.hasCaret(p, shell.pagePath)) return;
    b.setAttribute("aria-disabled", "true");
    if (/\.html?$/i.test(p.cursorPath ?? ".html")) b.dataset.tip += none;
  }
  return {
    accountLinks,
    presenceChanged: renderPeople,
    stackPeople,
    toggleAccount,
    get accountBtn() {
      return accountBtn;
    },
  };
}

export type People = ReturnType<typeof mountPeople>;
