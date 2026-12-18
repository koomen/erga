// The Canvas Slides template on a plain server, with no viewer: the same files are a talk there. The bar shows the
// stops, a line that says data-step comes at a step of its own, the page's own editor (?edit) moves an image and shows a
// stop that the source skips pale, and a pill brings the stop back after a drag on the ground.
// (In Erga's viewer and editor: talk.e2e.ts.)
//
// T6, budget 1.5 s (tests/e2e/budget.ts). The risk it covers: with no viewer the talk does not step, the ground's
// dots leave the canvas, a move has no arrowhead, or a zoom-in shows the words of the stop around it; a build shows
// before its step, the bar counts it as a stop, the address does not name it, or the editor hides one; the path that
// the talk has gone stays dotted, a line draws itself on the way back, or the words do not rise; a drag on an
// image moves nothing in the page's own editor, or a shape takes an image from its layout's place; a skipped stop
// is a step of a reader's talk, on its path or in sight, or the pill does not bring the stop back; a talk's mark for
// its speaker's window makes one of another talk of the same site.
import { expect, servers, test } from "../helpers/fixtures";
import { dragTo, rawKey, servedAsItIs } from "./templates";

const s = await servers.main();

test("served as it is, with no viewer: the bar shows the stops; → goes to the next one, and the ground's dots keep to the canvas; a build has a step of its own; an arrowed line joins each stop to the next; O shows them all, the bar's overview button leaves that; an address with a stop's id goes to it, and the stop that holds a zoom-in clears its words; in the page's own editor a drag on the canvas's image moves it, a shape leaves an image where its layout puts it, a skipped stop is no step", async ({
  tab,
}) => {
  const page = tab.page,
    SITE = "https://site.example/";
  // (The talk as an agent could write it: with an image on its canvas, over a corner of the first stop.)
  const image = `<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" alt="" style="position: absolute; left: 20px; top: 20px; width: 96px; height: auto">`;
  // (And stop 3 has the layout Split, with an image where the layout puts it: with no place of its own. The last
  // lines of stops 1 and 5 are builds.)
  await servedAsItIs(page, s, SITE, (html) =>
    html
      .replace("</head>", "<style>html[data-theme=light] { background: color(srgb 1 1 1); }</style></head>")
      .replace(/<p>(?=What one|It adds)/g, "<p data-step>")
      .replace("  </div>\n</main>", `    ${image}\n  </div>\n</main>`)
      .replace('<section class="stop" id="s3"', '<section class="stop split" id="s3"')
      .replace(
        '    </section>\n    <section class="stop" id="s4"',
        `      ${image.replace(/ style="[^"]*"/, "")}\n    </section>\n    <section class="stop" id="s4"`
      )
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${SITE}canvas-slides/index.html`);
  // The step bar follows a change of system theme, then the page overriding it.
  const bar = page.locator("erga-steps .bar");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(228, 228, 233)");
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(63, 63, 70)");
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const talk = () =>
    page.evaluate(() => ({
      at: document.querySelector("erga-steps")?.shadowRoot?.querySelector(".at")?.textContent ?? "",
      current: [...document.querySelectorAll(".stop")].findIndex((f) => f.classList.contains("current")),
      over: !!document.querySelector(".stage")?.classList.contains("overview"),
      hash: location.hash,
    }));
  /** Whether the build of stop 1, and that of stop 5, shows (v or h), and its class. */
  const built = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("[data-step]")].map((b) => getComputedStyle(b).visibility[0] + (b.getAttribute("class") ?? "-")).join()
    );
  const step = async (key: string, at: string, hash: string, shows: string) => {
    await (key == "ArrowRight" ? rawKey(page, key) : page.keyboard.press(key));
    await expect.poll(async () => [await talk(), await built()]).toEqual([{ at, current: 0, over: false, hash }, shows]);
  };
  // A build is a step: the bar counts 1.1 and 1.2 of the 5 stops, and the address names it. Space shows the build,
  // Page Up hides it and leaves no class, and the bar's → shows it again.
  await step("Home", "1.1 / 5", "#s1", "h-,h-");
  await step(" ", "1.2 / 5", "#s1.2", "vbuilt,h-");
  await step("PageUp", "1.1 / 5", "#s1", "h-,h-");
  await step("ArrowRight", "1.2 / 5", "#s1.2", "vbuilt,h-");
  // (The list's picture of step 1.1 has no build in it: step 1.2's is another.)
  const drawn = (i: number): Promise<string> => page.evaluate(`ergaSteps.image(${i}, { width: 320, height: 180 }).toDataURL()`);
  const whole = await drawn(1);
  expect(await drawn(0)).not.toBe(whole);
  // (An agent's question, which stops hold too much text, has its answer with no editor on the page: none here.)
  expect(await page.evaluate(() => (window as unknown as { talkOverflow(): Promise<unknown[]> }).talkOverflow())).toEqual([]);
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: false, hash: "#s2" });
  /** How far apart the ground's dots are on the canvas, and how far stop 1's corner (the canvas's 0, 0) is from one, in px of the canvas. */
  const ground = () =>
    page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".stage")!,
        g = (n: string) => Number.parseFloat(getComputedStyle(stage).getPropertyValue(`--ground-${n}`)),
        r = document.querySelector("#s1")!.getBoundingClientRect(),
        zoom = r.width / 960,
        off = (at: number, start: number) => Math.round(((((at - start) % g("step")) + g("step")) % g("step")) / zoom) % 40;
      return [Math.round(g("step") / zoom), off(r.left, g("x") - stage.clientWidth / 2), off(r.top, g("y") - stage.clientHeight / 2)];
    });
  // (The camera is at stop 2 first: at stop 1 the dots are right wherever they start.)
  await expect.poll(() => page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest(".stop")?.id)).toBe("s2");
  await expect.poll(ground).toEqual([40, 0, 0]);
  // One line for each move, but the move into the zoom-in, which is inside its stop: each ends in the page's arrowhead.
  // The line that the talk has gone is solid, the others dotted. With motion, at the start of a flight (here one of
  // 999 s), the line to the stop draws itself, its arrowhead still to come, and the stop's words are pale: they rise.
  const lines = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<SVGPathElement>(".path > path")].map((p) =>
        ((cs) =>
          [
            cs.markerEnd.replace(/^.*#|["')]+$/g, ""),
            p.getAttribute("class"),
            Number.parseFloat(cs.strokeDasharray) >= p.getTotalLength() ? "solid" : cs.strokeDasharray.includes(",") ? "dots" : "?",
            cs.animationName,
          ].join(" "))(getComputedStyle(p))
      )
    );
  expect(await lines()).toEqual(["path-end walked arriving solid none", "path-end  dots none", "path-end  dots none"]);
  await page.evaluate(() => document.querySelector<HTMLElement>(".stage")!.style.setProperty("--flight", "999s"));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect([
    (await lines())[0],
    await page.evaluate(() =>
      ((cs) => `${cs.animationName} ${cs.opacity}`)(getComputedStyle(document.querySelector(".stop.current > h2")!))
    ),
  ]).toEqual(["none walked arriving solid draw", "rise 0.3"]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("o");
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: true, hash: "#s2@all" });
  // (The overview shows every build.)
  expect(await built()).toBe("vbuilt,v-");
  await expect.poll(ground).toEqual([40, 0, 0]);
  await page.evaluate(() => document.querySelector("erga-steps")!.shadowRoot!.querySelector<HTMLElement>(".over")!.click());
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: false, hash: "#s2" });
  // (Back from the overview the line does not draw itself again.)
  expect((await lines())[0]).toBe("path-end walked solid none");
  // An address that names a stop by its id goes to it. Stop 4 is a zoom-in of stop 3, whose words then give way.
  await page.evaluate(() => void (location.hash = "#s4"));
  await expect.poll(talk).toEqual({ at: "4 / 5", current: 3, over: false, hash: "#s4" });
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll(".stop.host")].map((e) => `${e.id} ${getComputedStyle(e.querySelector("h2")!).opacity}`)
    )
  ).toEqual(["s3 0"]);
  // The page's own editor (?edit), with no Erga: a drag on the canvas's image moves it a tenth of the stop's width to
  // the right, 96 px of the canvas, by the talk's own edit made on the page.
  await page.goto(`${SITE}canvas-slides/index.html?edit#s1`);
  const pic = () =>
    page.evaluate(() => {
      const img = document.querySelector<HTMLElement>(".canvas > img")!,
        r = img.getBoundingClientRect(),
        on = !!document.querySelector("talk-tools")?.shadowRoot?.querySelector(".strip:not([hidden])");
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        left: Number.parseFloat(img.style.left),
        on,
      };
    });
  await expect.poll(async () => (await pic()).on).toBe(true);
  await expect.poll(() => page.evaluate(() => document.querySelector("#s1")!.getBoundingClientRect().width > innerWidth / 2)).toBe(true);
  const from = await pic(),
    wide = await page.evaluate(() => document.querySelector("#s1")!.getBoundingClientRect().width);
  await dragTo(page, from, { x: from.x + wide / 10, y: from.y }, false);
  await expect.poll(async () => Math.abs((await pic()).left - 116) <= 1).toBe(true);
  // The source skips stop 3, as an agent's style_stop writes it (the class skip: no control does): it and its zoom-in
  // are pale, their chips too, and the path goes from stop 2 to stop 5. Without the class, stop 2 is skipped in its place.
  const press = (control: string) =>
    page.evaluate((c) => document.querySelector("talk-tools")!.shadowRoot!.querySelector<HTMLElement>(c)!.click(), control);
  await page.keyboard.press("Escape");
  const out = () =>
    page.evaluate(() => ({
      stops: [...document.querySelectorAll(".stop.out")].map(
        (e) => `${e.id} ${e.className.includes("skip")} ${getComputedStyle(e).opacity}`
      ),
      chips: [...document.querySelector("talk-tools")!.shadowRoot!.querySelectorAll(".chip.out b")].map((b) => b.textContent).join(),
      lines: document.querySelectorAll(".path > path").length,
    }));
  const skip = (id: string) => page.evaluate((to) => void document.querySelector(to)!.classList.toggle("skip"), `#${id}`);
  await skip("s3");
  // (The editor shows every build and marks none; its steps are the stops, and stop 1's picture has its build.)
  expect([await page.evaluate("ergaSteps.count()"), await built(), await drawn(0)]).toEqual([5, "v-,v-", whole]);
  await expect.poll(out).toEqual({ stops: ["s3 true 0.4", "s4 false 0.4"], chips: "3,4", lines: 2 });
  await skip("s3");
  await expect.poll(out).toEqual({ stops: [], chips: "", lines: 3 });
  // Stop 3's image is where its layout puts it, as high as wide. The shape Wide, as an agent's place_item writes it,
  // makes it 16 to 9, and it stays there: the source has the shape, and no place.
  const laid = () =>
    page.evaluate(() => {
      const i = document.querySelector<HTMLElement>("#s3 > img")!,
        r = i.getBoundingClientRect(),
        of = document.querySelector("#s3")!.getBoundingClientRect();
      return `${Math.round(((r.left - of.left) / of.width) * 100)} ${Math.round((r.width / of.width) * 100)} ${Math.round((r.height / r.width) * 100)} ${i.getAttribute("style")}`;
    });
  expect(await laid()).toBe("54 38 100 null");
  await page.evaluate(() => document.querySelector("#s3 > img")!.setAttribute("style", "aspect-ratio: 16 / 9; object-fit: cover"));
  await expect.poll(laid).toBe("54 38 56 aspect-ratio: 16 / 9; object-fit: cover");
  await press('.chip[data-i="1"]');
  await expect.poll(() => page.evaluate(() => document.querySelector(".stop.current")?.id)).toBe("s2");
  await skip("s2");
  await expect.poll(out).toEqual({ stops: ["s2 true 0.4"], chips: "2", lines: 2 });
  // With the editor left, the talk has four steps, and stop 2 does not show: the talk is at the next one (and not at
  // stop 1, where the hand's drag on the image was), Page Up
  // goes back over stop 2, and → twice comes to the third step. A drag on the ground takes the camera away; the pill
  // names the step and brings it back.
  await press('[data-act="done"]');
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 2, over: false, hash: "#s3" });
  expect(
    await page.evaluate(() => [...document.querySelectorAll(".stop")].filter((e) => !e.getClientRects().length).map((e) => e.id))
  ).toEqual(["s2"]);
  // (Back to a stop is to all of it: its last step.)
  await page.keyboard.press("PageUp");
  await expect.poll(talk).toEqual({ at: "1.2 / 4", current: 0, over: false, hash: "#s1.2" });
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 2, over: false, hash: "#s3" });
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "3 / 4", current: 3, over: false, hash: "#s4" });
  const pill = () =>
    page.evaluate(() =>
      ((b) => (b.hidden ? "" : b.shadowRoot!.querySelector("button")!.textContent))(document.querySelector<HTMLElement>("talk-back")!)
    );
  expect(await pill()).toBe("");
  // (A mouse's click at the window's edge is no step: only a finger's tap is.)
  await dragTo(page, { x: 40, y: 300 }, { x: 40, y: 300 }, false);
  expect((await talk()).at).toBe("3 / 4");
  await dragTo(page, { x: 40, y: 300 }, { x: 160, y: 380 }, false);
  await expect.poll(pill).toBe("Back to stop 3");
  await page.evaluate(() => document.querySelector("talk-back")!.shadowRoot!.querySelector("button")!.click());
  await expect.poll(async () => `${await pill()} ${(await talk()).hash}`).toBe(" #s4");
  // An address opens at the step that it names: stop 5 with its build, and then without it. The line to a stop
  // further on is the one that draws itself: none on the way back to stop 3.
  for (const [hash, shows, path] of [
    ["#s5.2", "vbuilt,vbuilt", "walked,walked arriving"],
    ["#s5", "vbuilt,h-", "walked,walked arriving"],
    ["#s3", "vbuilt,h-", "walked,"],
  ]) {
    await page.evaluate((to) => void (location.hash = to), hash);
    await expect
      .poll(async () => `${(await talk()).hash} ${await built()} ${(await lines()).map((l) => l.split(" ").slice(1, -2).join(" "))}`)
      .toBe(`${hash} ${shows} ${path}`);
  }
  // The speaker's window is one talk's: the mark that the press leaves (this server gives the new window no page,
  // so no talk takes it: it is still there) does not make a speaker's window of another talk of the site that loads
  // just after: here, the file at its folder's address.
  const speak = () => document.querySelector("erga-steps")!.shadowRoot!.querySelector<HTMLElement>(".speak")!;
  await page.goto(`${SITE}canvas-slides/index.html`);
  const [speaker] = await Promise.all([page.waitForEvent("popup"), page.evaluate(`(${speak})().click()`)]);
  await speaker.close();
  expect(await page.evaluate(() => Object.keys(localStorage).join())).toContain("ergaSpeaker");
  await page.goto(`${SITE}canvas-slides/`);
  await expect.poll(() => page.evaluate(`document.querySelector("talk-speaker") ? "speaker's" : (${speak})().hidden`)).toBe(false);
});
