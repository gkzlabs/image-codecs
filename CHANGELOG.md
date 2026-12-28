# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.0] - 2026-12-28

### Added

- **Optional `precompile: true`** on `createCompressionCodecs()` — compiles enabled encoder WASM modules in parallel during creation and attaches the shared `WebAssembly.Module` to each worker descriptor, removing the first-encode compile pause; failures fall back to lazy compile.
- **Encoder presets** on `@gkzlabs/image-codecs/image-compression`: `createCompressionCodecs({ preset })` (enabled encoder modules load in parallel at creation; AVIF `speed` dominates time, so keep quality ~0.80–0.90 for the best speed/quality point)
  with `'fast'` (measured JPEG fast preset: 16 ms / SSIM 0.9683 vs `@jsquash/jpeg` 124 ms / SSIM 0.9646 on the demo 1376×768 photo) (AVIF speed 10, PNG level 0, baseline 4:2:0 JPEG — fastest, ignores size),
  `'balanced'` (defaults) and `'small'` (AVIF speed 1, PNG zopfli level 6, baseline 4:2:0 JPEG —
  smallest, ignores time). Per-format options override the preset; `COMPRESSION_PRESET_DEFAULTS`
  exports the exact values. Encode-time `quality` remains caller-controlled.


## [1.1.0] - 2026-12-28

### Added

- **`@gkzlabs/image-codecs/image-compression`** — adapter for `@gkzlabs/image-compression`:
  - `createCompressionCodecs(options)` builds neutral encoder codecs (AVIF/PNG/JPEG) with data-only worker descriptors, optional WebGPU accelerator, and `dispose()` / `Symbol.dispose`.
  - `createHeicDecoder({ engine, loader })` returns an `ImageDecoderCodec` for `heic2any` or `libheif-js`.
  - HEIC is native-first: `createCompressionCodecs({ heic })` probes `ImageDecoder.isTypeSupported('image/heic')` and skips the adapter when native support exists; `force: true` overrides.
- **Bundler-safe loader subpaths** — `./heic-heic2any` (`loadHeic2Any`, literal `import('heic2any')`) and `./heic-libheif` (`loadLibheif`, literal `import('libheif-js/wasm-bundle')`); optional peers `heic2any` / `libheif-js` are declared optional and never imported by the main adapter entry.
- Zero runtime dependencies; `@gkzlabs/image-compression` is a devDependency only for compile-time type-drift assertions (never a `dependencies` or `peerDependencies` entry).

## [1.0.0] - 2026-12-27

First stable release — public API, error codes and deterministic outputs are frozen under
Semantic Versioning (see README "Stability & SemVer Policy").

### Highlights

- **9 subpaths, zero runtime dependencies:** `.` (barrel + `createCodecs`), `/avif`, `/png`,
  `/jpeg`, `/resize`, `/quantize`, `/ops` (crop, trim, rotate, flip, composite, blur, sharpen,
  grayscale, ICC→sRGB), `/svg` (resvg 0.51), `/pipeline` (pure TS lazy pipeline) and `/webgpu`
  (opt-in hardware accelerator with automatic WASM fallback); MIT-licensed pure Rust compiled to
  WASM SIMD128 (`wasm32-unknown-unknown`, `unsafe` only in SIMD128 blocks with `SAFETY` comments,
  `cargo deny check` clean, 0 runtime npm deps).
- **Hardening B1–B3:** strict `GuardOptions` validation (`INVALID_OPTION` for `0`/fractional/
  negative/`NaN`), `maxPixels` (50M), `maxDimension` (65,535/side) and `maxMemoryBytes` (256 MiB)
  pre-flight guards mirrored in JS and Rust with `INVALID_DIMENSIONS` / `TOO_MANY_PIXELS` /
  `MEMORY_BUDGET_EXCEEDED`; flat CSR tap tables in linear-light resize with fallible allocation
  (v0.7.0); all 16 snapshot hashes bit-identical to v0.6.1.
- **v0.6.x → v1.0.0 performance/memory work:** streaming PNG level 1 (`flate2` + `zlib-rs`) and
  RGBA borrow (`Cow`) — 25.6 MB peak at 1080p; quantizer SIMD128 histogram/LUT builder + fixed-
  point Floyd–Steinberg (MAE 256 colours = 3.01); ops blur/sharpen SIMD128 + 3-pass box blur for
  σ ≥ 8; linear-light resize ring buffer (11.9 MB peak) and CSR table; per-crate wasm-opt tuning
  (`-O3` for avif/ops/svg); `init(source?)` on every WASM subpath (accepts `WebAssembly.Module`,
  idempotent + concurrency-safe) and `./wasm/*` exports for WorkerPool module sharing.
- **v1.0.0 API freeze:** root barrel exports `DEFAULT_MAX_DIMENSION` / `DEFAULT_MAX_MEMORY_BYTES`
  and the `GuardOptions` alias; runtime export surface locked in
  `tests/fixtures/api-runtime-v1.0.json`; deterministic output contract locked in
  `tests/fixtures/golden-hashes-v1.0.json` (24 SHA-256 hashes across AVIF, JPEG, PNG levels/
  indexed, resize sRGB/linear-light, quantize, ops, SVG, pipeline).
