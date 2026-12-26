# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-26

Phase 3 — pixel ops, colour management (ICC → sRGB), SVG rasterizer and full pipeline
integration.

### Added

- `crates/ops` → `/ops` (pure Rust + moxcms 0.9.3):
  - `crop_rgba`, `trim_rgba` (auto-trim the border matching the top-left pixel or a transparent frame; `tolerance` 0..=255; returns `u32 LE x, y, w, h | pixels`; uniform image → 1×1), `rotate_rgba` (90 / 180 / 270° clockwise), `flip_rgba` (horizontal / vertical).
  - `composite_rgba` (source-over in straight RGBA with per-channel rounding, `opacity` 0..=1, integer offsets; gravity is resolved in TS via `resolveGravity` for the 9 anchor points), `blur_rgba` (separable Gaussian on premultiplied alpha, `sigma` 0..=64, 0 = copy), `sharpen_rgba` (unsharp mask, `sigma` 0.1..=10 default 1, `amount` 0..=10 default 1), `grayscale_rgba` (Rec. 709 luma, alpha preserved).
  - `convert_icc_to_srgb` (moxcms `ColorProfile::new_from_slice` + `create_transform_8bit(Rgba → Rgba)`, alpha copied through, profile 1 byte..4 MiB, unparsable → `DECODE_FAILED`, untransformable → `UNSUPPORTED_OPTION`).
  - TS: `cropRgba`, `trimRgba` (returns `{ rgba, width, height, x, y }`), `rotateRgba`, `flipRgba`, `compositeRgba`, `blurRgba`, `sharpenRgba`, `grayscaleRgba`, `convertIccToSrgb`, `resolveGravity`, `opsCodec(op, options)`, `OPS_SIGNATURES`, `OPS_ENTRIES`, `OPS_DEFAULTS`.
- `crates/svg` → `/svg` (resvg 0.51 + usvg + tiny-skia, `default-features = false`):
  - `rasterize_svg(svg, width, height, fit, background, maxPixels)` → packed `u32 LE width | u32 LE height | RGBA`; fit ids `0` original, `1` contain (letterbox, centred), `2` stretch, `3` cover (crop, centred); a `0`/missing dimension is derived from the SVG aspect ratio; optional `background` RGBA painted under the SVG; `maxPixels` checked on the output canvas **before** the pixmap is allocated; invalid / sizeless SVG → `DECODE_FAILED`.
  - TS: `rasterizeSvg`, `svgCodec`, `SVG_FIT_IDS`, `SVG_DEFAULTS`, `SVG_SIGNATURE`, `resolveSvgFit`, `resolveSvgBackground`.
- Pipeline (`/pipeline`): `fromSvg(svg, options)` lazy source; `/ops` steps as methods — `crop`, `trim`, `rotate`, `flip`, `composite(overlay, options?)`, `blur`, `sharpen`, `grayscale`, `convertIcc` — plus `pipe('crop', options)` / `pipe('blur', …)` names and `{ op, options }` step objects. Ops steps expand a quantized state to RGBA first; a later `quantize` re-quantizes.
- New error code `DECODE_FAILED` (`CodecError::DecodeFailed`, JS `CodecErrorCode`), used for malformed SVG / ICC input.
- Worker descriptors `opsCodec()` (one per operation, `format: 'rgba'`) and `svgCodec()` (`format: 'svg'`, `mimeType: 'image/svg+xml'`); `CodecEntry` gains `crop_rgba`, `trim_rgba`, `rotate_rgba`, `flip_rgba`, `composite_rgba`, `blur_rgba`, `sharpen_rgba`, `grayscale_rgba`, `convert_icc_to_srgb`, `rasterize_svg`; `CodecFormat` gains `'svg'`.
- Package exports `./ops` and `./svg` (ESM + `.d.ts`), keywords `svg`, `resvg`, `crop`, `blur`, `sharpen`, `composite`, `icc`, `cms`, `watermark`.
- Tests: 14 ops + 9 SVG Rust unit tests (69 workspace tests; `cargo test --workspace` reports 82 with the vendored exoquant), 86 Node tests (ops geometry / blending / filters / ICC / descriptors / guards, SVG fit modes / background / errors, pipeline `fromSvg` → resize → composite → sharpen → PNG·JPEG·AVIF, quantize → ops → quantize), 11 Playwright browser tests in Chromium, Firefox and WebKit (SVG → resize → composite → sharpen → PNG/AVIF/JPEG decoded with `createImageBitmap`; ops + svg subpaths in the page).
- Benchmarks: `ops blur sigma 4`, `ops sharpen sigma 1 amount 1` and `svg rasterize (original size)` rows for 1280×720 and 1920×1080.
- Size budget gate: `ops ≤ 170 kB`, `svg ≤ 460 kB` brotli.
- Fixture `tests/fixtures/srgb.icc` — a 616-byte sRGB profile (moxcms `ColorProfile::new_srgb().encode()`) used by the ICC tests.

