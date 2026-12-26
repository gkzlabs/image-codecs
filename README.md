# @gkzlabs/image-codecs

[![npm version](https://img.shields.io/npm/v/@gkzlabs/image-codecs.svg)](https://www.npmjs.com/package/@gkzlabs/image-codecs)
[![CI](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml/badge.svg)](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![wasm: SIMD128](https://img.shields.io/badge/wasm-simd128-blue.svg)](#size-budget-brotli-q11-per-wasm)

Pure Rust → WebAssembly SIMD128 image codecs and a high-quality resizer.

- **AVIF**, **PNG**, **JPEG** encoders + **Lanczos3 / Mitchell / Bilinear** resizer
- **0 runtime dependencies**, MIT licensed, memory-safe Rust (no `unsafe` in our crates)
- **Subpath exports** — import one codec, download one `.wasm`
- **CSP-safe** — needs `'wasm-unsafe-eval'` only, no `'unsafe-eval'`, no Emscripten `new Function`
- **Runs everywhere** — Browser, Web Worker, Node ≥ 18, Deno, Bun, Cloudflare Workers
- **`maxPixels` guard in Rust** (default 50 000 000) runs *before* pixel data is copied into WASM memory

## Size budget (brotli q11, per `.wasm`)

| Subpath      | WASM (raw) | WASM (brotli) | Budget  | Status |
| ------------ | ---------: | ------------: | ------: | ------ |
| `/avif`      |   957.0 kB |      267.1 kB | 650 kB  | ok     |
| `/png`       |   151.0 kB |       66.0 kB | 140 kB  | ok     |
| `/jpeg`      |    46.8 kB |       18.3 kB |  95 kB  | ok     |
| `/resize`    |    68.7 kB |       25.1 kB | 110 kB  | ok     |

Measured on the GitHub Actions `ubuntu-latest` runner by `npm run check:size` after `wasm-opt -Oz` (binaryen 134, Rust stable, `opt-level="z"` + LTO + `panic="abort"`); local builds land within ~1 kB of these numbers.

## Install

```sh
npm install @gkzlabs/image-codecs
```

ESM only (`"type": "module"`). Node ≥ 18, browsers with WASM SIMD128 (Chrome 91+, Firefox 89+, Safari 16.4+).

## Quick start

```ts
import { encodeAvif, encodePng, encodeJpeg, resizeRgba } from '@gkzlabs/image-codecs';

// ImageData from a canvas works directly, as does { rgba, width, height }
const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

const avif = await encodeAvif(imageData, { quality: 50, speed: 6 });
const png  = await encodePng(imageData, { level: 2 });
const jpeg = await encodeJpeg(imageData, { quality: 75, progressive: true, chromaSubsampling: '4:4:4' });

const resized = await resizeRgba(imageData, { width: 1280, filter: 'lanczos3' });
// resized → { rgba: Uint8Array, width, height }
```

Prefer subpaths so only one codec is linked (each subpath ships its own `.wasm`):

```ts
import { encodeJpeg } from '@gkzlabs/image-codecs/jpeg';
import { resizeRgba } from '@gkzlabs/image-codecs/resize';
```

### Image input shapes

| Shape                              | Accepted |
| ---------------------------------- | -------- |
| `{ rgba: Uint8Array, width, height }` | ✅ |
| `{ rgba: Uint8ClampedArray, width, height }` | ✅ (zero-copy view) |
| `ImageData` (`{ data, width, height }`) | ✅ |
| `rgba.length !== width * height * 4` | ❌ `CodecError` `BUFFER_LENGTH_MISMATCH` |

Outputs of `encode*` are `Uint8Array` (the encoded file). `resizeRgba` returns `{ rgba, width, height }`.

## Node.js / Bun / Deno / Cloudflare Workers

```ts
import { readFile } from 'node:fs/promises';
import { encodePng } from '@gkzlabs/image-codecs/png';

// 1. Default: the bundled WASM is read from disk automatically (file:// URL)
const png = await encodePng(image, { level: 1 });

// 2. Explicit BufferSource — no filesystem access needed
const wasm = await readFile(new URL('@gkzlabs/image-codecs/dist/wasm/png/png_bg.wasm', import.meta.url));
const png2 = await encodePng(image, { level: 1, wasm });

// 3. Pre-compiled module (shared, zero recompilation)
const module = await WebAssembly.compile(await readFile('./png_bg.wasm'));
const png3 = await encodePng(image, { wasm: module });
```

`WasmSource` = `string | URL | Response | ArrayBuffer | ArrayBufferView | WebAssembly.Module`.

In Cloudflare Workers, pass an `ArrayBuffer`/`WebAssembly.Module` (import the `.wasm` with the `CompiledWasm` rule) — filesystem reads are skipped automatically.

## Web Worker + `@gkzlabs/image-compression` v2.1+

Every codec has a **worker descriptor** that describes its WASM entry point so a `WorkerPool` can compile the `WebAssembly.Module` once and share it across workers:

```ts
import { avifCodec, jpegCodec, lanczos3Codec, pngCodec } from '@gkzlabs/image-codecs';

const codecs = {
  avif: avifCodec({ quality: 50, speed: 6 }),
  png: pngCodec({ level: 2 }),
  jpeg: jpegCodec({ quality: 75, chromaSubsampling: '4:4:4' }),
  resize: lanczos3Codec({ filter: 'lanczos3' }),
};
```

```ts
// avifCodec() returns:
{
  kind: 'worker-wasm',
  format: 'avif',
  mimeType: 'image/avif',
  glueUrl: '…/wasm/avif/avif.js',        // importable ES module
  wasm: '…/wasm/avif/avif_bg.wasm',      // URL, or bytes / WebAssembly.Module
  entry: 'encode_avif',
  guard: 'check_dimensions',
  signature: ['rgba', 'width', 'height', 'quality', 'speed', 'maxPixels'],
  options: { quality: 50, speed: 6, maxPixels: 50000000 },
}
```

Worker-side contract:

```js
const glue = await import(descriptor.glueUrl);
await glue.default({ module_or_path: wasmBytesOrModule }); // Module → no recompile
glue.check_dimensions(width, height, maxPixels);            // Rust guard, before pixel copy
const out = glue[descriptor.entry](...argsInSignatureOrder); // → Uint8Array
```

Resize descriptor signature: `['rgba','srcWidth','srcHeight','dstWidth','dstHeight','filter','linearLight','maxPixels']` (`filter`: `0` = Lanczos3, `1` = Mitchell, `2` = Bilinear). Geometry options are per-job; `lanczos3Codec({ filter, linearLight, maxPixels })` sets defaults.

## API

### `encodeAvif(image, options?) → Promise<Uint8Array>`

| Option      | Default | Notes |
| ----------- | ------: | ----- |
| `quality`   | 50      | 1..100 (clamped) |
| `speed`     | 6       | 1 (slowest/smallest) .. 10 (fastest); 8-bit AV1 output |
| `maxPixels` | 50 000 000 | Rust guard, source only |
| `wasm`, `glueUrl` | bundled | Override the WASM source |

Also: `createAvifEncoder(defaults)` → `{ format: 'avif', mimeType: 'image/avif', encode(image, options?) }`, `avifCodec(options)` → descriptor.

### `encodePng(image, options?) → Promise<Uint8Array>`

| Option      | Default | Notes |
| ----------- | ------: | ----- |
| `level`     | 2       | 0..1 = fast `miniz_oxide`, 2..6 = `zopfli` (3/5/8/12/15 iterations) |
| `maxPixels` | 50 000 000 | Rust guard |

Lossless color-type reduction (RGBA → RGB / Gray+Alpha / Gray when possible), adaptive row filters (None/Sub/Up/Avg/Paeth), only `IHDR`/`sRGB`/`IDAT`/`IEND` chunks written.

Also: `createPngEncoder(defaults)`, `pngCodec(options)`.

### `encodeJpeg(image, options?) → Promise<Uint8Array>`

| Option              | Default  | Notes |
| ------------------- | -------- | ----- |
| `quality`           | 75       | 1..100 |
| `progressive`       | true     | Progressive scan (SOF2) |
| `chromaSubsampling` | '4:4:4'  | or '4:2:0' |
| `maxPixels`         | 50 000 000 | Rust guard |

Optimized Huffman tables are always on. Dimensions must fit in `u16` (≤ 65535).

Also: `createJpegEncoder(defaults)`, `jpegCodec(options)`.

### `resizeRgba(image, options) → Promise<{ rgba, width, height }>`

| Option        | Default   | Notes |
| ------------- | --------- | ----- |
| `width`, `height` | —     | Provide both, or one (the other follows the aspect ratio) |
| `filter`      | 'lanczos3' | 'lanczos3' \| 'mitchell' \| 'bilinear' |
| `linearLight` | false     | Gamma-correct resampling |
| `maxPixels`   | 50 000 000 | Applies to source **and** destination |

Alpha is premultiplied during resampling in both pipelines. The sRGB pipeline is `fast_image_resize` SIMD128 (`only_u8x4`); the linear-light pipeline is a separable f32 convolution in `crates/resize/src/linear.rs`.

Also: `createResizeEncoder(defaults)` → `{ format: 'rgba', mimeType: null, encode(), resize() }`, `lanczos3Codec(options)`.

### `createCodecs()`

Synchronous lazy registry — loads a codec's WASM on first `encode()`:

```ts
import { createCodecs } from '@gkzlabs/image-codecs';

const codecs = createCodecs();
codecs.loaded();                       // []
await codecs.png.encode(image, { level: 1 });
codecs.loaded();                       // ['png']
```

### Errors

Every failure is a `CodecError` with a stable `code`:

`INVALID_DIMENSIONS` · `TOO_MANY_PIXELS` · `BUFFER_LENGTH_MISMATCH` · `UNSUPPORTED_OPTION` · `INVALID_OPTION` · `ENCODE_FAILED` · `WASM_LOAD_FAILED`

## CSP

```
Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'
```

The browser test suite asserts this: the page runs under exactly that policy (no `'unsafe-eval'`, no `new Function`) and still encodes/decodes AVIF, PNG and JPEG, including inside a Web Worker given a shared `WebAssembly.Module`.

## `maxPixels` guard

`check_dimensions(width, height, maxPixels)` is exported from every WASM module and called from JS *before* the RGBA buffer is copied into WASM memory. The Rust side re-validates inside every encoder (`validate_rgba`) with checked arithmetic, so an overflowed `width * height` or a short buffer never reaches an allocator.

```ts
await encodePng(image, { maxPixels: 4096 * 4096 }); // CodecError: TOO_MANY_PIXELS
```

## Dependencies (all permissive, no GPL)

| Crate | Used by | License |
| ----- | ------- | ------- |
| `ravif` → `rav1e` | `/avif` | BSD-3-Clause, BSD-2-Clause |
| `zopfli` | `/png` | Apache-2.0 |
| `miniz_oxide` | `/png` | MIT / Zlib |
| `crc32fast` | `/png` | MIT / Apache-2.0 |
| `jpeg-encoder` | `/jpeg` | (MIT OR Apache-2.0) AND IJG |
| `fast_image_resize` | `/resize` | MIT OR Apache-2.0 |
| `wasm-bindgen` | all | MIT OR Apache-2.0 |

`imagequant` is **not** used (GPLv3). Phase 2 palette quantization will use `exoquant` (MIT).

## Notes on the Phase 1 spec

Two libraries from the original plan cannot be used as-is in a pure-Rust WASM build:

1. **`oxipng` → `libdeflater` → C** — `libdeflate-sys` compiles C sources with `cc`, which fails for `wasm32-unknown-unknown` without a wasm C toolchain ("fatal error: 'string.h' file not found"). `crates/png` therefore implements the pure-Rust equivalent in-tree: safe chunk stripping (only IHDR/sRGB/IDAT/IEND), lossless color-type reduction, adaptive filters, `miniz_oxide`/`zopfli` deflate. Lossless palette reduction (≤ 256 colors) is not implemented yet — it lands with Phase 2 alongside `exoquant`.
2. **`fast_image_resize` has no linear-light mode** — enabling its `F32x4` pixel type to resample in float forces the whole generic matrix (U8/U16/I32/F32 × 1..4 channels) into the artifact: 266 kB brotli instead of 25 kB. So the sRGB path uses the SIMD crate (`only_u8x4`) and `linear.rs` implements the linear-light path in f32.

Everything else matches the Phase 1 scope: 5 crates, `wasm-pack --target web` + `wasm-opt -Oz`, subpath exports with lazy WASM, standalone functions + encoder factories + worker descriptors, Rust unit tests, Node (Vitest) tests over a `BufferSource`, Playwright tests in Chromium/Firefox/WebKit, `publint` + `attw --profile esm-only`, brotli size gates, CI + npm provenance release workflow.

## Development

```sh
npm ci
npm run build:wasm      # wasm-pack --target web --release + wasm-opt -Oz per crate
npm run test:rust       # cargo test --workspace  (25 tests)
npm run build           # tsc → dist/ + copy src/wasm → dist/wasm
npm test                # Vitest, Node (35 tests)
npm run test:browser    # builds, then Playwright: PW_BROWSER=chromium|firefox|webkit
npm run check:size      # brotli budgets
npm run check:package   # publint + attw (ESM-only profile)
```

Requirements: Rust stable with the `wasm32-unknown-unknown` target, `wasm-pack`, binaryen (`wasm-opt`) on `PATH` (optional — the build skips optimization if missing), Node ≥ 18.

Browser tests use `playwright-core`: locally they fall back to an installed Chrome (`channel: 'chrome'`), in CI `npx playwright-core install --with-deps chromium` etc.

## Roadmap

| Phase | Version | Scope |
| ----- | ------- | ----- |
| 1 | v0.1.0 | Core encoders (AVIF/PNG/JPEG) + HQ resize — **done** |
| 2 | v0.2.0 | Lossy PNG 8-bit palette (`exoquant`), `pipeline` subpath (`fromRgba().pipe().encode()`), `WorkerCodecDescriptor` support in `@gkzlabs/image-compression` v2.1 |
| 3 | v0.3.0 | `ops` (crop/trim/composite/blur/sharpen/grayscale, ICC → sRGB) and `svg` (`resvg`) |
| 4 | v1.0.0 | Benchmarks vs `@jsquash/*` and Canvas2D (SSIMULACRA2/PSNR), API contract lock, OpenSSF Best Practices, demo on `compress.gkz.info` |

## License

MIT © GKzLabs