- **Comparative benchmarks:** `bench/COMPARISON.md` against `@jsquash/*` 2.x/3.x and Browser
  Canvas2D on a provenance-verified CC0 1080p photo (matched SSIM 0.95; isolated subprocess peak
  RSS; shared decoders; bundle closure + cold start). Highlights: AVIF `@gkzlabs` 271.9 kB
  Brotli vs 835.0 kB, 142.3 vs 198.1 MB Peak RSS, 0 runtime deps (slower); JPEG 44.3 vs 193.1 ms
  Node, Canvas 10.6 ms; PNG l1 122.5 ms vs oxipng l2 1610.5 ms (smaller output at l1 than
  `@jsquash/png`); resize 24.0 vs 61.5 ms; 0 runtime deps throughout. README Summary tables +
  full methodology in `bench/COMPARISON.md`.
- **SLSA provenance & Trusted Publishing:** release workflow publishes to npm via OIDC Trusted
  Publishing with provenance attestations (SLSA v1 + npm publish attestations) and creates a
  GitHub Release (`release.yml`).

### Migration notes

From **0.6.0** (and earlier 0.6.x) → **1.0.0** (0.6.1 already included the B1 strict `maxPixels` validation):
- `maxPixels` default remains 50,000,000, and invalid values (`0`, `0.5`, negatives, `NaN`,
  `Infinity`) now throw `INVALID_OPTION` instead of silently falling back (B1).
- New guards are active by default: `maxDimension: 65_535` rejects any side > 65,535 px with
  `INVALID_DIMENSIONS` (including extreme aspect strips previously allowed under `maxPixels`);
  `maxMemoryBytes: 256 MiB` rejects operations whose estimated peak exceeds 256 MiB with
  `MEMORY_BUDGET_EXCEEDED`. Every 1080p operation fits the default. **4K AVIF** (estimate
  348.6 MB) and **4K PNG level 2–6** (647.2 MB) need an explicit raised `maxMemoryBytes`, e.g.
  `{ maxMemoryBytes: 512 * 1024 * 1024 }` / `{ maxMemoryBytes: 1024 * 1024 * 1024 }`.
- JPEG dimensions > 65,535 now report `INVALID_DIMENSIONS` under the default `maxDimension`;
  raising `maxDimension` still ends in `UNSUPPORTED_OPTION` (encoder u16 limit).
- `WorkerCodecDescriptor.signature`/`options` gained `maxDimension` and `maxMemoryBytes` after
  `maxPixels`; use `@gkzlabs/image-compression` v2.1.0+ (the legacy 3-arg
  `check_dimensions(width, height, maxPixels)` export is unchanged).
- `init(source?)` is available on every WASM subpath; `./wasm/*` and `./dist/wasm/*` exports are
  available for sharing compiled modules.

From **0.7.0** → **1.0.0**: no runtime behaviour change — same guards, defaults and output hashes.
Added `GuardOptions` type alias, root-barrel limit constants, API/golden-hash test locks, formal
SemVer policy, and comparative benchmark documentation.

### Tests & gates

- Rust: **95 tests** (82 workspace unit + 1 vendored exoquant + 12 doctests) pass; `cargo fmt
  --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo deny check` pass.
- Node: **108 Vitest tests** (`tests/node.spec.ts`, `tests/init.spec.ts`,
  `tests/determinism.spec.ts`, `tests/api-surface.spec.ts`); typecheck/typecheck:test pass.
- Browser: Playwright 11/11 tests × Chromium/Firefox/WebKit + WebGPU 3/3 × 3 engines.
- Package/Size: all `.wasm` under brotli budgets; `publint` + `attw --profile esm-only` green;
  `npm audit` 0 vulnerabilities.

## [0.7.0] - 2026-12-26

Hardening pass (B2 + B3) before locking the v1.0 API — same `0.6.x` contract, no runtime deps,
bit-identical output.

### Added

- **`maxDimension` (default 65 535 px per side)** on every codec / op / resize / SVG options
  object. Rejects extreme-aspect strips (e.g. `100_000×1`) with
  `CodecError('INVALID_DIMENSIONS', '… exceeds maxDimension of 65535 pixels')` before any
  allocation. Validated like `maxPixels` from B1 (`undefined` = default; `0`, `0.5`, negatives,
  `NaN`, `Infinity` → `INVALID_OPTION`).