### Changed

- Workspace version 0.3.0; `rust-version = "1.89"` (resvg/usvg 0.51 and moxcms 0.9 require it); `image-codecs-common` pin 0.3.0 in every member crate.
- `pipeline.pipe()` accepts the ops step names; ops whose options are optional (`trim`, `flip`, `sharpen`, `grayscale`) default to `{}`, while `crop`/`rotate`/`blur`/`composite`/`icc` still require an options object.
- `CodecEncoder` stays `CodecEncoder<TOptions, TImage>`; no signature changes to existing codecs.

### Measured sizes (local, macOS arm64 — CI re-measures)

| Artifact | wasm kB | brotli kB | Budget |
| -------- | ------: | --------: | -----: |
| `ops_bg.wasm` | 266.4 | 104.6 | 170 |
| `svg_bg.wasm` | 753.6 | 248.3 | 460 |

Unchanged by this release: `avif` 957.0 / 267.6, `png` 154.5 / 67.3, `jpeg` 46.7 / 18.2, `resize` 68.5 / 25.0, `quantize` 78.0 / 26.8 (rotated by a few tenths across local runs). npm pack: **40 files, 993 kB tarball, 2.6 MB unpacked** (was 32 files / 541 kB / 1.5 MB in 0.2.0).

### Notes

- `resvg` is built with `default-features = false`: no text layout (`harfrust`/`skrifa`/`fontdb`), no embedded raster image decoders (GIF/WebP/JPEG), no gzip `.svgz`. Shapes, paths, gradients, patterns, clip paths, masks and filters are rendered; the SVG artifact stays ~250 kB brotli.
- `moxcms` uses only its `lut` feature; profiles are capped at 4 MiB before parsing, and alpha is not touched by colour conversion.
- Unbounded options stay bounded on untrusted input: `blur` sigma clamps to 64 (radius ≤ 192 px), `sharpen` sigma to 10 / amount to 10, `crop` rectangle must be inside the image, ICC profile ≤ 4 MiB, SVG output canvas behind `maxPixels`.
- Everything new is deterministic (no hash iteration order, no randomness; SVG/ICC/blur outputs verified byte-identical across calls in unit tests).

## [0.2.0] - 2026-12-26

Phase 2 — Squoosh parity: lossy 8-bit palette PNG, a pure-TS pipeline, and worker descriptors for
the new steps.

### Added

