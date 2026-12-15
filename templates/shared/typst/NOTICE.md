# What this folder holds, and its licenses

`engine.js` and `worker.js` are Erga's own. The other files are the work of others, copied as they are (the compiler as gzip, in parts):

| File | From | License |
| --- | --- | --- |
| `typst.js` | [typst.ts](https://github.com/Myriad-Dreamin/typst.ts) 0.7.0: `dist/esm/contrib/all-in-one-lite.bundle.js` of the package `@myriaddreamin/typst.ts` | Apache 2.0 |
| `compiler.wasm.gz.0`, `.1`, `.2` | typst.ts 0.7.0: `pkg/typst_ts_web_compiler_bg.wasm` of the package `@myriaddreamin/typst-ts-web-compiler`, as gzip in parts (below). It holds [Typst](https://github.com/typst/typst). | Apache 2.0 |
| `renderer.wasm` | typst.ts 0.7.0: `pkg/typst_ts_renderer_bg.wasm` of the package `@myriaddreamin/typst-ts-renderer` | Apache 2.0 |
| `fonts/LibertinusSerif-*.otf` | Libertinus Serif, from [typst-assets](https://github.com/typst/typst-assets) 0.13.1 | SIL OFL 1.1 |
| `fonts/NewCMMath-Regular.otf` | New Computer Modern Math, from typst-assets 0.13.1 | GUST Font License |
| `fonts/DejaVuSansMono.ttf` | DejaVu Sans Mono, from typst-assets 0.13.1 | DejaVu Fonts License (Bitstream Vera) |
| `fonts/NotoNaskhArabic-Regular.ttf` | Noto Naskh Arabic, from [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) at `0e03236297f1` (`fonts/<Name>/hinted/ttf/`) | SIL OFL 1.1: `fonts/NotoNaskhArabic-OFL.txt` |
| `fonts/NotoSerifBengali-Regular.ttf` | Noto Serif Bengali, from [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) at `0e03236297f1` (`fonts/<Name>/hinted/ttf/`) | SIL OFL 1.1: `fonts/NotoSerifBengali-OFL.txt` |
| `fonts/NotoSerifTamil-Regular.ttf` | Noto Serif Tamil, from [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) at `0e03236297f1` (`fonts/<Name>/hinted/ttf/`) | SIL OFL 1.1: `fonts/NotoSerifTamil-OFL.txt` |
| `fonts/NotoSerifThai-Regular.ttf` | Noto Serif Thai, from [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) at `0e03236297f1` (`fonts/<Name>/hinted/ttf/`) | SIL OFL 1.1: `fonts/NotoSerifThai-OFL.txt` |
| `fonts/NotoSerifDevanagari-Regular.ttf` | Noto Serif Devanagari, from [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) at `0e03236297f1` (`fonts/<Name>/hinted/ttf/`) | SIL OFL 1.1: `fonts/NotoSerifDevanagari-OFL.txt` |
| `fonts/NotoEmoji-Regular.ttf` | Noto Emoji (one colour; the variable font `NotoEmoji[wght].ttf`), from [google/fonts](https://github.com/google/fonts) at `99c71a05dd6b` (`ofl/notoemoji/`) | SIL OFL 1.1: `fonts/NotoEmoji-OFL.txt` |

The compiler is 28 MB. It is here as one gzip stream (11 MB) in parts of 4 MB at most, which `worker.js` joins and
unpacks in the browser. Erga's view of a page for agents gives a page no file over 8 MB (`worker/render.ts`).

To take a newer typst.ts: copy `typst.js` and `renderer.wasm` again under the same names, make the compiler's parts,
and set `COMPILER` in `worker.js` to the number of parts and the size of the gzip:

    gzip -9 -n -c typst_ts_web_compiler_bg.wasm > compiler.wasm.gz
    split -b 4000000 -d -a 1 compiler.wasm.gz compiler.wasm.gz. && rm compiler.wasm.gz