- **`maxMemoryBytes` (default 256 MiB = 268 435 456 bytes)** + new error code
  **`MEMORY_BUDGET_EXCEEDED`**. Each operation estimates its peak WASM memory and rejects before
  pixels are copied into WASM (JS pre-flight, ≈0.2 ms for 12M px) and again in Rust before
  allocating:
  | Op | Estimate |
  | --- | --- |
  | `/avif` | `px * 40 + 16 MiB` |
  | `/png` level 0–1 / level 2–6 (`zopfli`) / indexed | `px * 16 + 4 MiB` / `px * 76 + 16 MiB` / `px * 16 + 4 MiB` |
  | `/resize` sRGB / linear light | `(src+dst) * 8 + 4 MiB` / `(src+dst) * 16 + tap_bytes + 4 MiB` |
  | `/quantize` | `px * 10 + 4 MiB` |
  | `/jpeg` | `px * 16 + 4 MiB` |
  | `/ops` blur/sharpen · simple ops · composite · ICC | `px * 28 + 4 MiB` · `px * 16 + 4 MiB` · `(base+overlay) * 16 + 4 MiB` · `px * 20 + 4 MiB` |
  | `/svg` | `dst_px * 10 + 4 MiB` |
  - `1×1 → 65,535×1` linear resize now stays at ~4.4 MB peak WASM growth (default cap);
    `100_000×1` is rejected up front; a 12M px PNG level 2 encode is rejected with
    `MEMORY_BUDGET_EXCEEDED` in ≈0.2 ms instead of reaching a WASM OOM trap.
  - `WorkerCodecDescriptor.options` includes `maxDimension` / `maxMemoryBytes` and
    `signature` lists them, so `@gkzlabs/image-compression` v2.1.0 workers pass them to the entry;
    the legacy 3-argument `check_dimensions(width, height, maxPixels)` guard is unchanged.
  - `crates/common`: `DEFAULT_MAX_DIMENSION`, `DEFAULT_MAX_MEMORY_BYTES`, `guard_dimensions`,
    `guard_rgba`, `guard_memory_budget` and all estimate helpers (unit-tested; 1080p stays
    inside default every estimate).

### Changed

- **B2 — flat CSR tap table in `crates/resize/src/linear.rs`**: `Vec<Taps>` (one `Vec<f32>` per
  destination pixel, 1M+ allocations on extreme aspect) replaced by
  `TapTable { starts: Vec<u32>, offsets: Vec<u32>, weights: Vec<f32> }` — 3 allocations per axis,
  all via `try_reserve_exact` (fallible → `MEMORY_BUDGET_EXCEEDED`, never abort), including the
  ring / row / accumulator / output buffers. Weight arithmetic and tap order are unchanged:
  **all 16 snapshot hashes (PNG/AVIF/resize linear across kernels, scales, opaque+alpha) are
  identical to v0.6.1**. Measured: `1×1 → 65,535×1` 13 ms / 4.4 MB; `1×1 → 1,000,000×1`
  (with `maxDimension: 1_000_000`) 94 ms / 52.8 MB peak vs v0.6.1's 243 ms / 71.5 MB (the
  remaining ~32 MB is the two 1M-wide f32 rows: ring + accumulator).
- **Rust entry points** for all seven WASM modules take two extra args
  (`max_dimension`, `max_memory_bytes`) after `max_pixels`; existing `*_native` Rust functions
  keep their signatures. JS wrappers gained identical pure pre-flight checks (`guardDimensions`,
  `guardMemoryBudget`, `guardOpLimits` + estimate helpers in `src/utils.ts`).
- **Docs**: README limits section (table + estimates + examples), error table
  (`MEMORY_BUDGET_EXCEEDED`, `maxDimension`), roadmap 3.6; SECURITY pre-allocation-limits model.

### Fixed

- Root barrel `src/index.ts` now also exports `DEFAULT_MAX_DIMENSION` (65 535) and
  `DEFAULT_MAX_MEMORY_BYTES` (256 MiB), matching `DEFAULT_MAX_PIXELS` and the `*_DEFAULTS`
  objects of every codec/op subpath.
- Docs: corrected README analytics (`npm pack --dry-run` 2.81 MB / 1,065 kB tarball, wasm
  18.6–270.9 kB), updated Rust test counts (95), documented that 4K AVIF (~349 MB) and 4K PNG
  level 2–6 (~647 MB) exceed the 256 MiB default and need an explicit `maxMemoryBytes`, and
  clarified the JPEG >65 535 error (`INVALID_DIMENSIONS` by default, `UNSUPPORTED_OPTION` when
  `maxDimension` is raised).
- Pipeline tests cover guard forwarding (`maxDimension` / `maxMemoryBytes` through resize and
  encode steps) and exact-budget acceptance (estimate allowed, one byte below rejected).
- Rust hygiene from a clippy sweep (no output change — all 16 snapshot hashes identical): PNG
  filter-row head uses `copy_from_slice`, zopfli options use struct update, needless borrows /
  redundant `vec!` / test expressions removed. Remaining clippy suggestions are the Rust 1.101
  `chunks_exact`→`as_chunks` style in latency-sensitive SIMD loops, left untouched for MSRV 1.89.

### Tests

- Rust: guard tests in every crate (avif, jpeg, png ×2, resize, quantize, ops, svg, common) +
  CSR layout/bound and 65,535-wide strip tests in `resize/linear.rs`.
- Node (`tests/node.spec.ts`, now **104 tests**): root-barrel exports of `DEFAULT_MAX_DIMENSION`/`DEFAULT_MAX_MEMORY_BYTES`, exact memory-estimate boundary (accepted at estimate, rejected at estimate−1), pipeline guard forwarding, JPEG >65 535 error mapping; `maxDimension`/`maxMemoryBytes` invalid values
  → `INVALID_OPTION` across 6 codecs; `100_000×1` strips → `INVALID_DIMENSIONS` (+ override
  works); 12M px PNG level 2 → `MEMORY_BUDGET_EXCEEDED` in <50 ms (≈0.2 ms measured) and budget
  override honoured; B2 `1×1 → 65,535×1` (<8 MB WASM growth) and `1×1 → 1,000,000×1` override
  (<64 MB growth, <2 s).

