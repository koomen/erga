// The 3D Scene template: a list of objects that the page draws with three.js. A new scene opens on its first view,
// with its block and base drawn. An agent's edit (the page's own: add) shows at once, with the object where the edit put
// it. A drag on the scene looks around, and the address then holds the view; a view's id in the address brings the
// camera back to it.
//
// T11, budget 10 s (tests/e2e/budget.ts). The risk it covers: a new 3D scene draws nothing (three.js does not load, or
// the browser gives it no WebGL), or does not open on its first view; Erga's text editor is in the page beside the
// scene's own; an agent's edit does not show until a reload, a scene's setting does not show, or ergaScene.info() tells
// an agent another place than the edit's; a drag moves no camera, or the address does not hold the view after it; a
// view's id in the address moves no camera; a browser with no WebGL (Erga's own, which takes an agent's pictures) shows
// nothing, or tells an agent nothing; the views are no steps (an agent's step looks from no view, or the step it is
// told is not the view it sees); in the editor a click selects nothing, or ⌘D and Delete do not copy and remove the
// selected object, or a drag on it turns the camera and does not slide it, or a name typed on it is not kept; Save this
// view keeps no view of the camera's place; a reader can't hold the motion, or Copy view copies no address of the
// camera's place; the ring's knob does not turn the selected object, or a corner's square does not size it; a .glb file
// dropped on the scene is no model there, or its model stays when its upload is cancelled.
import { writeFileSync } from "node:fs";
import { dragTo as dragFiles, onDisk } from "../helpers/drops";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { hold } from "../helpers/hold";
import { clickInPage, pointerOnPage, pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, frameAt, inPage, newDoc, openTab, sign } from "./templates";

const s = await servers.main();

/** A model's file: one triangle, 1 m wide, 2 m high and 0.5 m deep. (`by` makes its bytes its own: Erga sends no bytes it keeps already.) */
function glb(by: string) {
  const json = JSON.stringify({
    asset: { version: "2.0", generator: by },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0.5] }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  });
  const text = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4)),
    points = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0.5]).buffer);
  const head = (...n: number[]) => Buffer.from(new Uint32Array(n).buffer);
  // (The file's sign "glTF", its version and length; then the text and the points, each after its length and kind.)
  return Buffer.concat([
    head(0x46546c67, 2, 28 + text.length + points.length),
    head(text.length, 0x4e4f534a),
    text,
    head(points.length, 0x004e4942),
    points,
  ]);
}

