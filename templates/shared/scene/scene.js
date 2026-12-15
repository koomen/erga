// A 3D scene's viewer: it draws the page's <ul class="scene"> with three.js (./three.js), and a hand looks around.
// The list is the scene (templates/scene/api.js says what an <li> holds): this script only reads it, and draws it
// again when it changes (an agent's edit, another person's). It stores nothing.
//   look around   drag orbits, right-drag, Shift-drag or two fingers pan, the wheel or a pinch zooms, a double-click
//                 on an object makes it the orbit's centre
//   in the editor a click or a tap selects an object (its outline and name show); a drag on the selected object slides
//                 it over the ground, and it rests on what is under it; its name is typed on it (a click on the
//                 name, or Enter); a drag on the knob of the ring round it turns it, upright; a drag on a square
//                 at a top corner sizes it, and its foot stays where it stands; ⌘D copies it, Delete removes it,
//                 Escape or a click on the ground lets go; a finger has the two as buttons under it
//                 Save this view keeps the camera's place as a view, with the name that is typed; a .glb file
//                 dropped on the scene is a model, standing on the ground where it is let go
//   buttons       Pause holds the motion for a reader; Copy view copies the address of where the camera is now
//   steps         the scene's views are steps: Erga's bar and the arrow keys go from view to view, and Present shows them
//   the view      the address holds it: #v1 is a view of the scene (an <li class="view" id="v1">), and
//                 #@x,y,z,tx,ty,tz is a camera's place and the point it looks at, written after a hand moves
//   for agents    ergaScene.info() (eval_in_page): each object's real box and turn, a model's file, clips, triangles and
//                 own size, a model that did not load, the views and the camera
// It draws a frame only while something moves. Without WebGL it paints a plain picture of the objects' boxes
// (./flat.js); with no canvas at all the list shows, with each object's name.
import { faces } from "./flat.js";
import * as T from "./three.js";

// The scene has an editor of its own: Erga's text editor stays off the page.
window.ergaEditor?.register();

const root = document.documentElement;
const list = () => document.querySelector("ul.scene");
const SHAPES = ["box", "ball", "cylinder", "cone", "ring", "pill", "plane"];
const LIGHTS = {
  studio: { at: [4, 8, 5], power: 1.6, color: "#ffffff", room: 0.55 },
  outdoor: { at: [6, 10, 2], power: 2.2, color: "#fff4e0", room: 0.7 },
  night: { at: [-5, 6, 3], power: 0.9, color: "#b9c8ff", room: 0.12 },
};
/** The most bytes of a model's file. */
const MOST = 8_000_000;
const still = matchMedia("(prefers-reduced-motion: reduce)");
const nums = (s, d) => {
  const v = (s ?? "").trim().split(/\s+/).map(Number);
  return v.length == 3 && v.every(Number.isFinite) ? v : d;
};
const round = (v) => +v.toFixed(3);

// The browser's own answer first: with no WebGL, three.js writes an error to the console, and a browser without it
// (Erga's own) is no error here. Then the plain picture, at this file's end.
let renderer;
try {
  const canvas = document.createElement("canvas"),
    context = canvas.getContext("webgl2", { antialias: true, alpha: true });
  if (context) renderer = new T.WebGLRenderer({ canvas, context, antialias: true, alpha: true });
} catch {
  // (A context that three.js can't use.)
}

/** The objects drawn, by their <li>'s id: what the <li> said (key), their group, and what ergaScene.info() tells. */
const drawn = new Map();
let info = { objects: [], views: [] };
/** The view that the address names: one of `views` by its id, or a camera's own six numbers. */
function named(views) {
  const hash = decodeURIComponent(location.hash.slice(1));
  const own = /^@(-?[\d.]+(?:,-?[\d.]+){5})$/.exec(hash)?.[1].split(",").map(Number);
  if (own) return { at: own.slice(0, 3), look: own.slice(3) };
  return views.find((v) => v.id == hash) ?? null;
}
/** The camera's angle up and down, in degrees, for a window's shape: one narrower than 6 to 5 sees as much to the sides as that one (a phone held upright cuts no view). */
const lens = (aspect) => (Math.atan(Math.tan((20 * Math.PI) / 180) * Math.max(1, 1.2 / aspect)) * 360) / Math.PI;
/**
 * The scene's views are its steps (window.ergaSteps: erga/steps draws the bar and takes the arrow keys, Erga's viewer
 * presents them, and an agent's view_page looks from one with `step`). `views` gives them now; `show` goes to one;
 * `away` says whether a hand has left the step's view. A step is in the address by its view's id. Answers what to
 * call when the address names a view.
 */
function steps(views, show, away) {
  let at = 0;
  const current = () => Math.min(at, Math.max(0, views().length - 1));
  window.ergaSteps = {
    count: () => views().length,
    current,
    go(i) {
      const v = views()[i];
      if (!v) return;
      at = i;
      history.replaceState(history.state, "", `#${v.id}`);
      show(v);
      dispatchEvent(new Event("ergastep"));
    },
    label: (i) => views()[i]?.name ?? "",
    away: () => away(views()[current()]),
  };
  return (id) => {
    const i = views().findIndex((v) => v.id == id);
    if (i < 0 || i == at) return;
    at = i;
    dispatchEvent(new Event("ergastep"));
  };
}
/** What an <li> says of its object: its id, kind, name and place, and the size, power or point looked at that it gives. */
/** Where a scene with no view opens: all of the box from `min` to `max`, from the front, a little above. */
function front(min, max, fov) {
  const mid = min.map((n, i) => (n + max[i]) / 2),
    far = (Math.hypot(...max.map((n, i) => n - min[i])) / 2 / Math.sin((fov * Math.PI) / 360)) * 1.1;
  return { at: [mid[0] + far * 0.5, mid[1] + far * 0.4, mid[2] + far * 0.77], look: mid };
}
function said(li) {
  const cls = [...li.classList],
    kind = cls[0] == "light" ? (cls.includes("lamp") ? "lamp" : "sun") : cls[0],
    told = { id: li.id, kind, name: li.textContent.trim(), at: nums(li.dataset.at, [0, 0, 0]) };
  if (kind == "view") told.look = nums(li.dataset.look, [0, 0.5, 0]);
  else if (kind == "sun" || kind == "lamp") told.power = Number(li.dataset.power ?? 3);
  else (told.size = nums(li.dataset.size, kind == "model" ? null : [1, 1, 1])), (told.turn = nums(li.dataset.turn, [0, 0, 0]));
  if (kind == "model") told.src = li.dataset.src ?? "";
  return told;
}