## [0.6.2] - 2026-12-26

WorkerPool / `WorkerCodecDescriptor` support for `@gkzlabs/image-compression` v2.1.0 (patch,
non-breaking for existing callers; no WASM binary changes).

### Added

- **`init(source?)` on every WASM subpath** (`/avif`, `/png`, `/jpeg`, `/resize`, `/quantize`,
  `/ops`, `/svg`) — optional pre-initialiser returning `Promise<void>`. Accepts a pre-compiled
  `WebAssembly.Module` (compile once, share across workers), a URL / string / `Response` /
  `BufferSource`, or nothing for the bundled binary. Idempotent and concurrency-safe: the first
  call starts loading; concurrent and later calls reuse the same load promise/instance (no
  re-instantiation, no extra WASM memory). `encode*()` / `resizeRgba()` keep lazy auto-init and
  the `{ wasm, glueUrl }` overrides unchanged.
- **Package exports for the WASM assets** — `"./wasm/*": "./dist/wasm/*"` (plus
  `"./dist/wasm/*": "./dist/wasm/*"` alias for existing docs/imports), so
  `import.meta.resolve('@gkzlabs/image-codecs/wasm/avif/avif_bg.wasm')` and the glue
  `…/wasm/avif/avif.js` resolve instead of throwing `ERR_PACKAGE_PATH_NOT_EXPORTED` in Node ESM,
  Vite, and webpack 5.
- Verified all seven wasm-bindgen glue modules (`dist/wasm/<codec>/<codec>.js`) and every
  `dist/*.js` entry have no top-level `window` / `document` references, so
  `await import(/* @vite-ignore */ descriptor.glueUrl)` works in a Module Worker (the Playwright
  worker test already imports a glue module this way with a shared `WebAssembly.Module`).

### Tests

- New `tests/init.spec.ts` (Vitest, 4 tests, added to `vitest.config.ts`):
  - `init(module)` → `encodeAvif` / `encodePng` / `encodeJpeg` output is byte-identical to the
    auto-init path (fresh glue instance via `BufferSource`).
  - `Promise.all([init(m), init(m), init(m)])` followed by repeated `init(m)` calls instantiates
    exactly once (`vi.spyOn(WebAssembly, 'instantiate')` called 1 time).
  - `init` accepts `WebAssembly.Module` / `Response` / file-URL string / `BufferSource` /
    no argument across `/resize`, `/quantize`, `/ops`, `/svg`.
  - Package exports resolve all 7 wasm binaries and glue modules to existing `dist/wasm/...` files.
- Node suite is now 95 tests (91 + 4); README documents `init(source?)`, shared-module Worker
  usage and the new export paths; roadmap 3.5.

## [0.6.1] - 2026-12-26

Memory + free-wins pass (kept only measured wins; no API changes, output bytes unchanged for
every codec; brotli budgets unchanged).

### Changed

- **Linear-light resize (`/resize`) row ring-buffer** — replaced the two full f32 planes
  (linearized source + full horizontal result) with an on-demand ring buffer of horizontally
  resampled source rows (`max vertical taps` rows, ~200 KB at 1080p half-size):
  - 1080p half-size Lanczos3 **27.0 → 16.2 ms** (−40%, now faster than the sRGB path at 22.6 ms)
  - peak WASM memory **59.3 → 11.9 MB** (−80%)
  - output verified bit-identical to v0.6.0 (SHA-256 of 16 cases: Lanczos3/Mitchell/Bilinear,
    down/up/mixed scales, opaque + alpha input). Artifact 69.8 kB raw / 25.6 kB brotli (CI runner).
- **PNG RGBA borrow (`/png`)** — `convert(ColorMode::Rgba)` returns `Cow::Borrowed(rgba)`
  instead of `rgba.to_vec()`:
  - peak WASM memory @1080p: level 1 **33.9 → 25.6 MB** (−8.3 MB), level 2 (zopfli)
    **154.0 → 145.7 MB**
  - output hashes unchanged (levels 0/1/2, alpha, opaque, indexed); level 1 time 146.1 →
    144.5 ms (unchanged within noise). Artifact 99.1 kB brotli (CI runner; was 99.0).
- **`svg` joins `wasm-opt -O3`** — sweep of `svg` / `jpeg` / `resize` at `-Oz` / `-O2` / `-O3`
  (1080p medians, brotli in brackets): svg 98.7 → 90.4 ms [242.5 → 242.1 kB]; jpeg 4:4:4
  47.8 → 49.7 ms [17.9 → 17.8 kB]; resize sRGB 21.9 → 21.6 ms [24.9 → 24.8 kB] (±1% noise).
  Only `svg` wins → `WASM_OPT_LEVEL = { avif: '-O3', ops: '-O3', svg: '-O3' }`; `jpeg` and
  `resize` stay `-Oz`. `BENCHMARKS.md` svg row: 84.2 → 81.9 ms (bench run), artifact
  248.3 → 248.0 kB brotli on the CI runner.
