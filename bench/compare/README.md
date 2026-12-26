# Comparative benchmark harness — `@gkzlabs/image-codecs` vs `@jsquash/*` vs Canvas2D

Isolated, private harness used for the `v1.0.0` comparative report (`bench/COMPARISON.md`).
Nothing in this directory is published to npm; `@jsquash/*` and Playwright live in this
directory’s own `package.json` / `package-lock.json` so the main package stays 0-dependency.

## Status — Phase 1 (scaffold + corpus + smoke) complete

- [x] `package.json` pinned (`@jsquash/avif 2.1.1`, `jpeg 1.6.0`, `png 3.1.1`, `oxipng 2.3.0`,
      `resize 2.1.1`, `playwright-core 1.66.1`) + own lockfile; audit 0 vulns
- [x] Corpus provenance: two CC0 Wikimedia photos fetched + SHA-256 verified (`manifest.json`,
      `corpus/MANIFEST.md`); committed `ui-1080p.html` fixture rendered via Playwright; raw RGBA
      cache gitignored
- [x] Smoke matrix passes in Node subprocess (`/usr/bin/time -l` peak RSS) and Playwright Chromium
      (COOP/COEP, `Canvas2D`/`OffscreenCanvas` `putImageData` + `convertToBlob`)
- [x] Quality: PSNR + SSIM on RGB with one shared decoder (Node: jsquash decoders; browser:
      Chromium `createImageBitmap`); identical pixels → PSNR ∞ / SSIM 1
- [x] Bundle size closure (`.js` glue + `.wasm` + transitive deps) with gzip(9) + brotli(11)
- [x] Cold start split: import → fetch/read → compile → instantiate → first encode
- [x] Capability-only rows: `/quantize` + `/png`, linear-light resize (no direct competitors)
- [ ] Phase 2 (after user sign-off): full 1080p/4K/UI protocol, matched-SSIM tuning, p50/p95
      across rounds, browser network-byte bundle check, WebGPU 4K on real hardware

## Quick start

Prerequisites: Node ≥ 18, root package built (`npm run build` at repo root), system Google Chrome
(or `PW_CHANNEL=chrome`), network access for the one-time corpus download.

```bash
cd bench/compare
npm ci
node corpus/prepare.mjs     # fetch CC0 photos (sha256) + render UI + decode RGBA (~3 s)
node smoke.mjs              # full smoke matrix (~35 s) → results/smoke.json (gitignored)
node report.mjs --smoke     # preview report → results/COMPARISON-preview.md (gitignored)
```

Individual runners:

```bash
node run-node.mjs --smoke      # → results/smoke-node.json
node run-browser.mjs           # → results/smoke-browser.json
node bundle-size.mjs           # static closure table
node corpus/prepare.mjs --force
```

## Layout

```
bench/compare/
├── package.json / package-lock.json   # private, pinned comparator deps
├── corpus/
│   ├── manifest.json                  # URL, license, sha256, bytes, dimensions, reference hashes
│   ├── MANIFEST.md                    # human provenance + decode/cache method
│   ├── ui-1080p.html                  # 1920×1080 UI fixture (text + alpha), committed
│   └── prepare.mjs                    # fetch + verify + render + decode RGBA cache
├── quality.mjs                        # RGB PSNR + SSIM (11×11 Gaussian σ=1.5)
├── bundle-size.mjs                    # import/URL closure + gzip/brotli measure
├── worker-child.mjs                   # single-candidate isolated Node process
├── run-node.mjs                       # Node smoke matrix, /usr/bin/time -l peak RSS
├── run-browser.mjs                    # Chromium matrix incl. Canvas2D, COOP/COEP, CDP heap
├── smoke.mjs                          # assertions + results/smoke.json
├── report.mjs                         # COMPARISON.md generator (preview now, full in Phase 2)
└── results/                           # gitignored (smoke JSON, preview reports)
```

## Measurement decisions (locked in Phase 1)

- **Memory:** Node peak RSS from `/usr/bin/time -l` per isolated subprocess (includes Node + WASM);
  `@jsquash/*` do not export `WebAssembly.Memory`, so WASM linear memory is reported for
  `@gkzlabs/image-codecs` only in Phase 2 and never compared head-to-head. Browser records CDP
  `JSHeapUsedSize` delta (Canvas2D GPU/Skia backing store excluded, noted in report);
  `performance.measureUserAgentSpecificMemory()` is verified working under COOP/COEP but is slow
  (forces GC — seconds), so it runs selectively.
- **Canvas2D timing:** `putImageData` is timed separately and included in the total alongside
  `convertToBlob`; resize includes `drawImage` + `getImageData`.
- **Quality parity:** RGB-only metrics (alpha ignored; lossy codecs flatten alpha). Every output
  is decoded with one decoder per environment (jsquash decoders in Node, Chromium
  `createImageBitmap` in browser). PNG lossless must be PSNR ∞ / SSIM 1. Phase 2 matches lossy
  settings by SSIM rather than trusting equal numeric quality values.
- **Cold start:** fresh Node subprocess per candidate; fresh browser context + page with network
  cache disabled. Import, wasm fetch/read, compile, instantiate and first encode are timed
  separately (`jsquash-avif` in an isolated page auto-selects its MT build and compiles inside
  `init()`, so its fetch/compile is folded into init — documented in output).
- **Bundle size:** static closure of shipped `.js` + `.wasm` + transitive runtime deps, compressed
  per file with gzip(9) and brotli(11); skipped dynamic branches and unused wasm assets are listed
  per entry (e.g. jsquash AVIF MT build, oxipng parallel build, resize hqx/magic-kernel wasm).
  Phase 2 additionally records real browser network transfer bytes.
- **Corpus provenance:** photos are strictly SHA-256 verified (fail closed if upstream changes);
  UI PNG hash is advisory across OS fonts/Chromium builds. Raw RGBA is produced by Chromium
  `createImageBitmap({ colorSpaceConversion: 'none', premultiplyAlpha: 'none' })` and cached.
- **Isolation:** `results/`, `corpus/.cache/`, `node_modules/` are gitignored; root package
  dependencies are untouched.

## Smoke matrix (480×270 deterministic crop of `photo-1920x1080`)

Node: `gkzlabs` avif/jpeg/png-l1/png-l2/resize + `jsquash` avif/jpeg/png/png+oxipng/resize
+ capability rows `gkzlabs-png-quantize`, `gkzlabs-resize-linear`.
Browser: adds `canvas-jpeg`, `canvas-png`, `canvas-resize`.
See `results/smoke.json` after running; **168 checks** enforce API success, quality metric presence,
lossless exactness (including RGBA/alpha byte-identical PNG output on a 480×270 crop of the UI
fixture for `@gkzlabs`, `@jsquash/png` and `@jsquash/png + oxipng`), memory instrumentation,
bundle closure, and capability-only tagging.

Corpus fetch retries HTTP 429/5xx and network errors with exponential backoff (4 attempts, 90 s
timeout) and still fails closed on any SHA-256 mismatch. `bundle-size.mjs` also records the
`@jsquash/avif` MT closure (`alternates.mt-browser`, used when a page is crossOriginIsolated)
separately from the ST closure counted in the main table.
