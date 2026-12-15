# Third-party notices

Erga is under the MIT license (LICENSE). It ships, or bundles, the work of
others under their own licenses. This file lists them.

## Fonts

| Font | Files | License | Notice |
| --- | --- | --- | --- |
| Inter | `client/fonts/inter-*.woff2`, `tests/e2e/fixtures/multi/fonts/field.woff2` | SIL OFL 1.1 | `client/fonts/Inter-LICENSE.txt` |
| Alfa Slab One, Courier Prime, Instrument Sans, JetBrains Mono, Literata, Oswald | `templates/landing/fonts/*.woff2`, `templates/shared/fonts/*.woff2` | SIL OFL 1.1 | `templates/landing/fonts/LICENSE.txt` |
| Libertinus Serif | `templates/shared/typst/fonts/LibertinusSerif-*.otf` (the Typst engine's text) | SIL OFL 1.1 | `templates/shared/typst/NOTICE.md` |
| New Computer Modern Math | `templates/shared/typst/fonts/NewCMMath-Regular.otf` (the Typst engine's math) | GUST Font License | `templates/shared/typst/NOTICE.md` |
| DejaVu Sans Mono | `templates/shared/typst/fonts/DejaVuSansMono.ttf` (the Typst engine's code) | DejaVu Fonts License (Bitstream Vera) | `templates/shared/typst/NOTICE.md` |
| Noto Naskh Arabic | `templates/shared/typst/fonts/NotoNaskhArabic-Regular.ttf` (the Typst engine's Arabic text) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoNaskhArabic-OFL.txt` |
| Noto Serif Bengali | `templates/shared/typst/fonts/NotoSerifBengali-Regular.ttf` (the Typst engine's Bengali text) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoSerifBengali-OFL.txt` |
| Noto Serif Tamil | `templates/shared/typst/fonts/NotoSerifTamil-Regular.ttf` (the Typst engine's Tamil text) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoSerifTamil-OFL.txt` |
| Noto Serif Thai | `templates/shared/typst/fonts/NotoSerifThai-Regular.ttf` (the Typst engine's Thai text) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoSerifThai-OFL.txt` |
| Noto Serif Devanagari | `templates/shared/typst/fonts/NotoSerifDevanagari-Regular.ttf` (the Typst engine's Devanagari text) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoSerifDevanagari-OFL.txt` |
| Noto Emoji | `templates/shared/typst/fonts/NotoEmoji-Regular.ttf` (the Typst engine's emoji) | SIL OFL 1.1 | `templates/shared/typst/fonts/NotoEmoji-OFL.txt` |
| Special Elite | `shared/logo/SpecialElite-Regular.ttf` (`shared/logo/make.ts` draws the logo with it) | Apache 2.0 | `shared/logo/SpecialElite-LICENSE.txt` |

The copyright line of each font comes from the font's own name table.

## Packages

The direct dependencies (`package.json`), and their licenses:

| Package | License | Shipped |
| --- | --- | --- |
| `@codemirror/state` | MIT | yes |
| `acorn` | MIT | yes |
| `effect`, `@effect/ai-anthropic`, `@effect/ai-openai`, `@effect/ai-openrouter`, `@effect/ai-openai-compat` | MIT | yes |
| `yjs` | MIT | yes |
| `@cloudflare/vite-plugin`, `vite`, `@types/bun`, `@types/node` | MIT | no (development) |
| `cf` | MIT or Apache 2.0 | no (development) |
| `@e2e-dev/web`, `e2e`, `playwright-core`, `typescript` | Apache 2.0 | no (development) |

## Copied files

The Typst engine of the shared parts is another project's build, copied as it is (`templates/shared/typst/NOTICE.md`
says which files of which packages):

| Work | Files | License |
| --- | --- | --- |
| [typst.ts](https://github.com/Myriad-Dreamin/typst.ts) 0.7.0, which holds [Typst](https://github.com/typst/typst) | `templates/shared/typst/typst.js`, `compiler.wasm.gz.*`, `renderer.wasm` | Apache 2.0 |

All the installed packages (2026-10-25, after `bun install`), by license.
"Production" is every package that a direct dependency needs, so it is the
most that the build can bundle:

| License | Production | Development only |
| --- | --- | --- |
| MIT | 79 | 65 |
| Apache 2.0 | 36 | 13 |
| BSD-3-Clause | 13 | 1 |
| BSD-2-Clause | 4 | 0 |
| ISC | 2 | 2 |
| 0BSD (`tslib`) | 1 | 0 |
| MIT or Apache 2.0 | 0 | 3 |
| MPL 2.0 (`lightningcss`) | 0 | 2 |
| LGPL 3.0 or later (`@img/sharp-libvips-*`) | 0 | 1 |
| CC0 1.0 (`@speed-highlight/core`) | 0 | 1 |
| AFL 2.1 or BSD-3-Clause (`json-schema`) | 0 | 1 |

Notes:

- No copyleft code is in the production set (`@img/sharp-libvips` [LGPL] and `lightningcss` [MPL] are build tools of Vite and Wrangler; Erga does not ship them).
- `ai-docs` has no license field. It is not a dependency: it is a folder of
  examples inside the `effect` package (`node_modules/effect/ai-docs`), under
  Effect's MIT license. Erga does not import it, and the build does not bundle it.

To list the licenses again, read the `license` field of each
`node_modules/**/package.json`.