- `crates/quantize` → `/quantize` (exoquant 0.2, MIT, vendored with a deterministic BTreeMap histogram): `quantize_rgba(rgba, width, height, maxColors, dither, maxPixels)` — 4-channel K-Means (alpha is quantized too), ordered / Floyd–Steinberg / no dither, palette compaction (unused and duplicate entries dropped), exact-palette fast path (≤ `colors` distinct RGBA values → lossless, no K-Means). Returns packed `u32 LE count | indices | RGBA palette`; `maxPixels` guard via `validate_rgba`.
- `crates/png`: `encode_png_indexed(indices, palette, width, height, level, maxPixels)` — indexed-colour PNG (color type 3) with bit depth 1/2/4/8 chosen from the palette size, `PLTE`, trimmed `tRNS` (omitted when opaque), trailing unused palette entries trimmed, same adaptive-filter + miniz/zopfli pipeline. Adversarial inputs rejected: wrong `indices`/`palette` length, empty or > 256-entry palette, out-of-range index, zero/overflowing dimensions.
- Subpath `@gkzlabs/image-codecs/quantize`: `quantizeRgba()`, `quantizeCodec()`, `dequantizeRgba()`, `unpackQuantized()`, `QUANTIZE_DEFAULTS`, `QUANTIZE_DITHER_IDS`, `QUANTIZE_SIGNATURE`.
- Subpath `@gkzlabs/image-codecs/pipeline` (pure TypeScript, **0 WASM**, no static codec imports): `fromRgba(image).pipe(step).encode(encoder)` with `resize()` / `quantize()` steps, `pipe('resize' | 'quantize', options)`, custom function steps, `toRgba()`, `toIndexed()`, `steps`. `encode()` targets: `'png'` (default; indexed PNG for a quantized pipeline), `'jpeg'`, `'avif'` (expands the palette back to RGBA in pure TS), encoder instances, and `WorkerCodecDescriptor`s. One decoded buffer between steps — no intermediate encode/decode.
- `/png`: `encodePngIndexed()` and indexed input for `encodePng()`; `encodePng(rgba, { colors, dither, quantizeWasm, quantizeGlueUrl })` palette mode (quantizes via a dynamic import of `/quantize`, then writes the indexed PNG); `pngCodec({ indexed: true })` descriptor targeting `encode_png_indexed`; `PNG_INDEXED_SIGNATURE`, `PNG_PALETTE_DEFAULT_COLORS`; `quantizeCodec()` descriptor for `quantize_rgba`.
- Worker contract additions: `CodecEntry` gains `quantize_rgba` and `encode_png_indexed`; `CodecFormat` gains `quantize`.
- Indexed PNG inputs: `{ indices, palette, width, height }` accepted by `encodePng()`, validations map to `BUFFER_LENGTH_MISMATCH` / `UNSUPPORTED_OPTION`.
- Tests: 46 Rust unit tests in the workspace crates — quantize quality/transparency/overflow/determinism, indexed PNG bit depths/`tRNS`/errors (the vendored exoquant adds its own 1 unit + 12 doc tests, so `cargo test --workspace` reports 59) — plus 67 Node tests (quantizer, indexed PNG, palette mode, pipeline, worker-style descriptor drive, security guardrails for quantize + indexed PNG), and 9 Playwright browser tests (lossy PNG is clearly smaller than 32-bit PNG, tRNS transparency through the browser decoder, pipeline resize → quantize → encode) in Chromium, Firefox and WebKit.
- Benchmarks: quantize, indexed PNG and end-to-end `encodePng({ colors: 256 })` rows in `BENCHMARKS.md` / README.
- Size budget gate: `quantize ≤ 65 kB` brotli (measured 26.8 kB on the CI runner).
- Package exports `./quantize` and `./pipeline` (ESM + `.d.ts`), keywords `quantize`, `palette`, `pngquant`, `pipeline`.

### Changed

- Workspace version 0.2.0 (`image-codecs-common` pin 0.2.0 in every member crate); `CodecEncoder<TOptions, TImage = RgbaImageInput>` gained a second type parameter so `PngEncoder.encode()` accepts indexed input.
- `createPngEncoder()` returns `PngEncoder` (indexed input accepted); `pngCodec()` accepts `PngCodecOptions` (`indexed`, `colors` ignored for descriptors).
- Quantizer output is deterministic (vendored exoquant patch) and snaps fully-opaque images to `a = 255` so they never get a stray `tRNS`.
- CI runs the same gates; `cargo deny check` covers the vendored exoquant (MIT, path dependency).

### Measured sizes (brotli q11, GitHub Actions ubuntu runner)

| codec    | wasm     | brotli  | budget  |
| -------- | -------: | ------: | ------: |
| avif     | 957.0 kB | 267.1 kB | 650 kB |
| png      | 154.7 kB |  67.4 kB | 140 kB |
| jpeg     |  46.8 kB |  18.3 kB |  95 kB |
| resize   |  68.7 kB |  25.1 kB | 110 kB |
| quantize |  78.1 kB |  26.8 kB |  65 kB |

### Notes

- `exoquant` is vendored (`crates/quantize/vendor/exoquant`, MIT) because upstream's `Histogram` iterates a `HashMap`: identical input could produce a different palette ~1 in 30 runs. The vendored copy swaps it for a `BTreeMap`; `quantize_rgba` is now byte-for-byte reproducible (unit test + Node determinism check).
- Palette quantization uses `exoquant` (MIT). `imagequant` (GPLv3) remains banned in `deny.toml`.
- Lossy PNG is 256-colour indexed (8-bit palette), not the optional lossless palette reduction some tools do — pass the same image through `quantizeRgba()` with a generous `colors` to get an exact palette for images that fit.

## [0.1.0] - 2026-12-26

Phase 1 — core encoders + high-quality resize.

### Added