journey("the 3D Scene template: a list of objects, drawn, to look around", () => {
  let page: Page;
  let address = "";
  type Told = {
    objects: { id: string; kind: string; name: string; at: number[]; size?: number[]; turn?: number[]; triangles?: number }[];
    views: { id: string; name: string; at: number[]; look: number[] }[];
    camera: { at: number[]; look: number[] };
    selected?: string | null;
    error?: string;
  };
  const told = () => inPage<Told | null>(page, "window.ergaScene?.info() ?? null");
  const FRONT = { at: [3, 2, 4], look: [0, 0.8, 0] };

  test("/new?template=scene draws a block on a base from its first view; an agent's add and a scene's setting show; a drag looks around and the address holds the view; #v1 goes back; the views are steps", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "scene");
    expect(made.status).toBe(302);
    const id = await idOf(made.address);
    address = made.address;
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

    // The views are the scene's steps, in Erga's own bar: with a second view, an agent's step 2 looks from it, and
    // the address names it.
    const detail = { at: [1.2, 1.1, 1.4], look: [0, 0.9, 0] };
    const view = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "add",
      input: { objects: [{ kind: "view", name: "Detail", ...detail }] },
    });
    expect(view.ok, view.error).toBe(true);
    await expect.poll(() => inPage(page, `window.ergaStepTo?.("2")`)).toMatchObject({ index: 1, number: "2", count: 2, label: "Detail" });
    await expect.poll(async () => (await told())?.camera).toEqual(detail);
    expect(await inPage<string>(page, "location.hash")).toBe("#o2");

    // Save this view keeps where the camera is, with the name typed: the scene's third step.
    const save = page.frameLocator("#frame").locator(".scene-tools [data-do=save]");
    await clickInPage(page, save);
    await page.keyboard.type("Back");
    await page.keyboard.press("Enter");
    await expect.poll(() => inPage<unknown[]>(page, `[ergaSteps.count(), ergaSteps.label(2)]`)).toEqual([3, "Back"]);
    expect((await told())?.views.find((v) => v.name == "Back")).toMatchObject(detail);
    // (Escape keeps none.)
    await clickInPage(page, save);
    await page.keyboard.type("None");
    await page.keyboard.press("Escape");
    await expect.poll(() => inPage<boolean>(page, `document.querySelector(".scene-tools [data-do=save]").hidden`)).toBe(false);
    expect(await inPage<number>(page, `ergaSteps.count()`)).toBe(3);

    // In the editor a click on the block selects it (the page says which, with its name), and the keys are the
    // scene's: ⌘D makes a copy beside it, which is selected then, and Delete removes that one. A click on the ground lets go.
    await inPage(page, `(location.hash = "#v1")`);
    await expect.poll(async () => (await told())?.camera).toEqual(FRONT);
    await pointerOnPage(page, f.x + 600, f.y + 380);
    await page.mouse.click(f.x + 600, f.y + 380);
    await expect.poll(async () => (await told())?.selected).toBe("piece");
    await expect
      .poll(() => inPage<string | null>(page, `document.querySelector(".scene-hands:not([hidden]) .name")?.value ?? null`))
      .toBe("Piece");
    await page.keyboard.press("ControlOrMeta+d");
    await expect.poll(async () => (await told())?.selected).toBe("o4");
    await page.keyboard.press("Delete");
    await expect.poll(async () => [(await told())?.selected, (await told())?.objects.some((o) => o.id == "o4")]).toEqual([null, false]);
    // A click on the ground lets go of the selection.
    await page.mouse.click(f.x + 600, f.y + 380);
    await expect.poll(async () => (await told())?.selected).toBe("piece");
    // Its name is typed on it. Enter starts, and Escape keeps the old name; a click on the name starts too, and Enter
    // keeps what is typed.
    const name = async () => (await told())?.objects.find((o) => o.id == "piece")?.name;
    const shown = () => inPage<string>(page, `document.querySelector(".scene-hands .name").value`);
    await page.keyboard.press("Enter");
    await page.keyboard.type("x");
    expect(await shown()).toBe("x");
    await page.keyboard.press("Escape");
    await expect.poll(shown).toBe("Piece");
    expect(await name()).toBe("Piece");
    await clickInPage(page, page.frameLocator("#frame").locator(".scene-hands .name"));
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Tower");
    await page.keyboard.press("Enter");
    await expect.poll(name).toBe("Tower");
    // A drag on the knob of its ring turns it, upright: the knob is at its front, and goes round to its left.
    const knob = await page.frameLocator("#frame").locator(".scene-hands .knob").boundingBox();
    await page.mouse.move(knob!.x + 7, knob!.y + 7);
    await page.mouse.down();
    await page.mouse.move(knob!.x - 113, knob!.y - 13, { steps: 4 });
    await page.mouse.up();
    const turn = async () => (await told())?.objects.find((o) => o.id == "piece")?.turn ?? [];
    await expect.poll(async () => (await turn())[1]).toBeLessThan(-25);
    const [x, y, z] = await turn();
    expect([x, y > -45, z]).toEqual([0, true, 0]);
    // A drag on a square at a top corner sizes it: pulled up, the block is taller, and its foot stays where it stands.
    const corner = await page.frameLocator("#frame").locator(".scene-hands .corner").first().boundingBox();
    await page.mouse.move(corner!.x + 5, corner!.y + 5);
    await page.mouse.down();
    await page.mouse.move(corner!.x + 5, corner!.y - 55, { steps: 4 });
    await page.mouse.up();
    const block = async () => (await told())?.objects.find((o) => o.id == "piece");
    await expect.poll(async () => (await block())?.size?.[1]).toBeGreaterThan(1.6);
    expect((await block())?.at).toEqual([0, 0.2, 0]);
    // (Its width and depth go together: 1 to 0.6, as they were.)
    const [wide, , deep] = (await block())!.size!;
    expect(wide / deep).toBeCloseTo(1 / 0.6, 1);
    // A drag on the selected block slides it: a little way, and it rests on its base still; then off the base, and it
    // rests on the ground. The camera stays.
    const piece = async () => (await told())?.objects.find((o) => o.id == "piece")?.at;
    await page.mouse.move(f.x + 600, f.y + 380);
    await page.mouse.down();
    await page.mouse.move(f.x + 720, f.y + 400, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => ((await piece())?.[0] ?? 0) > 0.3).toBe(true);
    expect((await piece())?.[1]).toBe(0.2);
    await page.mouse.down();
    await page.mouse.move(f.x + 1180, f.y + 490, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await piece())?.[1]).toBe(0);
    expect((await piece())?.[0]).toBeGreaterThan(1.3);
    expect((await told())?.camera).toEqual(FRONT);
    await page.mouse.click(f.x + 150, f.y + 300);
    await expect.poll(async () => (await told())?.selected).toBe(null);
    // A .glb file dragged from the computer onto the scene is a model, standing on the ground where it is let go.
    const drop = async (name: string, y: number, bytes: Buffer | string = glb(name)) => {
      const file = onDisk(name);
      writeFileSync(file, bytes);
      const over = await dragFiles(page, { x: 250, y }, [file]);
      expect((await sign(page)).at(-1)?.part).toBe("chip FileA model, standing here");
      await over.drop();
    };
    const model = async (name: string) => (await told())?.objects.find((o) => o.name == name) ?? null;
    await drop("chair.glb", 560);
    await expect.poll(async () => (await model("chair"))?.triangles, { timeout: 10_000 }).toBe(1);
    // (To the left of the base, on the ground: where the pointer was.)
    const stands = (await model("chair"))!.at;
    expect([stands[0] < -0.5, stands[1]]).toEqual([true, 0]);
    // Another, whose upload waits: the model is there at once, from the file's bytes. Its upload cancelled on Erga's
    // card, the model goes. (The first one's file is in the document by then: the card has one upload to cancel.)
    await expect.poll(async () => (await fetch(`${s.root}/d/${id}/doc/files/chair.glb`)).status).toBe(200);
    const late = await hold(page, { url: /\/api\/blobs\//, method: "PUT" });
    await drop("stool.glb", 640);
    await expect.poll(async () => (await model("stool"))?.triangles).toBe(1);
    await pressOn(page, "#alerts .alerts-pill");
    await pressOn(page, '#alerts [data-action="cancel"]');
    await expect.poll(() => model("stool")).toBe(null);
    await late.end();
    // A file that is no model: a pale box stands there, and says why.
    await drop("notes.glb", 640, "some notes");
    await expect
      .poll(() => inPage<string>(page, `document.querySelector(".scene-notes p")?.textContent ?? ""`))
      .toBe("notes.glb is not a .glb file that the page can read.");
  });

  test("a reader pauses the motion, and copies the address of where the camera is", async ({ tab }) => {
    page = tab.page;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: s.root });
    await openTab(tab, address, { width: 1200, height: 800 });
    const tool = (name: string) => page.frameLocator("#frame").locator(`.scene-tools [data-do=${name}]`);
    // (The block turns: two pictures of it, one after the other, differ. After Pause they are the same picture.)
    const same = async () => {
      const shot = () => page.screenshot({ clip: { x: 1000, y: 400, width: 150, height: 250 } });
      return (await shot()).equals(await shot());
    };
    await expect.poll(same).toBe(false);
    await clickInPage(page, tool("pause"));
    await expect.poll(same).toBe(true);
    expect(await tool("pause").textContent()).toBe("Play");
    await clickInPage(page, tool("copy"));
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/3d-scene#@(-?[\d.]+,){5}-?[\d.]+$/);
    // On a phone the scene's buttons stand over Erga's steps bar, not under it.
    await page.setViewportSize({ width: 390, height: 844 });
    const clear = `document.querySelector(".scene-tools").getBoundingClientRect().bottom <= document.querySelector("erga-steps").shadowRoot.querySelector(".bar").getBoundingClientRect().top`;
    await expect.poll(() => inPage<boolean>(page, clear)).toBe(true);
  });

  // (The last test: its tab has no WebGL from here on.)
  test("a browser with no WebGL paints a plain picture of the objects' boxes, and says so to an agent", async ({ tab }) => {
    page = tab.page;
    await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...more: unknown[]) {
        return /webgl/.test(kind) ? null : (get as (...all: unknown[]) => unknown).call(this, kind, ...more);
      } as typeof get;
    });
    // (It opens on the second view, by its id in the address: the plain picture's step is that view too.)
    await openTab(tab, `${address}#o2`, { width: 1200, height: 800 });
    await page.reload(); // (Only the part after the # is new, so the tab kept its page.)
    await expect.poll(async () => (await told())?.error).toMatch(/^This browser can't draw 3D \(no WebGL\)/);
    expect((await told())?.objects.map((o) => o.id)).toEqual(["base", "piece", "sun", "o1", "o5", "o7"]);
    expect(await inPage<unknown[]>(page, `[ergaSteps.count(), ergaSteps.current(), ergaSteps.label(ergaSteps.current())]`)).toEqual([
      3,
      1,
      "Detail",
    ]);
    // The picture is painted: from the first view, the block's blue is on the canvas (the block stands beside its base
    // since the slide).
    await inPage(page, `(location.hash = "#v1")`);
    await expect
      .poll(() =>
        inPage<number>(
          page,
          `(() => { const c = document.querySelector(".scene-view.flat canvas"); if (!c) return 0;
            const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let blue = 0;
            for (let i = 0; i < d.length; i += 4 * 101) if (d[i + 2] - d[i] > 60) blue++; return blue; })()`
        )
      )
      .toBeGreaterThan(50);
  });
});
