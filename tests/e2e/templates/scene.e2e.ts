// The 3D Scene template: a list of objects that the page draws with three.js. A new scene opens on its first view,
// with its block and base drawn. An agent's edit (the page's own: add) shows at once, with the object where the edit put
// it. A drag on the scene looks around, and the address then holds the view; a view's id in the address brings the
// camera back to it.
//
// T11, budget 4 s (tests/e2e/budget.ts; new with the template, 2026-12-15: the suite's whole budget grew by
// its 4 s). The risk it covers: a new 3D scene draws nothing (three.js does not load, or the browser gives it no
// WebGL), or does not open on its first view; Erga's text editor is in the page beside the scene's own; an agent's
// edit does not show until a reload, a scene's setting does not show, or ergaScene.info() tells an agent another place than the edit's; a drag moves no
// camera, or the address does not hold the view after it; a view's id in the address moves no camera.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, frameAt, inPage, newDoc, openTab } from "./templates";

const s = await servers.main();

journey("the 3D Scene template: a list of objects, drawn, to look around", () => {
  let page: Page;
  type Told = {
    objects: { id: string; kind: string; at: number[]; size?: number[] }[];
    camera: { at: number[]; look: number[] };
    error?: string;
  };
  const told = () => inPage<Told | null>(page, "window.ergaScene?.info() ?? null");
  const FRONT = { at: [3, 2, 4], look: [0, 0.8, 0] };

  test("/new?template=scene draws a block on a base from its first view; an agent's add and a scene's setting show; a drag looks around and the address holds the view; #v1 goes back", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "scene");
    expect(made.status).toBe(302);
    const id = await idOf(made.address);
    await openTab(tab, `${made.address}?edit`, { width: 1200, height: 800 });
    await editorReady(page);
    // The scene has an editor of its own, and says so (ergaEditor.register): Erga loads room sync, never its text editor.
    expect(await ergaScripts(page)).toEqual({ room: true, text: false, inline: 1 });
    await expect
      .poll(async () => (await told())?.objects.map((o) => `${o.id} ${o.kind}`))
      .toEqual(["base cylinder", "piece box", "sun sun"]);
    expect((await told())?.error).toBeUndefined();
    expect(await inPage<boolean>(page, `!!document.querySelector(".scene-view canvas")`)).toBe(true);
    expect((await told())?.camera).toEqual(FRONT);

    // An agent's edit: a cone on the block. The page draws it where the edit put it, with no reload.
    const add = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "add",
      input: { objects: [{ kind: "cone", on: "piece", size: [0.6, 0.8, 0.6], color: "teal" }] },
    });
    expect(add.ok, add.error).toBe(true);
    await expect
      .poll(async () => (await told())?.objects.find((o) => o.id == "o1"))
      .toMatchObject({ kind: "cone", at: [0, 1.6, 0], size: [0.6, 0.8, 0.6] });

    // The scene's own settings show too: a dark background, as the page's own.
    const dark = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_scene",
      input: { background: "#15171c" },
    });
    expect(dark.ok, dark.error).toBe(true);
    await expect.poll(() => inPage<string>(page, "document.documentElement.style.background")).toBe("rgb(21, 23, 28)");

    // A drag looks around: the camera moves about the point it looks at, and the address holds the view.
    const f = await frameAt(page);
    await pointerOnPage(page, f.x + 600, f.y + 400);
    await page.mouse.down();
    await page.mouse.move(f.x + 760, f.y + 360, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => inPage<string>(page, "location.hash")).toMatch(/^#@(-?[\d.]+,){5}-?[\d.]+$/);
    const turned = (await told())!.camera;
    expect(turned.look).toEqual(FRONT.look);
    expect(turned.at[0]).toBeLessThan(FRONT.at[0] - 0.5);

    // A view's id in the address: the camera goes back to it.
    await inPage(page, `(location.hash = "#v1")`);
    await expect.poll(async () => (await told())?.camera).toEqual(FRONT);
  });
});