- Cargo workspace with 5 crates: `common`, `avif`, `png`, `jpeg`, `resize`; `opt-level = "z"`, LTO, `codegen-units = 1`, `panic = "abort"`, `strip = true`, `target-feature=+simd128`.
- `crates/common`: `validate_dimensions` / `validate_rgba` with a `maxPixels` guard (default 50 000 000) and overflow-safe length checks.
- `crates/avif`: `ravif` 0.13 (default features off), 8-bit AV1 output, quality 1..100, speed 1..10.
- `crates/png`: pure Rust PNG encoder — lossless color-type reduction, adaptive filters, `miniz_oxide` (level 0..1) / `zopfli` (level 2..6); safe chunk set only (`IHDR`, `sRGB`, `IDAT`, `IEND`). Default `level` is 1 (fast miniz; zopfli is opt-in via `level: 2..6`).
- `crates/jpeg`: `jpeg-encoder` 0.7 with progressive scan, optimized Huffman tables, 4:4:4 / 4:2:0.
- `crates/resize`: `fast_image_resize` 6.2 SIMD128 (`only_u8x4`) for Lanczos3/Mitchell/Bilinear + in-tree f32 linear-light pipeline (`linear.rs`).
- TypeScript subpath exports: `.`, `./avif`, `./png`, `./jpeg`, `./resize` (ESM + `.d.ts`), `sideEffects: false`.
- Universal WASM loader (`string | URL | Response | BufferSource | WebAssembly.Module`), per-glue caching with **in-flight dedupe** (one shared promise per glue URL), dynamic import only on first encode; a failed init is evicted so a retry can succeed.
- Standalone functions (`encodeAvif`, `encodePng`, `encodeJpeg`, `resizeRgba`), encoder factories, worker codec descriptors (`avifCodec`, `pngCodec`, `jpegCodec`, `lanczos3Codec`), lazy `createCodecs()` registry, typed `CodecError`.
- Input validation in JS (`INVALID_DIMENSIONS` for NaN / negative / fractional / out-of-range dimensions) on top of the Rust `maxPixels` guard.
- Tests: 31 Rust unit tests, 43 Node/Vitest tests (BufferSource loading, magic bytes, lossless PNG round-trip, error codes, descriptor contract, loader dedupe + zero-copy views, security guardrails for every codec), 6 Playwright browser tests run in Chromium, Firefox and WebKit (CSP `'wasm-unsafe-eval'` only, Web Worker with shared `WebAssembly.Module`).
- Benchmarks: `npm run bench` → `BENCHMARKS.md` (median encode/resize time + output size at 1280×720 and 1920×1080).
- Gates: `wasm-opt -Oz` post-pass with a `WebAssembly.validate` check, brotli size budgets (`avif ≤ 650 kB`, `png ≤ 140 kB`, `jpeg ≤ 95 kB`, `resize ≤ 110 kB`), `publint`, `attw --profile esm-only`.
- Supply chain: `cargo deny check` (`deny.toml` — RustSec advisories, permissive-license allowlist, GPL/AGPL excluded, `imagequant` banned, no wildcard dependencies, crates.io only) and `npm audit --omit=dev --audit-level=high` in CI; explicit dependency versions in every member crate.
- Governance: `CHANGELOG.md`, `SECURITY.md` (security model + reporting to gkz.labs@gmail.com), `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `.github/dependabot.yml` (cargo, npm, github-actions), issue templates (bug + feature), repo description and topics.
- CI (`ci.yml`: Rust fmt/tests/deny, WASM build + Node + package gates, Playwright Chromium/Firefox/WebKit, Node 24, `actions/*@v7/v8`, top-level `permissions: contents: read`) and release (`release.yml`, npm provenance via OIDC, `contents: write` + `id-token: write`).

### Measured sizes (brotli q11, GitHub Actions ubuntu runner)

| codec  | wasm     | brotli  | budget  |
| ------ | -------: | ------: | ------: |
| avif   | 957.0 kB | 267.1 kB | 650 kB |
| png    | 150.2 kB |  65.8 kB | 140 kB |
| jpeg   |  46.8 kB |  18.3 kB |  95 kB |
| resize |  68.7 kB |  25.1 kB | 110 kB |

### Notes

- `oxipng` was replaced by an in-tree pure Rust PNG pipeline: `oxipng` → `libdeflater` → `libdeflate-sys` compiles C with `cc`, which cannot target `wasm32-unknown-unknown` without a wasm C toolchain. Lossless palette reduction is deferred to Phase 2 (`exoquant`).
- `fast_image_resize`'s `F32x4` pixel type was avoided (it triples the artifact to ~266 kB brotli); linear light is implemented in `crates/resize/src/linear.rs`.
- `wasm-opt -all` (binaryen 134) produces a module `WebAssembly.validate` rejects; the build enables post-MVP features explicitly and fails if validation does not pass.

[Unreleased]: https://github.com/gkzlabs/image-codecs/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.3.0
[0.2.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.2.0
[0.1.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.1.0
