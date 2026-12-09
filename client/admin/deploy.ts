// The Deploy page's script (server/admin/deploy.ts). It draws the page's live part again (GET /admin/deploy/view) while the page
// is open and shown: each second while a job runs or an ask waits, else each 10 seconds (the server says which), and
// only when it changed. So a deploy that the deployer runs shows as it goes. A job's log that was scrolled to its end
// stays at its end, and an open question stays open. The deployer's status and the token section's words come with
// the same answer, and are drawn again too: the token's form stays as it is.
//
// The words of the Auto-deploy row and of the token's section come from one place (shared/deployer.ts), here and on
// the server: a click on a mode shows both at once, as the server draws them after the save.
//
// Deploy on a commit's row and Roll back on the live row ask a question first; then they are the operation deploy
// (POST /api/tools/deploy), as the Auto-deploy switch is. The deployer in the cloud starts an ask at its next look.
//
// A commit with no release says where its release is at GitHub (shared/release-run.ts): the script asks GitHub for
// the commit's jobs, from the browser, and draws the row's cell with the answer after each draw of the server's.

import type { DeployViewResponse } from "../../contracts/http/server";
import { ms } from "../../shared/browser/timescale";
import { type AutoMode, autoText, type DeployerAt, tokenText } from "../../shared/deployer";
import { ASKED, askAgain, checksApi, type CommitRun, releaseCell, runOf, runSays } from "../../shared/release-run";
import { runTool, say } from "../common/admin-post";
import { saveMark } from "../common/admin-save";
import { asUser } from "../common/tools";