- **AVIF opaque `encode_rgb` — verified already automatic in `ravif`, no wrapper change kept** —
  `ravif` 0.13 `Encoder::encode_rgba` first runs its dirty-alpha scan and then, when every
  pixel has `a == 255`, calls `encode_rgb_internal_from_8bit` itself (no alpha plane, no
  alpha encode pass). Measured on 1080p q50 speed 6:
  | Input | Time | Peak WASM | Output |
  |---|---:|---:|---:|
  | all-opaque (auto RGB path) | 6 017 ms | 72.7 MB | 200.0 kB |
  | with alpha plane (`BENCHMARKS.md` image) | 8 165 ms | 78.8 MB | 174.2 kB |
  A direct `encode_raw_planes_8_bit` bypass was prototyped and reverted: the public API expects
  planes already converted to YCbCr, so matching `encode_rgba` byte-for-byte would need ravif's
  private RGB→YCbCr conversion (prototype output differed: 312 vs 321 bytes) and pre-packing an
  RGB copy (+6.2 MB peak). The wrapper therefore stays on `encode_rgba`; default `speed: 6` and
  the output contract are untouched. `BENCHMARKS.md` memory column for AVIF stays 78.8 MB.
- **Benchmarks** — `BENCHMARKS.md` regenerated: PNG l1 peak 25.6 MB, PNG l2 145.7 MB,
  linear-light resize 11.9 MB / 16.2 ms; AVIF 78.8 MB, quantize 15.7 MB, ops 51.0 MB,
  svg 17.9 MB, jpeg 28.3 MB unchanged.
- **Docs** — README (memory guard paragraph, PNG/resize notes, size table, benchmark table,
  roadmap 3.4, "Pure Rust" wording now notes the documented SIMD `unsafe` blocks), SECURITY
  (PNG and resize peak-memory notes), this entry.
- **Validation fix (B1)** — `resolveMaxPixels()` now rejects non-integer or sub-1 values
  (`0.5`, `0`, `-1`, `1.5`, `NaN`, `Infinity`) with `CodecError('INVALID_OPTION')`. Previously
  `0.5` was floored to `0`, which the Rust side reads as "default 50 000 000", silently
  disabling the guard; `maxPixels: 0` is no longer accepted as "default" in JS (`undefined`
  still means the default). New Node test covers all codecs; README option row updated.
- **Docs / bench hygiene (B4, B5)** — `CONTRIBUTING.md` `unsafe` policy now matches
  `SECURITY.md` (allowed only inside `#[cfg(all(target_arch = "wasm32", target_feature =
  "simd128"))]` blocks with a `// SAFETY:` comment; native builds compile no `unsafe`), and the
  benchmark fixture `makeImage()` moved to `bench/image.mjs`, imported by both `bench/run.mjs`
  and `bench/mem-probe.mjs` so timing and peak-memory rows can never drift apart.
- Tests: 71 workspace Rust and 91 Node tests pass; `cargo fmt --check`, `cargo deny check` clean.

## [0.6.0] - 2026-12-26

Performance pass 2 (kept only measured wins; sizes are CI-runner brotli kB, budgets unchanged).

### Changed

- **Build flags** — per-module binaryen level in `scripts/build-wasm.mjs`: `/avif` and `/ops` now ship `wasm-opt -O3`, the rest stay `-Oz`. Measured sweep (`-Oz` / `-O2` / `-O3`): avif 3 977 → 3 166 ms @720p (~20% faster, artifact 266.8 → 270.8 kB brotli on the CI runner, budget 650); ops sharpen 71.5 → 63.5 ms, blur ~5% faster; `png` and `quantize` are equal or faster at `-Oz` (quantize `-O3` is ~2× slower, PNG `-O3` ~4% slower), so they keep `-Oz`. Cargo `opt-level = 3` per-package was tested for avif (`[profile.release.package.image-codecs-avif]`) and gave no further gain over `-Oz` + `-O3`, so the workspace profile stays `opt-level = "z"`.
- **AVIF** — no encoder change (default `speed: 6`, output contract unchanged): the wrapper is a zero-copy `Img` + `Encoder` config so nearly all time is inside `ravif`/`rav1e`; `ravif` already enables `rav1e/wasm` on wasm32, `asm` is x86-only, `threading` needs rayon/threads. The ~20% gain comes from `-O3` above.
- **Quantize** — 137.5 → ~110–129 ms @1080p (bench), output hash-identical (verified SHA-256 of palette+indices for `none` / `ordered` / `floyd-steinberg` before/after):
  - SIMD128 LUT builder: 4 palette colours per `i32x4` distance step, lanes scanned in index order so ties and the table are bit-identical to the scalar loop.
  - Floyd–Steinberg: the 7/16 right-neighbour error stays in registers instead of read-modify-writing `cur[x+1]` three times per pixel.
  - Palette K-Means: 8 → 4 `optimize_palette` iterations — MAE(256 colours) unchanged at 3.01 (< 4.0 threshold); 4/16-colour MAE moves 21.51→21.53 / 10.95→10.96. `png lossy` output grows ~0.9% (1 165 → 1 176 kB) from the slightly different palette, still twice as fast overall.
  - Artifact 24.9 kB brotli (CI runner; was 24.7).
