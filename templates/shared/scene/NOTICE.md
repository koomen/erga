# What this folder holds, and its licenses

`scene.js` is Erga's own. `three.js` is the work of others, built into one file:

| File | From | License |
| --- | --- | --- |
| `three.js` | [three.js](https://github.com/mrdoob/three.js) 0.187.0, the package `three`: the classes that `scene.js` uses, with `examples/jsm/loaders/GLTFLoader.js`, `examples/jsm/environments/RoomEnvironment.js` and `examples/jsm/geometries/RoundedBoxGeometry.js` | MIT, © 2010-2026 three.js authors |

To take a newer three.js, or one more class: in an empty folder, `bun add three@<version>`, write `entry.js` with
the names that the last line of `three.js` exports (each `from "three"`, the three above from their files), and

    bun build entry.js --minify --format esm --target browser --outfile three.js

Then put the comment line that `three.js` starts with before the built code. Build it with bun 1.4.2: with that bun,
three 0.187.0 and the names above, the file is the one here, byte for byte (another bun minifies differently).
