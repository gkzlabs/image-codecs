# Changelog

## 0.1.0 — Phase 1 (core encoders + HQ resize)

### Added

- Cargo workspace with 5 crates: `common`, `avif`, `png`, `jpeg`, `resize`; `opt-level = "z"`, LTO, `codegen-units = 1`, `panic = "abort"`, `strip = true`, `target-feature=+simd128`.
- `crates/common`: `validate_dimensions` / `validate_rgba` with a `maxPixels` guard (default 50 000 000) and overflow-safe length checks.
- `crates/avif`: `ravif` 0.13 (default features off), 8-bit AV1 output, quality 1..100, speed 1..10.
- `crates/png`: pure Rust PNG encoder — lossless color-type reduction, adaptive filters, `miniz_oxide` (level 0..1) / `zopfli` (level 2..6); safe chunk set only (`IHDR`, `sRGB`, `IDAT`, `IEND`).
- `crates/jpeg`: `jpeg-encoder` 0.7 with progressive scan, optimized Huffman tables, 4:4:4 / 4:2:0.
- `crates/resize`: `fast_image_resize` 6.2 SIMD128 (`only_u8x4`) for Lanczos3/Mitchell/Bilinear + in-tree f32 linear-light pipeline (`linear.rs`).
- TypeScript subpath exports: `.`, `./avif`, `./png`, `./jpeg`, `./resize` (ESM + `.d.ts`), `sideEffects: false`.
- Universal WASM loader (`string | URL | Response | BufferSource | WebAssembly.Module`), per-glue caching, dynamic import only on first encode.
- Standalone functions (`encodeAvif`, `encodePng`, `encodeJpeg`, `resizeRgba`), encoder factories, worker codec descriptors (`avifCodec`, `pngCodec`, `jpegCodec`, `lanczos3Codec`), lazy `createCodecs()` registry, typed `CodecError`.
- Tests: 25 Rust unit tests, 35 Node/Vitest tests (BufferSource loading, magic bytes, lossless PNG round-trip, error codes, descriptor contract), 6 Playwright browser tests run in Chromium, Firefox and WebKit (CSP `'wasm-unsafe-eval'` only, Web Worker with shared `WebAssembly.Module`).
- Gates: `wasm-opt -Oz` post-pass with `WebAssembly.validate` check, brotli size budgets (`avif ≤ 650 kB`, `png ≤ 140 kB`, `jpeg ≤ 95 kB`, `resize ≤ 110 kB`), `publint`, `attw --profile esm-only`.
- CI (`ci.yml`) and release (`release.yml`, npm provenance) workflows.

### Measured sizes (brotli q11)

| codec | wasm | brotli | budget |
| ----- | ---: | -----: | -----: |
| avif | 957.0 kB | 267.6 kB | 650 kB |
| png | 150.7 kB | 66.0 kB | 140 kB |
| jpeg | 46.7 kB | 18.2 kB | 95 kB |
| resize | 68.5 kB | 25.0 kB | 110 kB |

### Notes / deviations from the original plan

- `oxipng` was replaced by an in-tree pure Rust PNG pipeline: `oxipng` → `libdeflater` → `libdeflate-sys` compiles C with `cc`, which cannot target `wasm32-unknown-unknown` without a wasm C toolchain. Lossless palette reduction is deferred to Phase 2 (`exoquant`).
- `fast_image_resize`'s `F32x4` pixel type was avoided (it triples the artifact to ~266 kB brotli); linear light is implemented in `crates/resize/src/linear.rs`.