- **`/ops`** — SIMD128 with byte-for-byte parity kept:
  - `finish_row` (blur + sharpen un-premultiply / unsharp combine) runs four channels per `f32x4` with the same clamp/round sequence as the scalar code: sharpen σ1 70.7 → ~46 ms @1080p (−34%), blur σ4 78.6 → ~63–65 ms (−17%).
  - `composite` blends its 3 colour channels as one `f32x4` divide: full-screen 1080p overlay 14.5 → 11.5 ms (−21%).
  - `grayscale` SIMD was measured slower (3.4 → 14.3 ms — byte gather costs more than the scalar loop) and reverted; stays scalar.
  - Kept scalar/dead code out of wasm: artifact 106.3 → 98.1 kB brotli (CI runner).
- **`/png`** — level 1 filters and deflates row by row into `flate2` + `zlib-rs` level 3 (pure Rust, Zlib licence) instead of collecting every filtered scanline then calling `sirocco` level 6: 192.5 → ~125–152 ms @1080p (−30%), output 3 743 kB vs 3 787 kB (−1.2%); level 0 stays `sirocco` level 1; indexed PNG keeps the collected `sirocco` path (smaller IDAT). Peak WASM memory @1080p **42.5 → 34.1 MB** (−8.4 MB) because the ~8.3 MB filtered stream is gone. `libdeflate` was explicitly not considered (C sources; repo stays pure Rust / memory-safe). Artifact 74.7 → 99.0 kB brotli (CI runner, budget 140).
- **Benchmarks** — `bench/run.mjs` + new `bench/mem-probe.mjs`: every 1080p row now reports **Peak WASM memory** (`memory.buffer.byteLength` high-water mark in a fresh process per case, decimal MB), added as a column in `BENCHMARKS.md`.
- **Docs** — README dependency table (flate2 / zlib-rs), quantize/PNG/ops notes, size table, roadmap; SECURITY (0.6.x current, new pure-Rust deps, PNG streaming memory); this entry.
- Tests unchanged in count (71 workspace Rust, 90 Node, 11 + 3 browser per engine); `cargo deny check` passes with the new `flate2` / `zlib-rs` dependencies.

## [0.5.0] - 2026-12-26

Optional WebGPU accelerator (`@gkzlabs/image-codecs/webgpu`), zero-impact subpath (pure TypeScript + WGSL strings, no WASM, 0 runtime deps, ≤10 kB brotli, CSP-safe). Rust WASM stays the bit-exact deterministic default; the GPU path is opt-in and visually identical (≤ 1 LSB per channel).

### Added

- `probeWebGpu(options?)` — checks WebGPU readiness **without creating a device**: returns `supported`, `isFallbackAdapter`, `reason` (`'no-navigator-gpu' | 'no-adapter' | 'software-adapter'`), `limits` and `adapterInfo`. With default `rejectFallbackAdapter: true` software adapters (`isFallbackAdapter === true`, or adapter info naming SwiftShader/llvmpipe/software/basic render) are rejected as `'software-adapter'` and `requestDevice()` is not called; `rejectFallbackAdapter: false` accepts them (used by CI parity tests).
- `createWebGpuAccelerator(options?)` — `{ available, limits, dispose() }` with `device?`, `minPixelsSingleOp` (default 2 000 000), `minPixelsChained` (default 500 000), `fallback: 'auto' | 'strict'`, `onFallback(reason, op?)`, `rejectFallbackAdapter` (default true). Observes `device.lost`, caches compiled `GPUComputePipeline`s per `GPUDevice` in a `WeakMap`; `dispose()` is idempotent and never destroys a borrowed `device`.
- `CodecErrorCode` `'WEBGPU_UNAVAILABLE'` — thrown only when `fallback: 'strict'` and WebGPU cannot be used; fallback reasons `'unsupported' | 'software-adapter' | 'device-lost' | 'below-threshold' | 'exceeds-limits' | 'unsupported-op'`.
- `/pipeline` integration: `fromRgba(image, { accelerator })` and `fromSvg(svg, { accelerator, ... })`. Consecutive GPU-capable steps (`resize` linear-light, `blur`, `sharpen`, `grayscale`, `rotate`, `flip`, `crop`, `composite`) run as one GPU-resident run — one upload, one command encoder with ping-pong f32 buffers, one `mapAsync` readback, all per-run buffers destroyed in `finally`. `quantize`, `trim`, `convertIcc`, custom steps and encoders stay on WASM and split runs; unsupported/below-threshold/over-limit plans fall back to WASM automatically.
- WGSL compute shaders (Phase 1, bounds-checked, premultiplied alpha like `crates/ops`): `resize` (2-pass separable Lanczos3 / Mitchell / Bilinear / Catmull-Rom, linear-light), `blur` (2-pass separable Gaussian σ ≤ 64), `sharpen` (blur + unsharp mask), `grayscale` (Rec. 709), `rotate` 90/180/270, `flip` H/V, `crop`, `composite` (source-over + gravity + opacity). The default sRGB resize (`fast_image_resize` fixed-point kernels) is intentionally not a GPU op and falls back to WASM.
- Docs: `docs/RFC-webgpu.md`; README `/webgpu` section; `/webgpu` brotli budget ≤ 10 kB in `scripts/check-size.mjs`; CI runs the WebGPU browser spec per browser (Chromium with `--enable-unsafe-webgpu` + SwiftShader flags).
- Tests: Node `tests/node.spec.ts` (4 new: probe no-navigator-gpu, strict `WEBGPU_UNAVAILABLE`, byte-identical pipeline fallback, mocked software adapter rejection/allow + `requestDevice` not called) → 90 Node tests; `tests/webgpu.browser.spec.ts` + `vitest.webgpu.config.ts` (`npm run test:webgpu`): probe/default policy per adapter, GPU parity vs WASM (`maxAbsDiff ≤ 1`, 0 for flip/rotate/crop/composite), GPU-resident `resize → blur → sharpen → composite → encodePng`, `dispose()` semantics, Firefox/WebKit fallback clean when no WebGPU (WebKit with hardware WebGPU also passes the parity suite).