if (renderer) {
  const view = document.createElement("div");
  view.className = "scene-view";
  view.setAttribute("data-erga-noedit", "");
  view.append(renderer.domElement);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.outputColorSpace = T.SRGBColorSpace;

  const scene = new T.Scene();
  scene.environment = new T.PMREMGenerator(renderer).fromScene(new T.RoomEnvironment(), 0.04).texture;
  const camera = new T.PerspectiveCamera(40, 1, 0.05, 4000);
  const things = new T.Group(),
    sun = new T.DirectionalLight(),
    ground = new T.Mesh(new T.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), new T.ShadowMaterial({ opacity: 0.22 })),
    grid = new T.GridHelper(40, 40, 0x888888, 0xbbbbbb);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  ground.receiveShadow = true;
  grid.material.transparent = true;
  grid.material.opacity = 0.35;
  scene.add(things, sun, sun.target, ground, grid);

  /** The camera: the point it looks at, and its place. `glide`: where it goes, and when it began. */
  const look = new T.Vector3(0, 0.5, 0);
  let glide = null,
    pending = 0,
    mixers = [],
    moving = [],
    // (A reader's Pause; and the seconds that the motion has played, which stand still with it.)
    paused = false,
    played = 0,
    clock = new T.Clock();
  const draw = () => {
    if (!pending && !document.hidden) pending = requestAnimationFrame(frame);
  };

  function frame(now) {
    pending = 0;
    const dt = Math.min(clock.getDelta(), 0.1);
    if (glide) {
      const k = Math.min(1, (now - (glide.began ??= now)) / 500),
        e = k * k * (3 - 2 * k);
      camera.position.lerpVectors(glide.from, glide.at, e);
      look.lerpVectors(glide.look0, glide.look, e);
      if (k == 1) {
        // (A glide that a hand began ends in the address; one to a view of the address leaves it as it is.)
        if (glide.keeps) keep();
        glide = null;
      }
    }
    camera.lookAt(look);
    // (Motion rests under reduced motion, and while a person edits; a reader's Pause holds it where it is.)
    const rests = still.matches || !!window.ergaEditor?.editing,
      play = !rests && !paused;
    if (play) {
      played += dt;
      for (const m of mixers) m.update(dt);
      for (const { inner, kind, secs, h } of moving) {
        const a = (played / secs) * Math.PI * 2;
        if (kind == "spin") inner.rotation.y = a;
        else if (kind == "float") inner.position.y = (Math.sin(a) + 1) * 0.12 * Math.max(h, 0.2);
        else if (kind == "swing") inner.rotation.y = Math.sin(a) * 0.35;
        else inner.scale.setScalar(1 + Math.sin(a) * 0.06);
      }
    } else if (rests) for (const { inner } of moving) inner.position.set(0, 0, 0), inner.rotation.set(0, 0, 0), inner.scale.setScalar(1);
    renderer.render(scene, camera);
    outline();
    noted();
    if (glide || (play && (mixers.length || moving.length))) draw();
  }

  /** A shape's geometry, filling the box w, h, d about its middle. */
  function shape(kind, [w, h, d]) {
    if (kind == "ball") return new T.SphereGeometry(0.5, 48, 32).scale(w, h, d);
    if (kind == "cylinder") return new T.CylinderGeometry(0.5, 0.5, 1, 48).scale(w, h, d);
    if (kind == "cone") return new T.ConeGeometry(0.5, 1, 48).scale(w, h, d);
    if (kind == "plane") return new T.PlaneGeometry(w, d).rotateX(-Math.PI / 2);
    if (kind == "ring") {
      const tube = Math.min(h, w / 2) / 2;
      return new T.TorusGeometry(Math.max(w / 2 - tube, 0.001), tube, 24, 72).rotateX(Math.PI / 2).scale(1, h / (tube * 2), d / w);
    }
    if (kind == "pill") {
      const r = Math.min(w, h) / 2;
      return new T.CapsuleGeometry(r, Math.max(h - r * 2, 0), 8, 32).scale(w / (r * 2), 1, d / (r * 2));
    }
    return new T.RoundedBoxGeometry(w, h, d, 4, Math.min(w, h, d) * 0.04);
  }

  /** A shape's material, from its <li>'s CSS: --color, and its finish's --rough, --metal, --clear and --glow. */
  function material(li) {
    const css = getComputedStyle(li),
      n = (name, d) => {
        const v = parseFloat(css.getPropertyValue(name));
        return Number.isFinite(v) ? v : d;
      };
    let color;
    try {
      color = new T.Color(css.getPropertyValue("--color").trim() || "#d9d4cc");
    } catch {
      color = new T.Color("#d9d4cc");
    }
    const clear = n("--clear", 0),
      glow = n("--glow", 0);
    return new T.MeshPhysicalMaterial({
      color,
      roughness: n("--rough", 0.9),
      metalness: n("--metal", 0),
      transmission: clear,
      thickness: clear ? 0.4 : 0,
      emissive: glow ? color : 0x000000,
      emissiveIntensity: glow,
      side: T.DoubleSide,
    });
  }

  /** A dropped model's file, by its address, until it is in the document (window.ergaDrop). */
  const held = new Map();
  /** A model, put into `inner` when its file is here: fitted inside the box given, else to 1 m at its longest side. */
  function model(li, inner, told, size) {
    const name = told.src.split("/").pop();
    // (Its <li> changed or went while the file came: this group is drawn no more.)
    const here = () => drawn.get(li.id)?.group == inner.parent;
    told.loading = true;
    (
      held.get(told.src)?.arrayBuffer() ??
      fetch(new URL(told.src, location.href)).then((r) =>
        r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${name} is not in the document.`))
      )
    )
      .then((bytes) => {
        if (bytes.byteLength > MOST) throw new Error(`${name} is ${Math.round(bytes.byteLength / 1e6)} MB. A model can be up to 8 MB.`);
        // (The loader says so, or throws: a file of words is no JSON.)
        return new Promise((done, fail) => new T.GLTFLoader().parse(bytes, "", done, fail)).catch(() => {
          throw new Error(`${name} is not a .glb file that the page can read.`);
        });
      })
      .then((gltf) => {
        if (!here()) return;
        const box = new T.Box3().setFromObject(gltf.scene),
          own = box.getSize(new T.Vector3()).toArray(),
          mid = box.getCenter(new T.Vector3());
        // It keeps its proportions: as large as the box takes, standing on the box's bottom.
        const fits = size ? Math.min(...size.map((s, a) => (own[a] > 1e-6 ? s / own[a] : Infinity))) : 1 / Math.max(...own, 1e-6),
          k = Number.isFinite(fits) ? fits : 1,
          h = own[1] * k;
        gltf.scene.scale.setScalar(k);
        gltf.scene.position.set(-mid.x * k, -mid.y * k - (size ? (size[1] - h) / 2 : 0), -mid.z * k);
        // (With no size given, its middle goes up by half its height: its bottom rests at data-at.)
        if (!size) inner.parent.position.y += h / 2;
        let triangles = 0;
        gltf.scene.traverse((o) => {
          if (!o.isMesh) return;
          o.castShadow = o.receiveShadow = true;
          triangles += (o.geometry.index ?? o.geometry.attributes.position).count / 3;
        });
        inner.add(gltf.scene);
        Object.assign(told, {
          loading: false,
          size: own.map((v) => round(v * k)),
          own: own.map(round),
          triangles: Math.round(triangles),
          clips: gltf.animations.map((c) => c.name),
        });
        const clip = gltf.animations.find((c) => c.name == li.dataset.clip);
        if (clip) {
          const mixer = new T.AnimationMixer(gltf.scene);
          mixer.clipAction(clip).play();
          mixers.push((inner.userData.mixer = mixer));
        }
        fitShadow();
        draw();
      })
      .catch((e) => {
        if (!here()) return;
        // A model that can't load: a pale box in its place, with why on it. ergaScene.info() and the page's log say it too.
        const [w, h, d] = size ?? [1, 1, 1];
        inner.add(
          new T.Mesh(new T.BoxGeometry(w, h, d), new T.MeshPhysicalMaterial({ color: "#b9b4ad", transparent: true, opacity: 0.45 }))
        );
        if (!size) inner.parent.position.y += h / 2;
        Object.assign(told, { loading: false, error: e.message });
        console.warn(e.message);
        draw();
      });
  }

  /** Where the camera sees a point, in the view's px (and whether it is before the camera: under 1). */
  const onView = (p) => (p.project(camera), [((p.x + 1) / 2) * view.clientWidth, ((1 - p.y) / 2) * view.clientHeight, p.z]);
  // A model that can't load says why on its pale box, where the camera sees it: to a reader too.
  const notes = view.appendChild(document.createElement("div"));
  notes.className = "scene-notes";
  function noted() {
    const bad = [...drawn.values()].filter((d) => d.told.error);
    while (notes.children.length > bad.length) notes.lastChild.remove();
    bad.forEach((d, i) => {
      const p = notes.children[i] ?? notes.appendChild(document.createElement("p")),
        [x, y, z] = onView(d.group.position.clone());
      p.textContent = d.told.error;
      p.hidden = z > 1;
      p.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    });
  }

  /** One <li> as a group at its place; and what ergaScene.info() tells of it. */
  function build(li) {
    const told = said(li),
      { kind, at } = told;
    const group = new T.Group();
    if (kind == "view") return { group, told };
    if (kind == "sun" || kind == "lamp") {
      const light = kind == "sun" ? new T.DirectionalLight(0xffffff, told.power) : new T.PointLight(0xffffff, told.power * 12);
      light.position.set(...at);
      light.castShadow = true;
      light.shadow.mapSize.set(1024, 1024);
      light.shadow.bias = -0.0005;
      group.add(light);
      if (kind == "sun") group.add(light.target);
      group.userData.light = light;
      return { group, told };
    }
    const size = told.size;
    const inner = new T.Group();
    group.add(inner);
    group.position.set(at[0], at[1] + (size ? size[1] / 2 : 0), at[2]);
    // (y first: where it faces, about the upright line. x and z tilt it from there.)
    group.rotation.order = "YXZ";
    group.rotation.set(...told.turn.map(T.MathUtils.degToRad));
    if (kind == "model") model(li, inner, told, size);
    else {
      const mesh = new T.Mesh(shape(SHAPES.includes(kind) ? kind : "box", size), material(li));
      mesh.castShadow = mesh.receiveShadow = true;
      inner.add(mesh);
    }
    const move = /^(spin|float|swing|pulse)(?: ([\d.]+)s)?$/.exec(li.dataset.move ?? "");
    if (move) group.userData.move = { inner, kind: move[1], secs: Number(move[2]) || (move[1] == "spin" ? 8 : 3), h: size ? size[1] : 1 };
    return { group, told };
  }

  /** A group's meshes give their memory back. */
  function drop(group) {
    group.traverse((o) => {
      o.geometry?.dispose();
      for (const m of [o.material].flat()) m?.dispose?.();
    });
    things.remove(group);
  }

  /** The box around everything drawn (at least 1 m about the ground's middle). */
  function bounds() {
    const box = new T.Box3().setFromObject(things);
    if (box.isEmpty()) box.set(new T.Vector3(-0.5, 0, -0.5), new T.Vector3(0.5, 1, 0.5));
    return box;
  }
  /** Each sun's shadow covers the scene. */
  function fitShadow() {
    const box = bounds(),
      r = box.getSize(new T.Vector3()).length() / 2 + 1,
      mid = box.getCenter(new T.Vector3());
    for (const light of [sun, ...[...drawn.values()].map((d) => d.group.userData.light).filter((l) => l?.isDirectionalLight)]) {
      const from = light.position
        .clone()
        .normalize()
        .multiplyScalar(r * 3);
      light.target.position.copy(mid);
      if (light == sun) light.position.copy(mid).add(from);
      const c = light.shadow.camera;
      Object.assign(c, { left: -r, right: r, top: r, bottom: -r, near: 0.1, far: Math.max(r * 8, light.position.distanceTo(mid) + r * 2) });
      c.updateProjectionMatrix();
    }
  }

  /** Reads the list, and draws what changed. */
  function sync() {
    const ul = list();
    if (!ul) return;
    if (!view.isConnected) document.body.append(view);
    const lis = [...ul.querySelectorAll(":scope > li")].filter((li) => li.id);
    const seen = new Set();
    for (const li of lis) {
      const key = `${li.outerHTML}|${getComputedStyle(li).getPropertyValue("--color")}`;
      seen.add(li.id);
      if (drawn.get(li.id)?.key == key) continue;
      if (drawn.has(li.id)) drop(drawn.get(li.id).group);
      const made = build(li);
      made.group.userData.id = li.id;
      things.add(made.group);
      drawn.set(li.id, { key, ...made });
    }
    for (const [id, d] of drawn) if (!seen.has(id)) drop(d.group), drawn.delete(id);
    const fresh = copied && lis.find((li) => !copied.has(li.id));
    if (fresh) (chosen = fresh.id), (copied = null);
    if (chosen && !drawn.has(chosen)) chosen = null;
    const all = lis.map((li) => drawn.get(li.id));
    mixers = all.map((d) => d.group.children[0]?.userData.mixer).filter(Boolean);
    moving = all.map((d) => d.group.userData.move).filter(Boolean);
    tooled();
    info = {
      objects: all.filter((d) => d.told.kind != "view").map((d) => d.told),
      views: all.filter((d) => d.told.kind == "view").map((d) => d.told),
    };
    // The scene's own light, unless the list has one; its ground; its sky.
    const preset = LIGHTS[ul.dataset.light] ?? LIGHTS.studio;
    sun.visible = !all.some((d) => d.group.userData.light);
    sun.intensity = preset.power;
    sun.color.set(preset.color);
    sun.position.set(...preset.at);
    scene.environmentIntensity = preset.room;
    ground.visible = ul.dataset.ground != "none";
    grid.visible = ul.dataset.ground == "grid";
    root.style.background = ul.dataset.background ?? "";
    fitShadow();
    draw();
  }

  /** The camera goes to a place, looking at a point: at once, or in half a second. */
  function go(at, to, glides, keeps) {
    if (glides && !still.matches)
      glide = { from: camera.position.clone(), look0: look.clone(), at: new T.Vector3(...at), look: new T.Vector3(...to), keeps };
    else camera.position.set(...at), look.set(...to), (glide = null), keeps && keep();
    draw();
  }
  /** Where the scene opens: the address's view, else its first view, else all of it from the front, a little above. */
  function open(glides) {
    const v = named(info.views) ?? info.views[0];
    if (v) return (stepped(v.id), go(v.at, v.look, glides));
    const box = bounds(),
      all = front(box.min.toArray(), box.max.toArray(), camera.fov);
    go(all.at, all.look, glides);
  }
  /** After a hand moves the camera, the address holds the view. */
  let wrote = 0;
  /** The camera's place as the address holds it: #@x,y,z,tx,ty,tz. */
  const spot = () => `#@${[...camera.position.toArray(), ...look.toArray()].map((n) => +n.toFixed(2)).join(",")}`;
  function keep() {
    clearTimeout(wrote);
    wrote = setTimeout(() => history.replaceState(history.state, "", spot()), 250);
  }

  /** Where the camera is, and the point it looks at. */
  const place = () => ({ at: camera.position.toArray().map(round), look: look.toArray().map(round) });

  // --- In the editor, a hand selects an object: its outline and name, drawn over the scene, outside the source. ⌘D
  // copies it and Delete removes it (the page's own edits, so Erga's undo takes them back); a finger has two buttons.
  const editing = () => !!window.ergaEditor?.editing;
  /** The selected object's id; and, after a copy, the ids from before it: the new one is selected when it comes. */
  let chosen = null,
    copied = null;
  const hands = document.createElement("div");
  hands.className = "scene-hands";
  hands.hidden = true;
  hands.innerHTML = `<svg aria-hidden="true"><path/><path class="ring"/><circle class="knob"/>${[2, 3, 6, 7].map((i) => `<rect class="corner" data-i="${i}"/>`).join("")}</svg><input class="name" aria-label="Name" spellcheck="false"><div class="bar"><button type="button" data-do="duplicate">Duplicate</button><button type="button" data-do="delete">Delete</button></div>`;
  view.append(hands);
  const [edges, ring, knob, label, bar] = ["path", ".ring", ".knob", ".name", ".bar"].map((q) => hands.querySelector(q));
  const corners = [...hands.querySelectorAll(".corner")];
  /** The line from the camera through a pointer. */
  function aim(e) {
    const box = renderer.domElement.getBoundingClientRect(),
      ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2(((e.clientX - box.left) / box.width) * 2 - 1, 1 - ((e.clientY - box.top) / box.height) * 2), camera);
    return ray;
  }
  /** The object under a pointer: its id, and the point of it that the pointer is on. */
  function under(e) {
    const hit = aim(e).intersectObject(things, true)[0];
    if (!hit) return null;
    let o = hit.object;
    while (o.parent && o.parent != things) o = o.parent;
    return { id: o.userData.id, point: hit.point };
  }
  function select(id) {
    chosen = id;
    draw();
  }
  /** The level of the selection's foot, where its ring lies. (While a hand sizes it, the group has the new size as a scale.) */
  const foot = (d) => d.group.position.y - ((d.told.size?.[1] ?? 0) * d.group.scale.y) / 2;
  const cm = (n) => Math.round(n * 100) / 100;
  /**
   * The selection's outline: the twelve edges of the box it fills, where the camera sees them, with its name over it;
   * and round its foot the ring to turn it by, whose knob is at the side that it faces; and a square at each top corner,
   * to size it by.
   */
  function outline() {
    const d = editing() && chosen ? drawn.get(chosen) : null,
      size = d?.told.size;
    hands.hidden = !size;
    if (!size) return;
    const h = view.clientHeight,
      seen = (p) =>
        onView(p)
          .slice(0, 2)
          .map((n) => n.toFixed(1));
    const at = [-1, 1].flatMap((x) =>
      [-1, 1].flatMap((y) =>
        [-1, 1].map((z) => seen(d.group.localToWorld(new T.Vector3((x * size[0]) / 2, (y * size[1]) / 2, (z * size[2]) / 2))))
      )
    );
    // (Corners by their bits: x 4, y 2, z 1. An edge joins two that differ in one.)
    const pairs = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((a) => [1, 2, 4].filter((b) => !(a & b)).map((b) => [a, a | b]));
    edges.setAttribute("d", pairs.map(([a, b]) => `M${at[a]}L${at[b]}`).join(""));
    const { x, z } = d.group.position,
      r = (Math.hypot(size[0], size[2]) * d.group.scale.x) / 2 + 0.2,
      rim = (a) => seen(new T.Vector3(x + Math.sin(a) * r, foot(d), z + Math.cos(a) * r)),
      [kx, ky] = rim(d.group.rotation.y);
    ring.setAttribute("d", `M${Array.from({ length: 48 }, (_, i) => rim((i / 24) * Math.PI)).join("L")}Z`);
    knob.setAttribute("cx", kx), knob.setAttribute("cy", ky);
    for (const c of corners) c.setAttribute("x", at[c.dataset.i][0]), c.setAttribute("y", at[c.dataset.i][1]);
    const xs = at.map((p) => +p[0]),
      ys = at.map((p) => +p[1]),
      mid = (Math.min(...xs) + Math.max(...xs)) / 2;
    if (document.activeElement != label) (label.value = d.told.name), (label.size = Math.max(1, label.value.length));
    label.style.transform = `translate(${mid}px, ${Math.min(...ys) - 12}px) translate(-50%, -100%)`;
    bar.style.transform = `translate(${mid}px, ${Math.min(h - 64, Math.max(...ys) + 12)}px) translate(-50%, 0)`;
  }
  /**
   * A drag on the selected object slides it: the point that the pointer took stays under the pointer, at its height,
   * and the object rests on the highest thing under its middle (another object's top, else the ground). `grab` is that point
   * less the object's place.
   */
  function slide(e, grab) {
    const d = drawn.get(chosen),
      { origin, direction } = aim(e).ray,
      t = (grab.y - origin.y) / direction.y;
    if (!d || !(t > 0)) return;
    const x = origin.x + direction.x * t - grab.x,
      z = origin.z + direction.z * t - grab.z,
      down = new T.Raycaster(new T.Vector3(x, 1000, z), new T.Vector3(0, -1, 0)),
      rest = down.intersectObjects(
        things.children.filter((g) => g != d.group),
        true
      )[0];
    d.group.position.set(x, (rest?.point.y ?? 0) + (d.told.size?.[1] ?? 0) / 2, z);
    draw();
  }
  /** What a hand did to the selection goes into the page (the scene's own edit, change); a refusal puts it back. */
  async function put(fields) {
    const d = drawn.get(chosen);
    if (!d) return;
    const done = await window.ergaEditor.call("change", { id: chosen, ...fields(d) });
    // (Refused: the object is drawn again from its <li>, which did not change.)
    if (!done?.ok && drawn.get(chosen) == d) (d.key = ""), sync();
  }
  /** The slide's end: the object's new place. */
  const settle = () => put((d) => ({ at: [d.group.position.x, foot(d), d.group.position.z].map(cm) }));
  /**
   * A drag on one of the selection's own parts (the knob, a square): `move`, at each move of the pointer, and `end`
   * have the object that was selected at the press. Its selection went meanwhile: it is drawn again from its <li>.
   */
  function hand(el, move, end) {
    let d = null;
    el.addEventListener("pointerdown", (e) => ((d = drawn.get(chosen)), el.setPointerCapture(e.pointerId)));
    el.addEventListener("pointermove", (e) => d && move(d, aim(e).ray));
    el.addEventListener("lostpointercapture", () => {
      const was = d;
      d = null;
      if (was && drawn.get(chosen) != was) (was.key = ""), sync();
      else if (was) end(was);
    });
  }
  // A drag on the ring's knob turns the object about the line that goes up through its middle: the knob follows the
  // pointer round the ring. A tilt that it has stays (the turn's x and z).
  hand(
    knob,
    (d, { origin, direction }) => {
      const t = (foot(d) - origin.y) / direction.y;
      if (!(t > 0)) return;
      d.group.rotation.y = Math.atan2(origin.x + direction.x * t - d.group.position.x, origin.z + direction.z * t - d.group.position.z);
      draw();
    },
    (d) => {
      const to = Math.round(T.MathUtils.radToDeg(d.group.rotation.y));
      // (A press on the knob with no drag changes nothing.)
      if (to != d.told.turn[1]) void put(() => ({ turn: [d.told.turn[0], to, d.told.turn[2]] }));
    }
  );
  // A drag on a corner's square sizes the object. The corner follows the pointer on the upright wall through the
  // object's middle line and that corner: up and down is its height, out and in its width and depth together. Its
  // foot stays where it stands. (An object that is tilted: an agent's.)
  for (const c of corners)
    hand(
      c,
      (d, { origin, direction }) => {
        const [w, h, deep] = d.told.size,
          mid = new T.Vector3(d.group.position.x, foot(d), d.group.position.z),
          out = d.group.localToWorld(
            new T.Vector3(c.dataset.i & 4 ? 1 : -1, 0, c.dataset.i & 1 ? 1 : -1).multiply({ x: w, y: 0, z: deep })
          );
        out.sub(mid).setY(0).normalize();
        // (Where the pointer's line meets the wall, from the foot's middle: the wall's normal is level, across `out`.)
        const t = ((mid.x - origin.x) * -out.z + (mid.z - origin.z) * out.x) / (direction.x * -out.z + direction.z * out.x);
        if (!(t > 0)) return;
        const p = origin.clone().addScaledVector(direction, t).sub(mid),
          far = Math.max(0.05 / Math.min(w, deep), p.dot(out) / (Math.hypot(w, deep) / 2)),
          tall = h ? Math.max(0.05 / h, p.y / h) : 1;
        d.group.scale.set(far, tall, far);
        d.group.position.y = mid.y + (h * tall) / 2;
        draw();
      },
      (d) => {
        const size = d.told.size.map((n, i) => cm(n * d.group.scale.getComponent(i)));
        // (A press with no drag changes nothing: the object is drawn again, at its own size.)
        if (`${size}` == `${d.told.size}`) (d.key = ""), sync();
        else void put(() => ({ size }));
      }
    );
  /** One of the scene's own edits on the selection, as Erga makes it. (A copy that is refused selects nothing later.) */
  async function act(what) {
    if (!editing() || !chosen) return;
    if (what == "duplicate") copied = new Set(drawn.keys());
    const done = await window.ergaEditor.call(what, what == "duplicate" ? { id: chosen } : { ids: [chosen] });
    if (!done?.ok) copied = null;
  }
  bar.addEventListener("click", (e) => act(e.target.closest("button")?.dataset.do));
  // The name is typed on the selection: a click on it, or Enter, starts; Enter or a click away keeps what is typed,
  // Escape does not.
  label.addEventListener("input", () => (label.size = Math.max(1, label.value.length)));
  label.addEventListener("keydown", (e) => {
    if (e.key != "Enter" && e.key != "Escape") return;
    if (e.key == "Escape") label.value = drawn.get(chosen)?.told.name ?? "";
    e.preventDefault();
    label.blur();
    draw();
  });
  label.addEventListener("change", () => {
    const name = label.value.trim(),
      d = drawn.get(chosen);
    // (A name that is empty, or refused, does not stay on the page: the next frame writes the object's own.)
    if (d && name && name != d.told.name) void window.ergaEditor.call("change", { id: chosen, name }).then(draw);
    else draw();
  });
  addEventListener("keydown", (e) => {
    // (Not in a field, and not in a part of Erga's on the page: a comment's box, the steps' bar.)
    const path = e.composedPath();
    if (
      !editing() ||
      !chosen ||
      path[0]?.closest?.("input, textarea, [contenteditable]") ||
      path.some((n) => n.localName?.startsWith("erga-"))
    )
      return;
    const what =
      e.key == "Delete" || e.key == "Backspace"
        ? "delete"
        : (e.metaKey || e.ctrlKey) && e.key.toLowerCase() == "d"
          ? "duplicate"
          : e.key == "Escape"
            ? "none"
            : e.key == "Enter"
              ? "name"
              : null;
    if (!what) return;
    e.preventDefault();
    // (The selection is on the page before its first frame: a key right after the click finds the name.)
    if (what == "name") outline(), label.focus(), label.select();
    else if (what == "none") select(null);
    else act(what);
  });
  addEventListener("erga-editing", () => (tooled(), editing() || select(null)));
  // A .glb file dropped on the scene is a model, standing on the ground where it is let go. Erga asks here where a
  // drop goes, and keeps the file with the document; the scene takes the file itself (its own edit, add_model), and
  // draws the model from the file's bytes at once: they reach the document after. Before the drop the browser tells
  // no name: a file of no known type may be one.
  window.ergaDrop = ({ x, y, files, final }) => {
    const [f] = files,
      { origin, direction } = aim({ clientX: x, clientY: y }).ray,
      t = -origin.y / direction.y;
    if (
      !editing() ||
      files.length != 1 ||
      !(final ? /\.glb$/i.test(f.name) : f.kind == "file" && /^(model\/.*)?$/.test(f.type)) ||
      !(t > 0)
    )
      return null;
    return {
      box: { x: x - 40, y: y - 40, width: 80, height: 80 },
      label: "A model, standing here",
      take({ src, name }, bytes) {
        held.set(src, bytes);
        const at = [cm(origin.x + direction.x * t), 0, cm(origin.z + direction.z * t)];
        void window.ergaEditor.call("add_model", { at, src, name: name.replace(/\.\w+$/, "") });
      },
    };
  };
  // A model's file that came or changed (one that an agent wrote after add_model; another person's drop): the model
  // is drawn again. A dropped file whose upload was cancelled (Erga says which): its model goes.
  addEventListener("erga-files-changed", (e) => {
    const of = (paths = []) =>
      [...drawn.values()].filter(
        (d) => d.told.kind == "model" && paths.some((p) => new URL(d.told.src, location.href).pathname.endsWith(`/${encodeURI(p)}`))
      );
    const gone = of(e.detail?.cancelled);
    if (gone.length) void window.ergaEditor?.call("delete", { ids: gone.map((d) => d.told.id) });
    // (This page's own drop is drawn from its bytes already.)
    for (const d of of(e.detail?.paths)) held.delete(d.told.src) || (d.key = "");
    sync();
  });

  // --- The scene's buttons, at its lower right. Pause holds the motion where it is, for a reader (in the editor it
  // rests). Copy view copies the address of where the camera is now, and saves nothing. In the editor, Save this view
  // keeps the camera's place as a view with the name that is typed: the scene's next step (the scene's own edit, add);
  // Enter keeps it; Escape, or a click away, does not.
  const tools = document.createElement("div");
  tools.className = "scene-tools";
  tools.innerHTML = `<button type="button" data-do="pause"></button><button type="button" data-do="copy">Copy view</button><button type="button" data-do="save">Save this view</button><input aria-label="The view's name" spellcheck="false" hidden>`;
  view.append(tools);
  const [pause, copy, save, naming] = tools.children;
  /** Which buttons show: Pause where something moves and a reader sees it move; Save this view in the editor. */
  function tooled() {
    pause.hidden = editing() || still.matches || !(moving.length || mixers.length);
    pause.textContent = paused ? "Play" : "Pause";
    save.hidden = !editing() || !naming.hidden;
  }
  pause.addEventListener("click", () => {
    paused = !paused;
    tooled();
    draw();
  });
  copy.addEventListener("click", () => {
    // (From a field, the old way: the page's frame is given no clipboard of its own.)
    const field = document.createElement("textarea");
    field.value = window.erga?.url(spot()) ?? location.href.replace(/#.*$/, "") + spot();
    tools.append(field);
    field.select();
    document.execCommand("copy");
    field.remove();
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy view"), 1500);
  });
  const asks = (on) => ((naming.hidden = !on), tooled());
  save.addEventListener("click", () => {
    asks(true);
    naming.value = `View ${info.views.length + 1}`;
    naming.focus();
    naming.select();
  });
  naming.addEventListener("blur", () => asks(false));
  naming.addEventListener("keydown", (e) => {
    if (e.key != "Enter" && e.key != "Escape") return;
    e.preventDefault();
    const name = e.key == "Enter" ? naming.value.trim() : "";
    asks(false);
    if (name)
      void window.ergaEditor.call("add", {
        objects: [{ kind: "view", name, ...place() }],
      });
  });

  // A hand looks around.
  const el = renderer.domElement,
    fingers = new Map();
  let span = 0;
  const orbit = (dx, dy) => {
    const off = camera.position.clone().sub(look),
      r = off.length();
    const theta = Math.atan2(off.x, off.z) - dx * 0.006,
      phi = Math.min(Math.PI - 0.05, Math.max(0.05, Math.acos(off.y / r) - dy * 0.006));
    camera.position.set(
      look.x + r * Math.sin(phi) * Math.sin(theta),
      look.y + r * Math.cos(phi),
      look.z + r * Math.sin(phi) * Math.cos(theta)
    );
  };
  const pan = (dx, dy) => {
    const k = (camera.position.distanceTo(look) * Math.tan(T.MathUtils.degToRad(camera.fov / 2)) * 2) / el.clientHeight;
    const right = new T.Vector3().setFromMatrixColumn(camera.matrix, 0),
      up = new T.Vector3().setFromMatrixColumn(camera.matrix, 1);
    const by = right.multiplyScalar(-dx * k).add(up.multiplyScalar(dy * k));
    camera.position.add(by);
    look.add(by);
  };
  const zoom = (by) => {
    const off = camera.position.clone().sub(look);
    camera.position.copy(look).add(off.setLength(Math.min(2000, Math.max(0.2, off.length() * by))));
  };
  const moved = () => {
    glide = null;
    draw();
    keep();
  };
  el.addEventListener("contextmenu", (e) => e.preventDefault());
  el.addEventListener("pointerdown", (e) => {
    el.setPointerCapture(e.pointerId);
    // (In the editor, a drag that starts on the selected object slides it; any other drag looks around.)
    const hit = editing() && chosen && !fingers.size && e.button == 0 && !e.shiftKey ? under(e) : null,
      grab = hit && hit.id == chosen ? hit.point.clone().sub(drawn.get(chosen).group.position).setY(hit.point.y) : null;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, pans: e.button == 2 || e.shiftKey, x0: e.clientX, y0: e.clientY, grab });
    span = 0;
  });
  el.addEventListener("pointermove", (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    const dx = e.clientX - f.x,
      dy = e.clientY - f.y;
    Object.assign(f, { x: e.clientX, y: e.clientY });
    if (f.grab && fingers.size == 1) return slide(e, f.grab);
    if (fingers.size == 1) f.pans ? pan(dx, dy) : orbit(dx, dy);
    else {
      const [a, b] = [...fingers.values()],
        now = Math.hypot(a.x - b.x, a.y - b.y);
      if (span) zoom(span / now);
      span = now;
      pan(dx / 2, dy / 2);
    }
    moved();
  });
  for (const type of ["pointerup", "pointercancel"])
    el.addEventListener(type, (e) => {
      const f = fingers.get(e.pointerId);
      fingers.delete(e.pointerId);
      span = 0;
      // In the editor, a click or a tap (no drag) selects the object under it; on the ground, none.
      const tap = f && Math.hypot(e.clientX - f.x0, e.clientY - f.y0) < 5;
      if (type == "pointerup" && f && !fingers.size && editing() && e.button == 0 && tap) select(under(e)?.id ?? null);
      else if (f?.grab && !tap) void settle();
    });
  el.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      zoom(Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
      moved();
    },
    { passive: false }
  );
  el.addEventListener("dblclick", (e) => {
    const hit = under(e);
    if (!hit) return;
    go(camera.position.clone().add(hit.point).sub(look).toArray(), hit.point.toArray(), true, true);
  });

  new ResizeObserver(() => {
    const w = view.clientWidth || 1,
      h = view.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.fov = lens(camera.aspect);
    camera.updateProjectionMatrix();
    draw();
  }).observe(view);
  // The list changes (an edit of an agent or of another person; Erga may put a new list in its place): draw it again.
  let due = 0;
  new MutationObserver((records) => {
    if (records.every((r) => view.contains(r.target))) return;
    if (!due) due = requestAnimationFrame(() => ((due = 0), sync()));
  }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener("hashchange", () => named(info.views) && open(true));
  document.addEventListener("visibilitychange", draw);
  still.addEventListener("change", () => (tooled(), draw()));
  addEventListener("erga-editing", draw);

  // A step that a person takes (a key, the bar) glides; an agent's goes there at once, for its picture.
  const stepped = steps(
    () => info.views,
    (v) => go(v.at, v.look, !!navigator.userActivation?.isActive),
    (v) => !!v && !glide && (camera.position.distanceTo(new T.Vector3(...v.at)) > 0.01 || look.distanceTo(new T.Vector3(...v.look)) > 0.01)
  );
  sync();
  open(false);
  window.ergaScene = {
    /** What the scene holds, as it is drawn: for an agent that can't see it. */
    info: () => ({ ...info, camera: place(), selected: chosen }),
  };
} else {
  // With no WebGL (Erga's own browser, which takes an agent's pictures, has none): a plain picture of the objects'
  // boxes (./flat.js), from the view that the address names or the scene's first, and what the list says for an agent.
  // Nothing is drawn in 3D, so a model has no size of its own here. With no canvas at all, the list shows.
  const WHY = "This browser can't draw 3D (no WebGL): it shows a plain picture of the scene's boxes.";
  const items = () => [...(list()?.querySelectorAll(":scope > li[id]") ?? [])];
  const read = () => {
    const all = items().map(said);
    return { objects: all.filter((o) => o.kind != "view"), views: all.filter((o) => o.kind == "view") };
  };
  window.ergaScene = { info: () => ({ ...read(), error: WHY }) };
  const canvas = document.createElement("canvas"),
    pen = canvas.getContext("2d");
  if (!pen) root.classList.add("scene-off");
  else {
    const view = document.createElement("div"),
      note = document.createElement("p");
    view.className = "scene-view flat";
    view.setAttribute("data-erga-noedit", "");
    note.textContent = "This browser can't draw 3D. A plain picture of where things are:";
    view.append(canvas, note);
    let stepped;
    const paint = () => {
      if (!list()) return;
      if (!view.isConnected) document.body.append(view);
      const w = view.clientWidth || 1,
        h = view.clientHeight || 1,
        dpr = Math.min(devicePixelRatio, 2),
        { views } = read();
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      pen.setTransform(dpr, 0, 0, dpr, 0, 0);
      root.style.background = list().dataset.background ?? "";
      const solids = items()
        .map((li) => ({
          ...said(li),
          color: getComputedStyle(li).getPropertyValue("--color").trim() || "#d9d4cc",
        }))
        .filter((o) => !["view", "sun", "lamp"].includes(o.kind));
      // (With no view: all of the objects' boxes, as the 3D scene opens.)
      const corners = solids.flatMap(({ at: [x, y, z], size }) => {
        const [sw, sh, sd] = size ?? [1, 1, 1];
        return [
          [x - sw / 2, y, z - sd / 2],
          [x + sw / 2, y + sh, z + sd / 2],
        ];
      });
      if (!corners.length) corners.push([-0.5, 0, -0.5], [0.5, 1, 0.5]);
      const span = (pick) => [0, 1, 2].map((i) => pick(...corners.map((p) => p[i]))),
        fov = lens(w / h);
      const from = named(views) ?? views[0],
        camera = { ...(from ?? front(span(Math.min), span(Math.max), fov)), fov };
      // (The step is the view that the picture is from.)
      stepped?.(from?.id);
      const { shapes, names } = faces(solids, camera, w, h);
      pen.lineJoin = "round";
      for (const shape of shapes) {
        pen.beginPath();
        if (shape.circle) pen.arc(...shape.circle, 0, Math.PI * 2);
        else shape.points.forEach(([x, y], i) => (i ? pen.lineTo(x, y) : pen.moveTo(x, y)));
        pen.closePath();
        // Its colour, then as much shade as the face turns from the light, and a thin edge.
        for (const fill of [shape.color, `rgb(0 0 0 / ${(1 - shape.shade) * 0.6})`]) {
          pen.fillStyle = fill;
          pen.fill();
        }
        pen.strokeStyle = "rgb(0 0 0 / .28)";
        pen.stroke();
      }
      pen.font = "500 12px system-ui, sans-serif";
      pen.textAlign = "center";
      pen.fillStyle = getComputedStyle(view).color;
      for (const { name, at } of names) pen.fillText(name, at[0], at[1] - 8);
    };
    let due = 0;
    const soon = () => {
      if (!due) due = requestAnimationFrame(() => ((due = 0), paint()));
    };
    new ResizeObserver(soon).observe(view);
    new MutationObserver((records) => records.every((r) => view.contains(r.target)) || soon()).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    addEventListener("hashchange", soon);
    stepped = steps(
      () => read().views,
      soon,
      () => false
    );
    paint();
  }
}