export default function adminDeploy(): void {
  const live = document.getElementById("deploy-live")!;
  /** The token section's words, where the server has a deployer to give a token. */
  const tokenLive = document.getElementById("token-live");
  /** The deployer's status, where the server has a deployer in the cloud. */
  const statusLive = document.getElementById("deployer-live");
  const view = window.ergaView;
  const mark = saveMark();
  /** The live part's HTML and the token section's words, as the server last gave them. */
  let last: string | null = null;
  let asked = 0;
  let sending = false;

  /** The question for a button (its data: host, sha, ask, note). The view has one. */
  function question(d: DOMStringMap, err = "") {
    const ask = live.querySelector<HTMLElement>(".confirm");
    if (!ask) return;
    // A Roll back has no commit: the question's last commit goes.
    delete ask.dataset.sha;
    Object.assign(ask.dataset, d);
    ask.querySelector('[data-s="ask"]')!.textContent = d.ask ?? "";
    ask.querySelector('[data-s="note"]')!.textContent = d.note ?? "";
    const go = ask.querySelector<HTMLButtonElement>("[data-go]")!;
    go.textContent = d.sha ? `Deploy to ${d.host}` : `Roll back ${d.host}`;
    go.disabled = sending;
    ask.querySelector(".err")!.textContent = err;
    ask.showPopover();
  }

  /** GitHub's last answer about a commit with no release, and when the page asks again (Infinity: it asks now). */
  const runs = new Map<string, { run: CommitRun | null; again: number }>();
  /** Each of the newest rows with no release says GitHub's answer, and asks GitHub where one is due. */
  function releases() {
    const now = Date.now();
    for (const cell of [...live.querySelectorAll<HTMLElement>("[data-release]")].slice(0, ASKED)) {
      const ask = { repo: cell.dataset.release!, sha: cell.dataset.sha!, at: Number(cell.dataset.at) };
      const known = runs.get(ask.sha);
      const says = known?.run ? runSays(known.run, now) : null;
      // (Only a cell whose words change is drawn again: a link under the mouse stays as it is.)
      if (says && cell.textContent != says.text) cell.parentElement!.outerHTML = releaseCell(says, ask);
      if (known && known.again > now) continue;
      runs.set(ask.sha, { run: known?.run ?? null, again: Infinity });
      void fetch(checksApi(ask.repo, ask.sha), { headers: { Accept: "application/vnd.github+json" } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body) => {
          // With no answer the row keeps the last one, or the server's words.
          const run = runOf(body);
          runs.set(ask.sha, { run: run ?? known?.run ?? null, again: Date.now() + askAgain(run, Date.now() - ask.at) });
          if (!view.signal.aborted) releases();
        });
    }
  }

  async function draw() {
    const n = ++asked;
    try {
      await drawNow(n);
    } finally {
      releases();
      if (n == asked) next();
    }
  }
  async function drawNow(n: number) {
    const r = await fetch(asUser(`/admin/deploy/view${location.search}`), { headers: { Accept: "application/json" } }).catch(() => null);
    const got = r?.ok ? ((await r.json().catch(() => null)) as Partial<DeployViewResponse> | null) : null;
    const html = got?.html;
    if (html == null || view.signal.aborted || n != asked || html + got!.status + got!.token == last) return;
    last = html + got!.status + got!.token;
    if (statusLive && got!.status) statusLive.innerHTML = got!.status;
    if (tokenLive && got!.token) {
      tokenLive.innerHTML = got!.token;
      tokenLive.nextElementSibling!.querySelector("summary")!.textContent =
        tokenLive.querySelector<HTMLElement>("[data-give]")!.dataset.give!;
    }
    const old = live.querySelector(".log");
    const atEnd = !old || old.scrollTop + old.clientHeight >= old.scrollHeight - 8;
    const job = live.querySelector<HTMLElement>(".logs")?.dataset.job;
    const ask = live.querySelector<HTMLElement>(".confirm");
    const open = ask?.matches(":popover-open") ? { ...ask.dataset } : null;
    const err = ask?.querySelector(".err")?.textContent ?? "";
    const focus = document.activeElement?.closest<HTMLElement>("#auto-deploy [data-auto-mode]")?.dataset.autoMode;
    live.innerHTML = html;
    if (open) question(open, err);
    if (focus) live.querySelector<HTMLElement>(`#auto-deploy [data-auto-mode="${focus}"]`)?.focus({ preventScroll: true });
    const log = live.querySelector(".log");
    if (log) log.scrollTop = atEnd || live.querySelector<HTMLElement>(".logs")?.dataset.job != job ? log.scrollHeight : old!.scrollTop;
  }

  live.addEventListener("click", (e) => {
    const at = e.target as Element;
    const autoBtn = at.closest<HTMLButtonElement>("#auto-deploy [data-auto-mode]");
    if (autoBtn) {
      const mode = autoBtn.dataset.autoMode as AutoMode;
      if (autoBtn.getAttribute("aria-checked") == "true") return;
      const row = autoBtn.closest("li")!;
      const at = row.dataset.deployer as DeployerAt;
      const buttons = [...row.querySelectorAll<HTMLButtonElement>("[data-auto-mode]")];
      const prev = (buttons.find((b) => b.getAttribute("aria-checked") == "true")?.dataset.autoMode ?? "off") as AutoMode;
      const desc = row.querySelector<HTMLElement>("[data-auto-desc]")!;
      const branch = desc.dataset.branch ?? "the branch";
      const show = (m: AutoMode) => {
        for (const b of buttons) b.setAttribute("aria-checked", String(b.dataset.autoMode == m));
        desc.textContent = autoText(at, m, branch);
        const does = tokenLive?.querySelector("[data-token-does]");
        if (does) does.textContent = tokenText(at, m, branch);
      };
      show(mode);
      const save = () => {
        mark.set("auto-deploy", "saving");
        runTool("deploy", { action: "auto", mode }).then(
          () => {
            mark.set("auto-deploy", "saved");
            say(row.querySelector(".hint")!, "");
            void draw();
          },
          (err: Error) => {
            show(prev);
            say(row.querySelector(".hint")!, err.message, true);
            mark.set("auto-deploy", "error", { title: "Auto-deploy not saved", detail: err.message }, save);
          }
        );
      };
      save();
      return;
    }
    const button = at.closest<HTMLElement>("[data-deploy], [data-rollback]");
    if (button) {
      const { host, sha, ask, note } = button.dataset;
      return question({ host, ask, note, ...(sha ? { sha } : {}) });
    }
    const go = at.closest<HTMLButtonElement>("[data-go]");
    if (!go || sending) return;
    const ask = go.closest<HTMLElement>(".confirm")!;
    ask.querySelector(".err")!.textContent = "";
    sending = true;
    go.disabled = true;
    runTool("deploy", ask.dataset.sha ? { action: "deploy", commit: ask.dataset.sha } : { action: "rollback" })
      .then(
        () => {
          const cur = live.querySelector<HTMLElement>(".confirm");
          if (cur?.matches(":popover-open")) cur.hidePopover();
          return draw();
        },
        (e: Error) => {
          const err = live.querySelector<HTMLElement>(".confirm .err");
          if (err) err.textContent = e.message;
        }
      )
      .finally(() => {
        sending = false;
        const cur = live.querySelector<HTMLButtonElement>(".confirm [data-go]");
        if (cur) cur.disabled = false;
      });
  });

  // Draws again, at the pace that the server gave with the live part (each draw sets the next one's time: an ask
  // makes the pace fast at once); a hidden page waits until it shows.
  let timer = 0;
  function next() {
    clearTimeout(timer);
    if (view.signal.aborted) return;
    const wait = Number(live.querySelector<HTMLElement>("#ops")?.dataset.wait) || 10_000;
    timer = window.setTimeout(() => void (document.hidden ? next() : draw()), ms(wait));
  }
  releases();
  next();
  view.onLeave(() => clearTimeout(timer));
  document.addEventListener("visibilitychange", () => void (document.hidden || draw()), { signal: view.signal });
}