## [0.4.0] - 2026-12-26

Performance and resource pass on the three hot paths (`/quantize`, `/ops`, `/png`). Public API
unchanged; outputs stay deterministic, `.wasm` sizes stay inside the existing budgets, and
`cargo deny check` passes.

### Changed

- **`/quantize`** — 35.1× faster at 1080p (4 823.5 ms → 137.5 ms, node bench), artifact 24.7 kB brotli (was 26.9; CI runner):
  - Histogram: pixels counted into a fixed colour grid — RGB 5:5:5 (32 768 bins) for opaque images, RGBA 4:4:4:4 (65 536 bins) when any pixel is not opaque — with exact `u64` channel sums; each used bin contributes one weighted mean colour instead of one entry per distinct pixel colour (`BTreeMap` now sees a few thousand to tens of thousands of weighted points instead of hundreds of thousands). `Histogram::insert_count(color, count)` added to the vendored exoquant for that.
  - Palette: exoquant variance split + 8 K-Means `optimize_palette` iterations over the weighted bin means; alpha normalised after K-Means (opaque images → 255, ≥254 → 255, ≤1 → 0) before compaction.
  - Remap: a nearest-colour lookup table built once per call (32³ RGB, or 16⁴ RGBA) with integer fixed-point distance `1.0·R² + 1.44·G² + 0.64·B² + 2.0·A²` (i32 compares → identical table on every target). All dither modes read the table, no per-pixel nearest search: `none` = direct lookup; `ordered` = 2×2 Bayer offset scaled by the palette gap of the first nearest entry; `floyd-steinberg` = 7/3/5/1 error diffusion in integer 1/16-channel fixed point with two flat row buffers. Alpha is not diffused; fully transparent pixels map to the most transparent palette entry and emit no error. (The old iterator-based exoquant remapper, with per-pixel `pow()` colour-space conversions, is no longer used.)
  - Fused histogram bins: one cache-friendly record per bin (count + u32 channel sums; u64 sums only above 16M pixels) instead of separate u64 arrays, and Floyd–Steinberg runs in integer 1/16-channel fixed point with two flat error rows — no float rounding, deterministic on every target, and the error pattern compresses better (lossy PNG output 1 337.6 → 1 165.1 kB at 1080p, −12.9%).
  - Exact-palette fast path now uses a fixed 512-slot open-addressing table (no `HashMap` hashing per pixel); images with ≤ `colors` distinct RGBA values still round-trip losslessly.
  - Determinism: byte-identical across runs (new `lookup_table_paths_are_deterministic` test covers the 32³ and 16⁴ paths and all three dither modes). Quantized palettes/indices differ from 0.3.0 (the histogram is binned); the exact-palette path is unchanged.
- **`/ops` `blur` / `sharpen`** — blur σ4 5.4× faster (427.7 ms → 78.6 ms), sharpen σ1 2.7× faster (191.8 ms → 70.7 ms) at 1080p; artifact 106.3 kB brotli (was 104.6; extra box-blur code; CI runner):
  - `blur` at σ ≥ 8 uses three separable sliding-window box passes (variance-matched width `sqrt(4σ²+1)`, f64 column sums, two ping-pong f32 planes) instead of the Gaussian kernel: cost is O(1) in radius, σ 64 drops from 385 Gaussian taps (1 228 ms) to 243 ms; quality check 3-box vs Gaussian at σ 8 reads MAE 1.6/255 on a test image. `sharpen` keeps σ clamped to 0.1..=10.
  - Faster rounding in `to_u8` (`(v.clamp(0,255) + 0.5) as u8`, saturating cast = round-half-up for non-negative values) and the row finishing is shared by both paths.
  - Separable Gaussian rewritten: horizontal pass is a per-row premultiplied f32 buffer + f32x4 tap loop (interior pixels, scalar clamped edges); vertical pass accumulates one row at a time into an L1-resident buffer (`add_scaled` = one `f32x4` multiply-add per RGBA pixel, tap by tap).
  - Memory: one full-size f32 plane (16 B/pixel) + two row buffers instead of three full f32 images (premultiplied copy, temp, output = 48 B/pixel). Output is written straight to RGBA8; `sharpen` folds `orig + amount·(orig − blur)` into the row finish so it needs no extra plane either. Opaque pixels skip the premultiply/un-premultiply division.
  - wasm32 SIMD128 (`core::arch::wasm32`, `f32x4`) with a scalar fallback that keeps the same per-tap operation order, so native test results are bit-identical. Sigma stays clamped to 0..=64 (radius ≤ 192).
