# Corpus provenance

All inputs are fetched/rendered by `corpus/prepare.mjs` into `corpus/.cache/` (gitignored).
Nothing binary is committed except the project-owned `ui-1080p.html` fixture.

## Summary

| Corpus id | Dimensions | Source | Author | License | File SHA-256 |
|---|---:|---|---|---|---|
| `photo-1920x1080` | 1920×1080 JPG | [Wikimedia Commons: Landscape-nature-sunset-trees (24243909261)](https://commons.wikimedia.org/wiki/File:Landscape-nature-sunset-trees_(24243909261).jpg) | www.Pixel.la Free Stock Photos / vectorbeast | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | `790c964b9fc25ddc91c1bf4f8ca79ed16b5b175f04b0174c1c2c06cc84c09970` |
| `photo-3840x2160` | 3840×2160 JPG | [Wikimedia Commons: Cold-snow-winter-mountain (24243607271)](https://commons.wikimedia.org/wiki/File:Cold-snow-winter-mountain_(24243607271).jpg) | www.Pixel.la Free Stock Photos / Lee Roylland | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | `85abe45d71a6be1d6628c76740dbb2eb17bed0fe4456157c583b6ec8ff626f6e` |
| `ui-1920x1080` | 1920×1080 PNG (alpha) | `ui-1080p.html` in this directory | Project fixture | Project-owned (same license as repo) | fixture HTML `dc1dbeb2fae9879e9fb3278818c7b96a136d3ec9f077cf1fc7864a955bdbe48d`; rendered PNG `f49fe9a627d57d294fe4a55812cd90eaef0fcda7a4181e6413d4a5ef265a64a4` (reference, advisory) |

Fetched: 2026-12-26 from the Wikimedia thumbnail service with a descriptive User-Agent.

## Photo provenance details

### `photo-1920x1080` — natural landscape, sunset through trees

- Original: 4608×2592 (16:9) at `https://upload.wikimedia.org/wikipedia/commons/8/8a/Landscape-nature-sunset-trees_%2824243909261%29.jpg`
- Fetched asset (1920×1080): `https://upload.wikimedia.org/wikipedia/commons/thumb/8/8a/Landscape-nature-sunset-trees_%2824243909261%29.jpg/1920px-Landscape-nature-sunset-trees_%2824243909261%29.jpg`
- Transform: none locally — the Wikimedia thumbnail service produced the exact 1920×1080 16:9 JPEG from the 4608×2592 original.
- License evidence: Wikimedia file page (`LicenseShortName: CC0`, `LicenseUrl: http://creativecommons.org/publicdomain/zero/1.0/deed.en`); the file is in `Category:Unsplash images uploaded from other sites` marked CC0.
- Bytes: 366,397 · SHA-256 above (strict hash verified on every `prepare.mjs` run).

### `photo-3840x2160` — snowy mountain winter landscape

- Original: 3872×2178 (native 16:9 ≥4K) at `https://upload.wikimedia.org/wikipedia/commons/3/31/Cold-snow-winter-mountain_%2824243607271%29.jpg`
- Fetched asset (3840×2160): `https://upload.wikimedia.org/wikipedia/commons/thumb/3/31/Cold-snow-winter-mountain_%2824243607271%29.jpg/3840px-Cold-snow-winter-mountain_%2824243607271%29.jpg`
- Transform: none locally — Wikimedia thumbnail service produced exact 3840×2160 from the native ≥4K original (no upscaling).
- License evidence: Wikimedia file page (`LicenseShortName: CC0`); same CC0 Unsplash import category.
- Bytes: 1,774,685 · SHA-256 above (strict hash verified on every `prepare.mjs` run).

## UI fixture (`ui-1920x1080`)

- Fixture: `ui-1080p.html` (committed; no external assets/fonts; system font stack).
- Render command (`prepare.mjs`): Playwright Chromium `channel: chrome`, viewport 1920×1080, `deviceScaleFactor: 1`, `page.screenshot({ omitBackground: true, type: 'png' })` after `document.fonts.ready`.
- Content: rounded app window with transparent/semi-transparent background (alpha channel, `rgba(248,250,252,0.97)` window + transparent stage), sharp UI text (headings, table, code snippet) and colored badges — aimed at PNG/quantize/resize strengths, not just synthetic gradients.
- Reference render: Chromium 159.0.8154.113 on macOS, 239,350 bytes, SHA-256 `f49fe9a6…` (recorded in `manifest.json`). This hash is **advisory**: system font rasterisation and Chromium builds can change it on other machines; `prepare.mjs` warns rather than fails. Photos are strict.

## Decoded RGBA cache (for benchmark input)

`prepare.mjs` decodes each source with Chromium:

```js
createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0)
canvas.getImageData(0, 0, width, height).data
```

| Corpus id | RGBA bytes | RGBA SHA-256 | Decoder |
|---|---:|---|---|
| `photo-1920x1080` | 8,294,400 | `91991d515950c4785f8c739a0c24d8b8ba42b817f5b4b07d23f11211d7051409` | Chromium 159 createImageBitmap (none/none) + canvas |
| `photo-3840x2160` | 33,177,600 | `9ff364a7883790aaf62ab0a81020991a4fdf218a5500570883a837752cbc80b6` | same |
| `ui-1920x1080` | 8,294,400 | `25d51193a8b9e9d78eba358b941ade1ff26a46b745042c6e55dd16849a5861e0` | same (PNG alpha; 802,546 semi-transparent px) |

`corpus/.cache/*.json` stores the actual hashes from the local run; `corpus/.cache/index.json` records Chrome version and all entries.

## Reproduce

```bash
cd bench/compare
npm ci
node corpus/prepare.mjs        # fetch + verify + render + decode (~3 s)
node corpus/prepare.mjs --force
```

Offline re-runs work once `.cache/` is populated; corpus fetches require network and fail closed on hash mismatch (upstream file changed).