- **`/png`** — level 1 2.59× faster at 1080p (498.5 ms → 192.5 ms) at the same output size (3 787.2 kB); artifact 74.7 kB brotli (was 67.2; budget 140 kB; CI runner):
  - Deflate: `sirocco` 0.4.2 (pure Rust, MIT OR Apache-2.0, `alloc` only feature) replaces `miniz_oxide` for levels 0..=1 — level 0 = sirocco level 1, level 1 = sirocco level 6 (zlib default). Levels 2..=6 still use `zopfli` (3/5/8/12/15 iterations): ~29× slower than level 1 for ~6% smaller output. Default output grew 1.2–1.45% on the bench images (within the 2–3% budget); level 1 is ~2.25× faster.
  - Adaptive filters: Sub / Up / Average bodies process 16 bytes per `v128` (`i8x16_sub`, and `floor((a+b)/2) = (a & b) + ((a ^ b) >> 1)` in unsigned u8 lanes); the min-abs heuristic score is a SIMD reduction (`i8x16_abs` → u16 → u32 sums). Paeth is vectorised too (16 bytes per step as two 8-lane i16 halves, predictor picked with compare + mask select, unsigned narrowing via the −128 bias) and the min-abs score is fused into each filter pass (no second read over the residual row). Filter `None` scores the source row directly (no copy), and the best row is selected by swapping buffers instead of copying; row buffers are allocated once per image.
- **`/resize` linear light** — 8.4× faster at 1080p (219.5 ms → 26.2 ms), artifact 25.5 kB brotli (was 25.0; CI runner): separable convolution in wasm32 SIMD128 `f32x4` (one accumulator per RGBA pixel, vertical pass accumulates one L1-resident row at a time), 256-entry exact sRGB→linear table and a 4097-entry interpolated linear→sRGB table replace up to 3M `powf` calls; scalar fallbacks keep the same tap order (bit-identical results).

### Added

- Dependency `sirocco` 0.4.2 for `/png` default deflate; `miniz_oxide` removed.
- Tests: `lookup_table_paths_are_deterministic` (quantize) and `box_blur_is_close_to_gaussian_and_deterministic` (ops) — 71 workspace Rust tests (+ vendored exoquant tests/doctests), Node 86, Playwright 11 per browser engine.

### Notes

- Benchmarks before/after (node bench, 1080p, macOS arm64, medians): quantize 256 Floyd–Steinberg 4 823.5 ms → 137.5 ms (35.1×; palette+indices 2 026.0 kB unchanged); blur σ4 427.7 ms → 78.6 ms (5.4×); sharpen σ1 191.8 ms → 70.7 ms (2.7×); PNG level 1 498.5 ms → 192.5 ms (2.59×) at 3 742.2 → 3 787.2 kB (+1.2%); PNG indexed q256 183.6 → 44.2 ms and 1 400.0 → 1 165.1 kB (−16.8%); PNG lossy `colors=256` (quantize + indexed encode) 4 998.6 ms → 182.6 ms (27.4×) and 1 400.0 → 1 165.1 kB; resize Lanczos3 linear light 219.5 ms → 26.2 ms (8.4×). 720p: quantize 2 512.8 → 99.0 ms, blur 194.1 → 32.9 ms, sharpen 87.1 → 31.6 ms, PNG level 1 217.8 → 84.9 ms at 1 693.9 → 1 718.4 kB (+1.45%), PNG lossy 2 591.0 → 118.7 ms and 627.1 → 502.4 kB, linear-light resize 94.0 → 11.7 ms.
- `blur` stays an exact Gaussian below σ 8 (σ 4 benchmark unaffected in shape); the 3-pass box approximation only kicks in from σ 8 up. `grayscale`/`composite` remain scalar (they were never a measurable share of any pipeline). Alpha-channel error diffusion is not performed in Floyd–Steinberg (matches the ordered/opaque behaviour; palette alpha entries still cover smooth ramps). A wasm SIMD i32x4 variant of the quantizer's LUT builder was measured slower than the scalar loop under V8 and was not kept; the 6-bit (64³) LUT was rejected because its build cost (~8× cells) would exceed the time budget — the 5-bit/4-bit tables stay (DITHER_NONE MAE 3.01 on the 256-colour test, threshold 4.0).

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

### Measured sizes (CI runner `ubuntu-latest`, 2026-12-26)

| Artifact | wasm kB | brotli kB | Budget |
| -------- | ------: | --------: | -----: |
| `ops_bg.wasm` | 266.3 | 104.6 | 170 |
| `svg_bg.wasm` | 753.8 | 248.3 | 460 |

Also rebuilt on CI: `avif` 957.1 / 266.8, `png` 154.7 / 67.2, `jpeg` 46.8 / 18.2, `resize` 68.8 / 25.1, `quantize` 78.3 / 26.9 (local macOS numbers within ±0.5 kB). npm pack: **40 files, 993 kB tarball, 2.6 MB unpacked** (was 32 files / 541 kB / 1.5 MB in 0.2.0).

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

[Unreleased]: https://github.com/gkzlabs/image-codecs/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v1.0.0
[0.7.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.7.0
[0.6.2]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.6.2
[0.6.1]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.6.1
[0.6.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.6.0
[0.5.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.5.0
[0.4.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.4.0
[0.3.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.3.0
[0.2.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.2.0
[0.1.0]: https://github.com/gkzlabs/image-codecs/releases/tag/v0.1.0
