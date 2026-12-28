# @gkzlabs/image-codecs

[![npm version](https://img.shields.io/npm/v/@gkzlabs/image-codecs.svg)](https://www.npmjs.com/package/@gkzlabs/image-codecs)
[![CI](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml/badge.svg)](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![wasm: SIMD128](https://img.shields.io/badge/wasm-simd128-blue.svg)](#size-budget-brotli-q11-per-wasm)

Pure Rust → WebAssembly SIMD128 image codecs (**AVIF**, **PNG**, **JPEG**, **lossy PNG palette**),
a high-quality resizer (**Lanczos3**, **Mitchell**, **Bilinear** + linear light), pixel **ops**
(crop, auto-trim, rotate, flip, composite/watermark, blur, sharpen, grayscale, ICC → sRGB), an
**SVG rasterizer** and a lazy **pipeline** API. Zero runtime dependencies, MIT licensed, subpath
exports, CSP-safe.

```ts
import { encodeAvif } from '@gkzlabs/image-codecs/avif';

const avif = await encodeAvif(ctx.getImageData(0, 0, w, h), { quality: 50, speed: 8 });
```

Lossy PNG (TinyPNG-style palette), the sharp-style pipeline and SVG input, in one line each:

```ts
import { encodePng } from '@gkzlabs/image-codecs/png';
import { fromRgba, fromSvg } from '@gkzlabs/image-codecs/pipeline';

const tiny = await encodePng(ctx.getImageData(0, 0, w, h), { colors: 256 }); // indexed 8-bit PNG

const out = await fromRgba(imageData)
  .resize({ width: 1280 })
  .quantize({ colors: 256 })
  .encode('png');

const logo = await fromSvg(svgMarkup, { width: 640, fitTo: 'contain' })   // SVG → RGBA
  .composite(watermark, { gravity: 'bottom-right', opacity: 0.7 })
  .sharpen({ sigma: 1, amount: 0.8 })
  .encode('avif', { quality: 55, speed: 8 });
```

## Why

- **One `.wasm` per codec, loaded on demand** — import `/jpeg` and you never download the AVIF encoder.
- **Pure Rust** — memory-safe; the only `unsafe` is a handful of documented SIMD128 load/store blocks (each with a `// SAFETY:` comment), and no Emscripten `new Function`.
- **CSP-friendly** — needs only `'wasm-unsafe-eval'`, never `'unsafe-eval'`.
- **0 runtime dependencies** — the WASM is bundled in the package (the one vendored crate, exoquant, is compiled into `/quantize`).
- **Runs everywhere** — Browser, Web Worker, Node ≥ 18, Deno, Bun, Cloudflare Workers.
- **Lossy PNG in one call** — `encodePng(img, { colors })` quantizes (5-bit binned histogram → exoquant K-Means, 4-channel so alpha is kept → 4 K-Means iterations → SIMD128-built integer lookup-table remap with fixed-point Floyd–Steinberg / ordered / none) and writes an indexed PNG (color type 3, 1/2/4/8-bit, `PLTE` + `tRNS`); **deterministic** — same pixels, same bytes.
- **Pipeline** — `fromRgba(img).resize().quantize().encode()` (or `fromSvg(svg)…`) keeps one decoded buffer between steps (no intermediate encode/decode); the module itself contains **no WASM** and imports codecs only when a step runs.
- **Pixel ops in Rust** — `crop`, `trim` (auto-trim transparent/uniform border), `rotate` 90/180/270, `flip`, `composite` (source-over, gravity + opacity), `blur` (separable Gaussian on premultiplied alpha), `sharpen` (unsharp mask), `grayscale` (Rec. 709), and `convertIccToSrgb` (moxcms) — all deterministic, all behind `maxPixels`. `blur`/`sharpen` run the separable pass as wasm32 SIMD128 `f32x4` tap loops over one f32 plane and un-premultiply/combine four channels at a time in `finish_row`; `composite` blends its three colour channels as one `f32x4` divide; `blur` at σ ≥ 8 switches to three sliding-window box passes (O(1) in radius, ≈1.6/255 MAE vs the Gaussian at the threshold).
- **SVG rasterizer** — `rasterizeSvg()` (resvg 0.51 + usvg + tiny-skia, pure Rust): `fitTo: 'contain' | 'stretch' | 'cover' | 'original'`, optional `background`, `maxPixels` guard; paths, shapes, gradients, patterns, clips, masks and filters (text and embedded raster images are not compiled in).
- **Three Rust guards, checked before pixel data is copied into WASM memory** — `maxPixels` (default 50 000 000), `maxDimension` (65 535 per side — rejects extreme-aspect strips) and `maxMemoryBytes` (default 256 MiB estimated peak WASM memory → `MEMORY_BUDGET_EXCEEDED`). Declared in `CommonOptions` and enforced again in every WASM entry point.
- **Optional WebGPU accelerator** — `@gkzlabs/image-codecs/webgpu` runs `resize` (linear-light), `blur`, `sharpen`, `grayscale`, `rotate`, `flip`, `crop`, `composite` as GPU-resident compute passes inside `/pipeline` (plain TS + WGSL strings, 0 WASM, ≤10 kB brotli) and **auto-falls back to Rust WASM** when WebGPU is missing, a software adapter is all that exists, the image is too small, or the device is lost. WASM output stays bit-exact deterministic; the GPU path is opt-in and visually identical (≤ 1 LSB per channel).
- **Provenance-published** — CI builds the WASM, runs every gate, and `npm publish --provenance` runs on GitHub Actions.

## How it compares

| | Canvas2D `toBlob` | `@jsquash/*` | `@gkzlabs/image-codecs` |
| --- | --- | --- | --- |
| AVIF encode | ✗ (no AVIF encoder in canvas) | ✅ (prebuilt Emscripten/libavif) | ✅ pure Rust `ravif` |
| JPEG control | quality only | ✅ mozjpeg (progressive, chroma) | ✅ progressive, 4:4:4 / 4:2:0, optimized Huffman |
| PNG control | default browser encoder | ✅ oxipng (C + Emscripten) | ✅ pure Rust (SIMD adaptive filters, streaming `flate2`+`zlib-rs` level 1, RGBA borrows the input buffer, `sirocco` level 0, `zopfli` 2–6, lossless reductions) |
| Lossy PNG (8-bit palette) | ✗ | ✗ (`@jsquash/png` is lossless only) | ✅ exoquant K-Means + LUT remap + indexed PNG (1/2/4/8-bit, `PLTE`/`tRNS`, alpha-aware) |
| Resize | browser-dependent `drawImage` | ✅ prebuilt WASM | ✅ Lanczos3 / Mitchell / Bilinear + linear light, SIMD128 |
| Chained transforms (resize → quantize → encode) | manual canvas passes | manual jsquash calls | ✅ `fromRgba().pipe().encode()` on one RGBA buffer |
| Optional WebGPU accelerator | ✗ (canvas filters, per-browser) | ✗ | ✅ `/webgpu` (opt-in, WGSL compute, auto-fallback to WASM) |
| Ops (crop / trim / rotate / composite / blur / sharpen / grayscale / ICC) | canvas `drawImage` + CSS filters (different per browser) | ✗ | ✅ pure Rust, deterministic, `maxPixels`-guarded |
| SVG → raster | browser `<img src="…svg">` / `drawImage` (rasterizes at element size, no control) | ✗ | ✅ resvg 0.51 (pure Rust), `fitTo` modes + background, `maxPixels` guard |
| Same output on every browser | ✗ (OS/browser encoders differ) | ✅ | ✅ |
| Runtime npm dependencies | 0 | `@jsquash/avif` → `wasm-feature-detect`; others 0 | 0 |
| Implementation | browser native | C/C++ via Emscripten | pure Rust + wasm-bindgen |
| License | browser | Apache-2.0 | MIT |
| Subpath tree-shaking | — | ✅ per format | ✅ per format |
| WASM size (brotli) | — | packed binary per codec (see npm) | 18.6–270.9 kB per codec (table below) |
| npm unpacked size (all subpaths) | — | 9.4 MB (`@jsquash/avif` 8.36 MB, png 0.22, jpeg 0.53, resize 0.25 — npm registry, Dec 2026) | **2.82 MB** (`npm pack --dry-run`: 42 files, 2,822,142 B unpacked, 1,068 kB tarball; includes avif + png + jpeg + resize + quantize + ops + svg + pipeline) |

Numbers for the other libraries come from the npm registry (`dist.unpackedSize`, Dec 2026) — they
change over time; ours are reproduced by `npm run check:size`.

## Size budget (brotli q11, per `.wasm`)

| Subpath     | WASM (raw) | WASM (brotli) | Budget | Status |
| ----------- | ---------: | ------------: | -----: | ------ |
| `/avif`     |   979.0 kB |      270.7 kB | 650 kB | ok     |
| `/png`      |   248.1 kB |       99.5 kB | 140 kB | ok     |
| `/jpeg`     |    47.8 kB |       18.6 kB |  95 kB | ok     |
| `/resize`   |    73.4 kB |       26.9 kB | 110 kB | ok     |
| `/quantize` |    75.5 kB |       25.3 kB |  65 kB | ok     |
| `/ops`      |   253.9 kB |       98.9 kB | 170 kB | ok     |
| `/svg`      |   763.2 kB |      248.6 kB | 460 kB | ok     |
| `/webgpu`   | — (pure TS + WGSL strings) | 7.8 kB | 10 kB | ok     |

Measured on the GitHub Actions `ubuntu-latest` runner by `npm run check:size` after
`wasm-opt` (Rust stable, workspace `opt-level="z"` + LTO + `panic="abort"`; per-module binaryen level: `-O3` for `/avif`, `/ops` and `/svg`, `-Oz` for the rest); a CI step fails on overrun.
Budgets live in `scripts/check-size.mjs`. `/pipeline` ships **no WASM** at all (pure TypeScript,
~10 kB unminified); `/webgpu` likewise ships no WASM and is brotli-budgeted at 10 kB (TS +
WGSL strings).

## Install

```sh
npm install @gkzlabs/image-codecs
```

ESM only (`"type": "module"`). Node ≥ 18, browsers with WASM SIMD128 (Chrome 91+, Firefox 89+,
Safari 16.4+).

## Quick start — four ways to use it

### 1. Browser: Canvas `ImageData`

```ts
import { encodeAvif, encodePng, encodeJpeg, resizeRgba } from '@gkzlabs/image-codecs';

const canvas = document.querySelector('canvas')!;
const ctx = canvas.getContext('2d')!;
const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

const avif = await encodeAvif(imageData, { quality: 50, speed: 8 });   // Uint8Array
const png  = await encodePng(imageData);                                // level 1 default
const jpeg = await encodeJpeg(imageData, { quality: 75 });

const { rgba, width, height } = await resizeRgba(imageData, { width: 1280, filter: 'lanczos3' });
```

`ImageData` and `{ rgba, width, height }` are both accepted, anywhere:

| Input shape | Accepted |
| --- | --- |
| `{ rgba: Uint8Array, width, height }` | ✅ |
| `{ rgba: Uint8ClampedArray, width, height }` | ✅ (zero-copy view) |
| `ImageData` (`{ data, width, height }`) | ✅ |
| `rgba.length !== width * height * 4` | ❌ `CodecError` `BUFFER_LENGTH_MISMATCH` |

### Lossy PNG — TinyPNG-style 8-bit palette

One call quantizes the RGBA pixels to a palette and writes an indexed PNG (color type 3, bit depth
1/2/4/8 chosen from the palette size, `PLTE` + `tRNS` when alpha is present):

```ts
import { encodePng } from '@gkzlabs/image-codecs/png';
import { quantizeRgba, quantizeCodec, dequantizeRgba } from '@gkzlabs/image-codecs/quantize';

const lossless = await encodePng(imageData, { level: 1 });        // 32-bit RGBA PNG
const tiny = await encodePng(imageData, { colors: 256 });          // indexed 8-bit PNG (~40% of the size)
const small = await encodePng(imageData, { colors: 64, dither: 'ordered' });

// Or drive the two steps yourself — same single RGBA buffer, no temp file:
const q = await quantizeRgba(imageData, { colors: 256, dither: 'floyd-steinberg' });
// q = { palette: Uint8Array (RGBA entries), indices: Uint8Array, colors, width, height, hasAlpha }
const png = await encodePng({ palette: q.palette, indices: q.indices, width: q.width, height: q.height });
const back = dequantizeRgba(q); // pure TS palette lookup → { rgba, width, height }
```

Measured on the bench image (256×192 photo-like noise, `level: 1`): lossless RGBA **122.1 kB** →
indexed 256 colours, no dither **42.5 kB** (0.35×) → indexed 16 colours **22.2 kB** (0.18×).

| Option (`encodePng` / `encodePngIndexed`) | Default | Notes |
| --- | ---: | --- |
| `colors` | — | Set it to switch to lossy palette mode: 2..=256 (`0` = 256). Omit for lossless RGBA PNG. |
| `dither` | `'floyd-steinberg'` | `'none'` \| `'ordered'` \| `'floyd-steinberg'` \| `false`/`true` \| `0`/`1`/`2`. Dithering looks better on gradients; `'none'` compresses better. |
| `level` | 1 | Deflate level 0..=6 for the indexed PNG too (0 sirocco, 1 `flate2`+`zlib-rs` level 3, 2..=6 zopfli). |
| `quantizeWasm`, `quantizeGlueUrl` | bundled | Override the `/quantize` WASM used by `colors` mode (the `wasm`/`glueUrl` options apply to the PNG module). |

Limits: palette 1..=256 entries, `indices.length` must equal `width * height`, every index must be
`< palette.length` — otherwise `CodecError` (`BUFFER_LENGTH_MISMATCH` / `UNSUPPORTED_OPTION`).
Trailing unreferenced palette entries are trimmed, `tRNS` is trimmed to the last non-opaque entry
and omitted when the palette is fully opaque. Images that already use ≤ `colors` distinct RGBA
values are mapped **losslessly** (no K-Means, byte-identical pixels); quantization is
**deterministic** — same input, same bytes, every run.

### Pixel ops — `/ops` (crop, trim, rotate, flip, composite, blur, sharpen, grayscale, ICC)

```ts
import {
  cropRgba, trimRgba, rotateRgba, flipRgba, compositeRgba,
  blurRgba, sharpenRgba, grayscaleRgba, convertIccToSrgb,
} from '@gkzlabs/image-codecs/ops';

const cropped = await cropRgba(imageData, { x: 100, y: 0, width: 800, height: 600 });
const trimmed = await trimRgba(imageData, { tolerance: 4 });      // { rgba, width, height, x, y }
const upright = await rotateRgba(imageData, { degrees: 90 });     // 90 | 180 | 270 clockwise
const mirrored = await flipRgba(imageData, { axis: 'horizontal' }); // or 'vertical'
const marked = await compositeRgba(imageData, watermark, { gravity: 'bottom-right', x: -16, y: -16, opacity: 0.8 });
const soft = await blurRgba(imageData, { sigma: 4 });             // 0..=64 clamped
const crisp = await sharpenRgba(imageData, { sigma: 1, amount: 1 });
const mono = await grayscaleRgba(imageData);                      // Rec. 709 luma
const srgb = await convertIccToSrgb(imageData, iccProfileBytes);  // moxcms, RGBA profile → sRGB
```

| Operation | Behaviour | Validation |
| --- | --- | --- |
| `cropRgba(image, { x, y, width, height })` | Copies an exact integer rectangle | rectangle must be inside the image, `width/height ≥ 1` (`INVALID_OPTION`) |
| `trimRgba(image, { tolerance = 0 })` | Removes the border matching the top-left pixel; fully transparent pixels always match; returns `{ rgba, width, height, x, y }`; a uniform image trims to 1×1 | `tolerance` 0..=255 |
| `rotateRgba(image, { degrees })` | 90 / 180 / 270° clockwise; 90 and 270 swap width/height | other degrees → `INVALID_OPTION` |
| `flipRgba(image, { axis = 'horizontal' })` | Mirror horizontally or vertically | bad axis → `INVALID_OPTION` |
| `compositeRgba(base, overlay, { gravity, x, y, opacity = 1 })` | Source-over in straight RGBA: `out = sa·src + (1−sa)·dst`, rounded per channel; `gravity` anchors the overlay (9 positions), `x`/`y` are offsets from the anchor (or the absolute top-left without gravity); overlay pixels outside are clipped | `opacity` 0..=1 clamped; both images guarded |
| `blurRgba(image, { sigma })` | Separable Gaussian on premultiplied alpha (transparent pixels never bleed colour), edge-clamped; wasm32 SIMD128 `f32x4` tap loops + SIMD128 `finish_row` (un-premultiply four channels at once), one f32 plane (16 B/px) + two row buffers | `sigma` 0..=64 clamped, `0` = copy |
| `sharpenRgba(image, { sigma = 1, amount = 1 })` | Unsharp mask `orig + amount·(orig − blur)` on premultiplied channels, alpha unchanged | `sigma` 0.1..=10, `amount` 0..=10 |
| `grayscaleRgba(image)` | `0.2126 R + 0.7152 G + 0.0722 B`, alpha preserved | `maxPixels` |
| `convertIccToSrgb(image, icc)` | 8-bit RGBA ICC profile → sRGB via moxcms; alpha passes through untouched | profile 1 byte .. 4 MiB (`INVALID_OPTION`), unparsable → `DECODE_FAILED`, untransformable → `UNSUPPORTED_OPTION` |

Every function returns `{ rgba, width, height }` (except `trimRgba`, which adds `x`/`y`), validates
its options in JS and again in Rust, and reports failures as `CodecError`. Memory: `blur`/`sharpen`
keep one premultiplied f32 plane (16 bytes/pixel) plus two row buffers and write straight to the
RGBA8 output (blur at σ ≥ 8 uses two f32 planes, 32 bytes/pixel, for the sliding-window box
passes); `composite` copies the base (4 bytes/pixel). `opsCodec('blur', { sigma: 4 })` returns a `WorkerCodecDescriptor` for any
operation (`crop`, `trim`, `rotate`, `flip`, `composite`, `blur`, `sharpen`, `grayscale`, `icc`).

### WebGPU accelerator — `/webgpu` (opt-in)

```ts
import { probeWebGpu, createWebGpuAccelerator } from '@gkzlabs/image-codecs/webgpu';
import { fromRgba } from '@gkzlabs/image-codecs/pipeline';

const probe = await probeWebGpu();                 // default rejects software / SwiftShader adapters
if (probe.supported) {
  const gpu = await createWebGpuAccelerator({
    onFallback: (reason, op) => console.warn('webgpu → wasm', reason, op),
  });
  const avif = await fromRgba(imageData, { accelerator: gpu })
    .resize({ width: 1920, height: 1080, linearLight: true })  // GPU resize = linear-light resampler
    .blur({ sigma: 4 })
    .sharpen({ sigma: 1, amount: 1 })
    .composite(watermark, { gravity: 'bottom-right', opacity: 0.8 })
    .encode('avif', { quality: 75 });
  gpu.dispose();
}
```

* **Zero-impact**: no WASM, no runtime dependencies, no `eval`/`new Function` (WGSL is plain
  string source) — `/pipeline` does not import `/webgpu` at all; you pass the accelerator object.
* **Probe first**: `probeWebGpu()` checks for `navigator.gpu`, requests an adapter **without**
  creating a device and rejects `isFallbackAdapter` / software adapters (`swiftshader`,
  `llvmpipe`, …) by default — they are slower than our SIMD128 WASM. Pass
  `rejectFallbackAdapter: false` to allow them.
* **GPU-resident runs**: consecutive GPU-capable steps (`resize`, `blur`, `sharpen`, `grayscale`,
  `rotate`, `flip`, `crop`, `composite`) share one upload, one command encoder and one readback;
  `quantize`, `trim`, `convertIcc`, custom steps and encoders are WASM-only and split runs.
  All per-run GPU buffers are destroyed after the readback; compiled pipelines are cached per
  device in a `WeakMap`.
* **Auto-fallback** (never throws in `fallback: 'auto'`): `'unsupported'` (no WebGPU / no
  adapter), `'software-adapter'`, `'below-threshold'` (default: a single op needs ≥ 2 000 000
  pixels, a chained run ≥ 500 000 — override with `minPixelsSingleOp` / `minPixelsChained`),
  `'exceeds-limits'` (buffers above `device.limits`), `'device-lost'` (observed on `device.lost`),
  `'unsupported-op'`. With `fallback: 'strict'` the accelerator throws
  `CodecError('WEBGPU_UNAVAILABLE')` instead.
* **Determinism**: Rust WASM = bit-exact deterministic everywhere. The WebGPU path is opt-in and
  **visually identical (≤ 1 LSB per channel)** — GPU floating-point rounding differs from the
  Rust SIMD128 order. `resize` on the GPU implements the **linear-light** resampler
  (`linearLight: true`, ≤ 1 LSB vs `/resize`); the default sRGB resize uses
  `fast_image_resize`'s fixed-point kernels and stays on WASM (`unsupported-op`).
* **Dispose**: `accelerator.dispose()` releases its device (a `device` you passed in is never
  destroyed). See [docs/RFC-webgpu.md](docs/RFC-webgpu.md) for shader/limits details.

### SVG → RGBA — `/svg`

```ts
import { rasterizeSvg, svgCodec } from '@gkzlabs/image-codecs/svg';

const { rgba, width, height } = await rasterizeSvg(svgMarkup, {
  width: 640, height: 360, fitTo: 'contain', background: [255, 255, 255, 255],
});
const fromBytes = await rasterizeSvg(new TextEncoder().encode(svgMarkup), { width: 128 });
```

| Option | Default | Notes |
| --- | ---: | --- |
| `width`, `height` | `0` (unspecified) | Requested canvas; `0`/omitted is derived from the SVG aspect ratio |
| `fitTo` | `'contain'` when a size is given, else `'original'` | `'original'` = intrinsic size; `'contain'` = scale to fit inside the box, centred (letterboxed); `'stretch'` = exact `width × height`; `'cover'` = scale to cover, centred, cropped |
| `background` | `null` (transparent) | `[r, g, b, a]` painted under the SVG |
| `maxPixels` | 50 000 000 | Checked on the **output** canvas before the pixmap is allocated |

Supported SVG: paths, basic shapes, gradients, patterns, clip paths, masks and filters (resvg 0.51
with `default-features = false`). **Not** rendered: text (no font database is compiled in) and
embedded raster images (`<image href="data:…">`), plus gzip-compressed `.svgz` input. Invalid
markup → `DECODE_FAILED`; an SVG without a usable size → `DECODE_FAILED`; oversized canvas →
`TOO_MANY_PIXELS`. Pixels come out straight (non-premultiplied) RGBA8. `svgCodec({ width, height,
fitTo, background })` returns the `WorkerCodecDescriptor` (`rasterize_svg` returns `u32 LE width |
u32 LE height | RGBA`).

### Pipeline — `fromRgba(image).pipe(step).encode(encoder)`

`@gkzlabs/image-codecs/pipeline` is pure TypeScript with **no WASM of its own**. It queues steps,
runs them in order on one decoded buffer and only imports the codec module a step needs when the
pipeline executes:

```ts
import { fromRgba } from '@gkzlabs/image-codecs/pipeline';
import { pngCodec } from '@gkzlabs/image-codecs/png';

// resize (Lanczos3) → quantize 256 → indexed PNG
const out = await fromRgba(imageData)
  .resize({ width: 1280 })                                // /resize step
  .quantize({ colors: 256, dither: 'floyd-steinberg' })   // /quantize step
  .encode('png');                                         // quantized → indexed PNG

// equivalent, step-object / custom function style
const out2 = await fromRgba(imageData)
  .pipe('resize', { width: 1280 })
  .pipe((image) => image)                                 // custom step: { rgba|palette+indices, width, height }
  .pipe({ op: 'quantize', options: { colors: 128 } })
  .encode(pngCodec({ level: 1 }));

const rgba = await fromRgba(imageData).resize({ width: 640 }).toRgba();     // Uint8RgbaImage
const q = await fromRgba(imageData).resize({ width: 640 }).toIndexed();     // QuantizedImage

// SVG source + /ops steps: every step runs on the same decoded buffer
import { fromSvg } from '@gkzlabs/image-codecs/pipeline';
const logo = await fromSvg(svgMarkup, { width: 640, fitTo: 'contain', background: [255, 255, 255, 255] })
  .resize({ width: 320 })                                           // /resize
  .composite(watermark, { gravity: 'bottom-right', x: -8, y: -8, opacity: 0.8 }) // /ops
  .sharpen({ sigma: 1, amount: 0.8 })                               // /ops
  .encode('avif', { quality: 55, speed: 8 });
```

| `encode(target, options?)` target | Behaviour |
| --- | --- |
| `'png'` (default) | Quantized pipeline → `encodePngIndexed` (color type 3); RGBA pipeline → `encodePng`. |
| `'jpeg'` / `'avif'` | Expands a quantized pipeline back to RGBA (palette lookup, pure TS) then encodes. |
| `pngCodec()` / `jpegCodec()` / `avifCodec()` / `lanczos3Codec()` descriptors | Uses the descriptor's `format` and merges `descriptor.options` under `options`. |
| `createPngEncoder()` / `createJpegEncoder()` / any `{ format, encode }` | Calls the encoder's own `encode()`; a `png` encoder receives the indexed image directly. |

Steps run in the order added. A `resize` after `quantize` expands the palette to RGBA
automatically. Every terminal call (`encode`, `toRgba`, `toIndexed`) runs the steps once; the
pipeline object is reusable. `steps` exposes the queued steps for introspection, and bad input
(unknown op, non-object options) throws `CodecError` `INVALID_OPTION`.

v0.3.0 adds `fromSvg(svg, options)` as a lazy source and the `/ops` steps — `crop(options)`,
`trim(options?)`, `rotate({ degrees })`, `flip({ axis }?)`, `composite(overlay, options?)`,
`blur({ sigma })`, `sharpen({ sigma?, amount? })`, `grayscale(options?)`,
`convertIcc(icc, options?)` — usable as methods, through `pipe('crop', options)` / `pipe('blur', …)`
or as step objects `{ op, options }`. Ops steps need RGBA, so after `quantize` the palette is
expanded first; a later `quantize` re-quantizes. `trim`'s offset (`x`/`y`) is dropped by the
pipeline (the image simply shrinks). `blur` requires `sigma`; `trim`/`flip`/`sharpen`/`grayscale`
accept omitted options.

### 2. Web Worker: share one `WebAssembly.Module`

Compile once on the main thread (or in one worker) and hand the module to every worker — a
structured-cloned `WebAssembly.Module` is shared, not re-downloaded or re-compiled:

```ts
import { jpegCodec } from '@gkzlabs/image-codecs/jpeg';

const descriptor = jpegCodec({ quality: 75 });
const module = await WebAssembly.compile(
  await (await fetch(descriptor.wasm as string)).arrayBuffer(),
);

worker.postMessage({ module, width, height, buffer: rgba.buffer }, [rgba.buffer]);
```

```js
// worker.js (module worker)
self.onmessage = async (event) => {
  const { module, width, height, buffer } = event.data;
  const { encodeJpeg } = await import('/node_modules/@gkzlabs/image-codecs/dist/jpeg.js');
  const out = await encodeJpeg({ rgba: new Uint8Array(buffer), width, height }, { wasm: module });
  self.postMessage({ out }, [out.buffer]);
};
```

The descriptor is what `@gkzlabs/image-compression` v2.1+ consumes (see [Worker descriptors](#worker-descriptors)).

### 3. Node.js: `BufferSource`

```ts
import { readFile } from 'node:fs/promises';
import { encodePng } from '@gkzlabs/image-codecs/png';

// a) default: the bundled WASM is read from disk for you (file:// URL)
const png = await encodePng(image);

// b) explicit BufferSource — works in bundled/edge builds with no fs access
const wasm = await readFile('./node_modules/@gkzlabs/image-codecs/dist/wasm/png/png_bg.wasm');
const png2 = await encodePng(image, { wasm });

// c) pre-compiled module
const module = await WebAssembly.compile(wasm);
const png3 = await encodePng(image, { wasm: module });
```

`WasmSource = string | URL | Response | ArrayBuffer | ArrayBufferView | WebAssembly.Module`.

```ts
import { init } from '@gkzlabs/image-codecs/png';

await init(module); // WebAssembly.Module (or URL / string / Response / BufferSource)
const png4 = await encodePng(image); // reuses the instance — no re-instantiation
```

### Sharing a compiled module — `init(source?)`

Every WASM subpath (`/avif`, `/png`, `/jpeg`, `/resize`, `/quantize`, `/ops`, `/svg`) exports
`init(source?) → Promise<void>` as an optional pre-initialiser. It accepts a pre-compiled
`WebAssembly.Module` (compile once — it can be structured-cloned to Workers), a URL / string /
`Response` / `BufferSource`, or nothing for the bundled default. It is **idempotent and
concurrency-safe**: the first call starts loading and concurrent or later calls reuse the same
load promise/instance (no second instantiation, no extra WASM memory). `encode*()` and
`resizeRgba()` keep lazy auto-init and the `{ wasm, glueUrl }` overrides when `init()` is not used.

```ts
// main thread
import { init as initAvif, avifCodec } from '@gkzlabs/image-codecs/avif';

const module = await WebAssembly.compile(avifBytes);
await initAvif(module);
const descriptor = avifCodec({ wasm: module }); // WorkerPool / WorkerCodecDescriptor: no recompile per worker
```

The package also exports the raw assets so `import.meta.resolve()` / bundler asset imports work
without hitting `ERR_PACKAGE_PATH_NOT_EXPORTED`:

```ts
import.meta.resolve('@gkzlabs/image-codecs/wasm/avif/avif_bg.wasm'); // → dist/wasm/avif/avif_bg.wasm
import.meta.resolve('@gkzlabs/image-codecs/wasm/avif/avif.js');     // glue ES module
```

`./dist/wasm/*` is also exported as an alias for older import paths.

### 4. Edge / Cloudflare Workers

No `fs` is touched when you pass bytes or a module. Import the `.wasm` as compiled WASM and hand
it over:

```ts
import { encodeAvif } from '@gkzlabs/image-codecs/avif';
import avifWasm from '@gkzlabs/image-codecs/wasm/avif/avif_bg.wasm'; // wrangler `CompiledWasm`

export default {
  async fetch(request: Request) {
    const module = await WebAssembly.compile(avifWasm);
    const out = await encodeAvif(image, { quality: 50, wasm: module });
    return new Response(out, { headers: { 'content-type': 'image/avif' } });
  },
};
```

Deno and Bun work the same as Node (the default loader uses `fs.readFile` for `file:` URLs).

## Use with `@gkzlabs/image-compression`

The optional `./image-compression` subpath adapts these codecs to the pluggable codec contract
of `@gkzlabs/image-compression` (v2.1+; recommended with v3). The core remains independent:
`@gkzlabs/image-compression` does not install this package, and this package does not depend on
the core at runtime.

```bash
npm install @gkzlabs/image-compression @gkzlabs/image-codecs
# optional HEIC engines — install only the one you use
npm install heic2any
# or: npm install libheif-js
```

```ts
import { ImageCompression } from '@gkzlabs/image-compression';
import { createCompressionCodecs } from '@gkzlabs/image-codecs/image-compression';
import { loadHeic2Any } from '@gkzlabs/image-codecs/heic-heic2any';

// Create once per session; reuse `codecs` and `accelerator` across compressions.
const codecSet = await createCompressionCodecs({
  avif: { speed: 8 },
  png: true,
  jpeg: true,
  heic: { engine: 'heic2any', loader: loadHeic2Any },
  webgpu: true,
});

const service = new ImageCompression({
  codecs: codecSet.codecs,
  accelerator: codecSet.accelerator,
});

try {
  const result = await service.compress(file, {
    format: 'image/avif',
    quality: 0.72,
    maxWidthOrHeight: 1920,
    maxSizeMB: 0.5,
  });
} finally {
  service.dispose();
  codecSet.dispose();
}
```

### Encoder presets — fastest or smallest

`createCompressionCodecs({ preset })` tunes all enabled encoders at once. `quality` (0..1) stays
under your control at compression time; presets only trade encoder effort against output size.

| Preset | AVIF | PNG | JPEG | Best for |
| --- | --- | --- | --- | --- |
| `'fast'` | `speed: 10` (fastest, largest) | `level: 0` (`sirocco`, fastest) | `progressive: false`, `4:2:0` (baseline, fastest) | Interactive previews, throughput; ignores file size |
| `'balanced'` (default) | `speed: 6` | `level: 1` (streaming `flate2` + `zlib-rs`) | `progressive: true`, `4:4:4` | General use |
| `'small'` | `speed: 1` (slowest, smallest) | `level: 6` (`zopfli`, seconds — smallest) | `progressive: false`, `4:2:0` (smallest measured) | Archiving, upload limits; ignores encode time |

```ts
// Fast mode: minimise encode time, accept larger files.
const fast = await createCompressionCodecs({ preset: 'fast', avif: true, png: true, jpeg: true });

// Small mode: minimise bytes, accept slower encodes (PNG zopfli can take seconds).
const small = await createCompressionCodecs({ preset: 'small', avif: true, png: true, jpeg: true });

// Per-format options override the preset.
const custom = await createCompressionCodecs({ preset: 'small', avif: { speed: 4 } });

// Optional: compile enabled WASM modules during creation (parallel) so the
// first encode has no main-thread compile latency. Default false.
const warm = await createCompressionCodecs({ preset: 'fast', avif: true, precompile: true });
```

`COMPRESSION_PRESET_DEFAULTS` exports the exact preset values. Explicit per-format options always
win over the preset. For AVIF, `speed` is 1 (slowest/smallest) to 10 (fastest); for PNG, levels
2–6 use zopfli and are much slower than level 0–1. `small` for PNG is still lossless RGBA PNG;
use the `/png` palette path (`colors: 256`) separately when a smaller lossy PNG is acceptable.

**Quality and speed evidence (demo photo, 1376×768, Node 22, RGB SSIM against source):**

| Encoder | Settings | Encode time | Output | SSIM |
| --- | --- | ---: | ---: | ---: |
| `@gkzlabs/image-codecs` JPEG | `fast` preset — baseline 4:2:0, q85 | 16 ms | 188 kB | 0.9683 |
| `@jsquash/jpeg` 2.1.1 | progressive, q85 | 124 ms | 162 kB | 0.9646 |
| `@gkzlabs/image-codecs` AVIF | `fast` preset — speed 10, q85 | 1,250 ms | 128 kB | 0.9694 |

The JPEG fast preset is ~7.7× faster than `@jsquash/jpeg` on this sample **and** has higher
SSIM at the same nominal quality (it trades a larger file for that speed/quality). PNG presets
are lossless (SSIM 1.0). For AVIF, `speed` dominates encode time: on this sample `speed: 10`
at q65 was 1,192 ms (SSIM 0.9458) while q85 was 1,250 ms (SSIM 0.9694) — only ~5% slower for
substantially higher quality, so keep quality around 0.80–0.90 with the `fast` preset instead
of lowering it to chase a few milliseconds. Use `small` when size matters more than time.
These are single-sample measurements for preset tuning, not a universal benchmark — rerun
`bench/compare` for corpus-wide matched-SSIM numbers.

### Bundler-safe HEIC loaders

Optional HEIC peers are never imported by the main adapter entry. Use the dedicated loader
subpaths (literal dynamic imports) or pass a literal loader from your application source:

| Subpath | Loader | Optional peer | Required specifier |
|---|---|---|---|
| `@gkzlabs/image-codecs/heic-heic2any` | `loadHeic2Any` | `heic2any` | `heic2any` |
| `@gkzlabs/image-codecs/heic-libheif` | `loadLibheif` | `libheif-js` | `libheif-js/wasm-bundle` |

```ts
// Equivalent to the dedicated loader, resolved by your app bundler:
createCompressionCodecs({
  heic: { engine: 'heic2any', loader: () => import('heic2any') },
});
```

Do not use a variable specifier (`import(specifier)`) in browser code — bundlers cannot resolve
it and the peer will fail at runtime. Never include the loader subpath when you do not use that
engine: optional peers are not installed automatically.

### Native-first HEIC behavior

`createCompressionCodecs({ heic })` probes `ImageDecoder.isTypeSupported('image/heic')` first.
When native HEIC decoding is available, the HEIC decoder is **not registered**, so Safari and
native-capable browsers do not download or compile WASM. Browsers without `ImageDecoder` —
including older Safari versions — automatically use the configured adapter. Pass
`heic: { engine, loader, force: true }` to force the adapter on a native-capable browser
(debugging/tests).

Manual `createHeicDecoder({ engine, loader })` returns a decoder codec without the native probe;
callers registering it directly must check native support themselves.

### CSP requirements

- `heic2any` (0.0.4): `script-src 'wasm-unsafe-eval' 'unsafe-eval'` (its Emscripten glue calls `new Function`)
- `libheif-js`: `script-src 'wasm-unsafe-eval'`
- AVIF/PNG/JPEG WASM and WebGPU: `script-src 'wasm-unsafe-eval'`; `worker-src 'self'`

### Performance notes

Reuse one `createCompressionCodecs()` result and call `dispose()` (or use `using`) at teardown;
do not create a new codec set per compression. WASM runs on CPU: for interactive UIs use
`preset: 'fast'` (AVIF speed 10) with quality around `0.80–0.90` (lowering quality saves only
~5% on AVIF), and cap dimensions; for archival output use `preset: 'small'` and expect slower
encodes (PNG zopfli especially). Pass `precompile: true` to compile enabled WASM modules in
parallel during creation — this removes the first-encode compile pause on the main thread
(failures fall back to the normal lazy compile path). Native browser encoders
remain faster for WebP/JPEG/PNG when the browser supports them; enable only the formats you need.

## API reference

Every subpath exports:

- a standalone function — `encodeAvif()` / `encodePng()` / `encodeJpeg()` / `resizeRgba()`
- a module pre-initialiser — `init(source?)` (idempotent, accepts `WebAssembly.Module` / URL / string / `Response` / `BufferSource`)
- an encoder factory — `createAvifEncoder(defaults)` → `{ format, mimeType, encode(image, options?) }`
- a worker codec descriptor — `avifCodec(options)` / `pngCodec()` / `jpegCodec()` / `lanczos3Codec()`

Each call also accepts `wasm` and `glueUrl` to override where the WASM comes from; passing them to
`createXEncoder(defaults)` / `xCodec(options)` bakes them into the descriptor.

### `encodeAvif(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `quality` | 50 | 1..100 | Quantizer for color and alpha (clamped) |
| `speed` | 6 | 1..10 | 1 = slowest/smallest … 10 = fastest; 8-bit AV1 output |
| `maxPixels` | 50 000 000 | integer ≥ 1 | Rust guard, source only (omit/`undefined` = default; `0`/fractions rejected) |
| `wasm`, `glueUrl` | bundled | — | Override WASM source |

### `encodePng(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `level` | 1 | 0..6 | 0 = `sirocco` level 1 (fastest); 1 = streaming adaptive filter → `flate2`+`zlib-rs` level 3 (rows are filtered and deflated incrementally — no full filtered image in memory); 2..6 = `zopfli` 3/5/8/12/15 iterations |
| `colors` | — | 2..256 | **Lossy palette mode**: quantize RGBA to at most `colors` entries and write an indexed PNG (color type 3). Omit for lossless RGBA PNG. |
| `dither` | `'floyd-steinberg'` | `'none'` \| `'ordered'` \| `'floyd-steinberg'` \| bool \| 0/1/2 | Dithering for palette mode |
| `maxPixels` | 50 000 000 | > 0 | Rust guard |
| `wasm`, `glueUrl` | bundled | — | Override PNG WASM source |
| `quantizeWasm`, `quantizeGlueUrl` | bundled | — | Override `/quantize` WASM source (palette mode only) |

`image` may be RGBA (`{ rgba, width, height }` / `ImageData`) or **indexed**
(`{ indices, palette, width, height }` — the shape `quantizeRgba()` returns). Lossless mode does
color-type reduction (RGBA → RGB / Gray+Alpha / Gray when possible), adaptive row filters
(None/Sub/Up/Avg/Paeth — Sub/Up/Avg and the min-abs scoring run 16 bytes at a time on wasm32
SIMD128; Paeth runs in two 8-lane i16 halves with mask select; the min-abs score is computed
inside the filter pass without re-reading the row), and only writes `IHDR`/`sRGB`/`IDAT`/`IEND`. Level 1 streams each filtered row straight into
`flate2` + `zlib-rs` (no full filtered image in memory). Palette mode loads the
`/quantize` module on demand, quantizes, then writes the indexed PNG (`IHDR`, `sRGB`, `PLTE`,
`tRNS` if alpha, `IDAT`, `IEND`) — no intermediate file and no extra copy of the pixel buffer.
RGBA output borrows the caller's input buffer (`Cow::Borrowed`) instead of cloning it, and
level 1 filters + deflates one row at a time into `flate2`/`zlib-rs`.

### `encodePngIndexed(image, options?) → Promise<Uint8Array>`

Write an indexed-colour PNG from `{ indices, palette, width, height }` (same options minus
`colors`/`dither`). Bit depth is chosen from the palette size (≤2 → 1-bit, ≤4 → 2-bit, ≤16 → 4-bit,
else 8-bit); a palette index ≥ entry count throws `UNSUPPORTED_OPTION`.

### `quantizeRgba(image, options?) → Promise<QuantizedImage>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `colors` | 256 | 2..256 (`0` = 256) | Maximum palette entries (after compaction, unused/double entries are dropped) |
| `dither` | `'floyd-steinberg'` | `'none'` \| `'ordered'` \| `'floyd-steinberg'` \| `false` \| `true` \| 0/1/2 | `false`/`'none'`/`0` disables dithering; `'ordered'` is 2×2 Bayer |
| `maxPixels` | 50 000 000 | > 0 | Rust guard |
| `wasm`, `glueUrl` | bundled | — | Override WASM source |

Returns `{ palette: Uint8Array /* RGBA entries, 4 * colors */, indices: Uint8Array /* width*height */, colors, width, height, hasAlpha }`.
Alpha is quantized too (4-channel K-Means): fully transparent pixels keep `a = 0`, semi-transparent
colours keep per-entry alpha. Images with ≤ `colors` distinct RGBA values skip K-Means and stay
pixel-exact. Deterministic: the same pixels always produce the same palette/indices.

Pipeline inside the module: pixels are counted into a fixed colour grid (RGB 5:5:5 = 32 768 bins
for opaque images, RGBA 4:4:4:4 = 65 536 bins otherwise) carrying exact channel sums, so each bin
is one weighted mean colour; exoquant's variance splitter + 4 K-Means iterations builds the palette from those
weighted points; indices come from a nearest-colour lookup table built once per call (32³ RGB or
16⁴ RGBA cells, integer fixed-point distance `1.0·R² + 1.44·G² + 0.64·B² + 2.0·A²`), never a
per-pixel search. Dither modes operate on the table index: `none` = direct lookup, `ordered` =
2×2 Bayer offset scaled by the palette gap, `floyd-steinberg` = 7/3/5/1 error diffusion in integer
1/16-channel fixed point (alpha is not diffused; fully transparent pixels map to the most
transparent entry).

Helpers: `dequantizeRgba(q) → { rgba, width, height }` (pure TS palette lookup, used by the
pipeline when encoding a quantized image as JPEG/AVIF) and `unpackQuantized(packed, width, height)`
(parses the raw `quantize_rgba` WASM output: `u32 LE palette_count | indices | palette RGBA`).
`QUANTIZE_DEFAULTS`, `QUANTIZE_DITHER_IDS` (`none: 0, ordered: 1, 'floyd-steinberg': 2`),
`QUANTIZE_SIGNATURE` are exported for descriptor-style callers.

### `fromRgba(image)` / `fromSvg(svg, options)` — pipeline API

See [Pipeline](#pipeline--fromrgbaimagepipestepencodeencoder) in the quick start. Type surface:
`Pipeline` with `resize()`, `quantize()`, `crop()`, `trim()`, `rotate()`, `flip()`,
`composite()`, `blur()`, `sharpen()`, `grayscale()`, `convertIcc()`, `pipe(step | op, options?)`,
`toRgba()`, `toIndexed()`, `encode(target?, options?)`, `steps`; `PipelineStep` =
`{ op: 'resize' | 'quantize' | 'crop' | 'trim' | 'rotate' | 'flip' | 'composite' | 'blur' |
'sharpen' | 'grayscale' | 'icc', options }` or `(image) => image | Promise<image>`;
`PipelineEncodeTarget` = `'png' | 'jpeg' | 'avif'` | `CodecEncoder` | `WorkerCodecDescriptor`.
`src/pipeline.ts` has no static imports of codec modules (checked by a unit test: every import of
`resize`/`quantize`/`png`/`jpeg`/`avif`/`ops`/`svg` is an `await import()` inside a step) and is
fully tree-shakeable.

### `encodeJpeg(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `quality` | 75 | 1..100 | |
| `progressive` | `true` | bool | Progressive scan (SOF2) |
| `chromaSubsampling` | `'4:4:4'` | `'4:4:4'` \| `'4:2:0'` | 4:2:0 halves chroma resolution |
| `maxPixels` | 50 000 000 | > 0 | Rust guard |
| `wasm`, `glueUrl` | bundled | — | Override WASM source |

Optimized Huffman tables are always on; width and height must fit in `u16` (≤ 65535). The default `maxDimension: 65_535` already rejects larger inputs with `INVALID_DIMENSIONS`; if you raise `maxDimension` above 65 535 the JPEG encoder itself rejects the image with `UNSUPPORTED_OPTION`.

### `resizeRgba(image, options) → Promise<{ rgba, width, height }>`

| Option | Default | Notes |
| --- | --- | --- |
| `width`, `height` | — | Give both, or one — the other follows the aspect ratio |
| `filter` | `'lanczos3'` | `'lanczos3'` \| `'mitchell'` \| `'bilinear'` |
| `linearLight` | `false` | Gamma-correct resampling (sRGB → linear f32 → sRGB) |
| `maxPixels` | 50 000 000 | Applies to source **and** destination |
| `wasm`, `glueUrl` | bundled | Override WASM source |

Alpha is premultiplied during resampling in both pipelines. The sRGB path is `fast_image_resize`
SIMD128 (`only_u8x4`); linear light is a separable f32 convolution in `crates/resize/src/linear.rs`
that streams source rows on demand through a small ring buffer of vertically-needed taps — no
full f32 planes, so 1080p half-size peaks at 11.9 MB of WASM memory and runs faster than the
sRGB path (16.2 vs 22.6 ms), with output bit-identical to the former two-plane version.

### `createCodecs()` — lazy registry

```ts
import { createCodecs } from '@gkzlabs/image-codecs';

const codecs = createCodecs();
codecs.loaded();                              // []
await codecs.png.encode(image);
codecs.loaded();                              // ['png']
await codecs.resize.resize(image, { width: 640 });
codecs.loaded();                              // ['png', 'rgba']
```

### Worker descriptors

```ts
import { avifCodec, jpegCodec, lanczos3Codec, pngCodec } from '@gkzlabs/image-codecs';

avifCodec({ quality: 50, speed: 6 });
// {
//   kind: 'worker-wasm',
//   format: 'avif',
//   mimeType: 'image/avif',
//   glueUrl: '…/wasm/avif/avif.js',        // importable ES module
//   wasm: '…/wasm/avif/avif_bg.wasm',      // URL (or bytes / WebAssembly.Module if overridden)
//   entry: 'encode_avif',
//   guard: 'check_dimensions',
//   signature: ['rgba', 'width', 'height', 'quality', 'speed', 'maxPixels'],
//   options: { quality: 50, speed: 6, maxPixels: 50000000 },
// }
```

Worker-side contract (what a `WorkerPool` does with a descriptor):

```js
const glue = await import(descriptor.glueUrl);
await glue.default({ module_or_path: wasmBytesOrModule }); // Module → no recompile
glue.check_dimensions(width, height, maxPixels);            // Rust guard, before pixel copy
const out = glue[descriptor.entry](...argsInSignatureOrder); // → Uint8Array
```

Signatures:

| Descriptor | `entry` | `signature` |
| --- | --- | --- |
| `avifCodec()` | `encode_avif` | `rgba, width, height, quality, speed, maxPixels` |
| `pngCodec()` | `encode_png` | `rgba, width, height, level, maxPixels` |
| `pngCodec({ indexed: true })` | `encode_png_indexed` | `indices, palette, width, height, level, maxPixels` |
| `jpegCodec()` | `encode_jpeg` | `rgba, width, height, quality, progressive, chroma444, maxPixels` |
| `lanczos3Codec()` | `resize_rgba` | `rgba, srcWidth, srcHeight, dstWidth, dstHeight, filter, linearLight, maxPixels` |
| `quantizeCodec()` | `quantize_rgba` | `rgba, width, height, maxColors, dither, maxPixels` |
| `opsCodec('blur', { sigma })` | `blur_rgba` | `rgba, width, height, sigma, maxPixels` |
| `opsCodec('sharpen', { sigma, amount })` | `sharpen_rgba` | `rgba, width, height, sigma, amount, maxPixels` |
| `opsCodec('crop', …)` | `crop_rgba` | `rgba, width, height, x, y, outWidth, outHeight, maxPixels` |
| `opsCodec('trim', { tolerance })` | `trim_rgba` | `rgba, width, height, tolerance, maxPixels` |
| `opsCodec('rotate', { degrees })` | `rotate_rgba` | `rgba, width, height, degrees, maxPixels` |
| `opsCodec('flip', { axis })` | `flip_rgba` | `rgba, width, height, vertical, maxPixels` |
| `opsCodec('composite', { x, y, opacity })` | `composite_rgba` | `base, baseWidth, baseHeight, overlay, overlayWidth, overlayHeight, x, y, opacity, maxPixels` |
| `opsCodec('grayscale')` | `grayscale_rgba` | `rgba, width, height, maxPixels` |
| `opsCodec('icc')` | `convert_icc_to_srgb` | `rgba, width, height, icc, maxPixels` |
| `svgCodec({ width, height, fit, background })` | `rasterize_svg` | `svg, width, height, fit, background, maxPixels` |

Ops descriptors use `format: 'rgba'`, `mimeType: null`; `trim_rgba` returns `u32 LE x, y, w, h |
pixels`, `svgCodec` uses `format: 'svg'`, `mimeType: 'image/svg+xml'` and `rasterize_svg` returns
`u32 LE width | u32 LE height | pixels`.

Resize `filter` ids: `0` Lanczos3, `1` Mitchell, `2` Bilinear. Geometry options are per-job;
`lanczos3Codec({ filter, linearLight, maxPixels })` sets the non-geometry defaults.

Quantize: `dither` is numeric for workers — `0` none, `1` ordered, `2` Floyd–Steinberg
(`quantizeCodec({ colors: 256, dither: 'floyd-steinberg' })` sets `options.dither = 2`). The
`quantize_rgba` export returns the packed buffer `u32 LE palette_count | indices | palette RGBA`;
parse it with `unpackQuantized(bytes, width, height)` from `/quantize`. A lossy-PNG worker job is
two descriptors on one pool: `quantizeCodec()` → `pngCodec({ indexed: true })`.

### Errors

Every failure is a `CodecError` (`instanceof Error`) with a stable `code`:

| `code` | When |
| --- | --- |
| `INVALID_DIMENSIONS` | width/height is 0, negative, NaN, fractional, > 2³²−1, not a number, or exceeds `maxDimension` (default 65 535 per side) |
| `TOO_MANY_PIXELS` | `width * height` exceeds `maxPixels` (default 50 000 000) — source or resize destination |
| `BUFFER_LENGTH_MISMATCH` | `rgba.length !== width * height * 4` |
| `UNSUPPORTED_OPTION` | value not supported by the codec (e.g. unknown filter id, or JPEG dimension > 65 535 when `maxDimension` was raised above 65 535; with the default `maxDimension` it is rejected earlier as `INVALID_DIMENSIONS`) |
| `INVALID_OPTION` | bad JS option (non-finite number, unknown filter name, resize without width/height, missing image object) |
| `MEMORY_BUDGET_EXCEEDED` | estimated peak WASM memory of the operation exceeds `maxMemoryBytes` (default 256 MiB) — rejected before pixels are copied, or on a fallible Rust allocation |
| `ENCODE_FAILED` | the underlying encoder returned an error |
| `DECODE_FAILED` | input could not be decoded — malformed SVG, an SVG without a usable size, or an unparsable ICC profile |
| `WASM_LOAD_FAILED` | glue import / WASM fetch or instantiation failed |

Indexed PNG input errors use the same codes: wrong `indices` / `palette` length →
`BUFFER_LENGTH_MISMATCH`; empty palette, more than 256 entries or an out-of-range index →
`UNSUPPORTED_OPTION`. Ops: out-of-bounds crop / bad degrees / bad gravity / bad opacity or
sigma → `INVALID_OPTION`; `trim_rgba`'s over-long input → `TOO_MANY_PIXELS` / length checks like
the codecs. SVG: bad or empty markup → `DECODE_FAILED`/`INVALID_OPTION`, bad `fitTo` or
`background` → `INVALID_OPTION`, bad `width`/`height` → `INVALID_DIMENSIONS`, oversized output →
`TOO_MANY_PIXELS`. Pipeline errors are `CodecError` too (`INVALID_OPTION` for unknown steps or
bad step results, plus whatever the failing step throws).

## Benchmarks

Measured on the 1920×1080 CC0 photograph `photo-1920x1080` (Apple M4 10-core, 24 GB RAM, macOS 27.2.1, Node.js 22.22.3 / Chromium 159). Lossy encoders (AVIF speed 6, JPEG, Canvas JPEG) are bisected per encoder to matched **SSIM 0.95** for fair size comparison; all `@gkzlabs/image-codecs` outputs are bit-exact deterministic. Full methodology, p95, PSNR, WASM memory, browser heap, cold-start split and capability-only rows: [`bench/COMPARISON.md`](./bench/COMPARISON.md) · internal micro-benchmarks: [`BENCHMARKS.md`](./BENCHMARKS.md).

### Speed, Size & Peak Memory (1080p)

| Task | `@gkzlabs/image-codecs` | `@jsquash/*` | Browser `Canvas2D` | Notes |
|---|---|---|---|---|
| **AVIF** (speed 6) | **10134 ms** · 164.4 kB · 142.3 MB RSS | 928.5 ms · 167.9 kB · 198.1 MB RSS | N/A | Matched SSIM 0.9517 vs 0.9492; `@gkzlabs` slower but lower Peak RSS |
| **JPEG** | **44.3 ms** · 354.2 kB · 103.8 MB RSS | 193.1 ms · 257.6 kB · 111.4 MB RSS | 10.6 ms · 294.7 kB | Canvas includes `putImageData` + `convertToBlob`; matched SSIM ~0.95 |
| **PNG** (lossless) | **122.5 ms** · 2656.5 kB · 119.7 MB RSS | 1610.5 ms · 2435.8 kB · 166.9 MB RSS | 49.5 ms · 3457.9 kB | `@gkzlabs` l1 vs `@jsquash/png`+`oxipng` l2 (`@gkzlabs` l2 zopfli: 19.9 s / 2443.7 kB) |
| **Resize** (Lanczos3, 1080p → 720p) | **24.0 ms** · 128.4 MB RSS | 61.5 ms · 193.0 MB RSS | 11.5 ms | sRGB; linear-light also built in (32.9 ms); Canvas = upload+`drawImage`+`getImageData` |

### Bundle Size (`.js` + `.wasm` + Runtime Deps)

| Subpath | `@gkzlabs/image-codecs` (Brotli) | `@jsquash/*` (Brotli) | Runtime Deps (`@gkzlabs` / `@jsquash`) |
|---|---:|---:|---|
| `/avif` | **271.9 kB** | 835.0 kB | **0** / `wasm-feature-detect` |
| `/png` | **105.2 kB** | 139.1 kB (`png`+`oxipng` l2) | **0** / `wasm-feature-detect` |
| `/jpeg` | **25.5 kB** | 59.5 kB | **0** / 0 |
| `/resize` | 34.2 kB | 21.0 kB | **0** / 0 |

> `@jsquash/resize` is smaller than our `/resize` bundle — reported as-is — but our sRGB Lanczos3 is 2.6× faster in Node and peak RSS is 35% lower. `@jsquash/avif` is 2.5× faster than our AVIF at matched SSIM, while our Peak RSS is 28% lower, our bundle is 3.1× smaller and we have 0 runtime deps. `@gkzlabs` PNG level 1 is smaller and faster than Canvas2D; our zopfli level 2 is much slower than `oxipng` level 2 for comparable size.

Scope of this comparison: 1080p `photo-1920x1080` primary tables + `ui-1920x1080` quantize capability row; 4K and hardware WebGPU rows were not part of this run (see `bench/COMPARISON.md`). Reproduce with `cd bench/compare && npm ci && node corpus/prepare.mjs && npm run full`.

## Stability & SemVer Policy

Starting with **`v1.0.0`** this project follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) strictly:

- **MAJOR (`2.0.0`)** — any breaking change to the public API, `CodecErrorCode` values/semantics, option names/defaults that change output, or a change to a locked deterministic output hash. The golden SHA-256 contract lives in [`tests/fixtures/golden-hashes-v1.0.json`](./tests/fixtures/golden-hashes-v1.0.json) (AVIF, JPEG, PNG levels/indexed, resize sRGB/linear-light, quantize, ops, SVG, pipeline) and is enforced by `tests/determinism.spec.ts`.
- **MINOR (`1.x.0`)** — backwards-compatible additions only: new subpaths/APIs, new optional options (existing defaults and outputs unchanged), performance improvements that keep every locked output hash identical, documentation and benchmark updates.
- **PATCH (`1.0.x`)** — backwards-compatible bug/security fixes that keep the public API and deterministic outputs unchanged (a bug fix that must change a locked output is treated as MAJOR and documented in `CHANGELOG.md`).

**Public API surface (frozen at 1.0.0):** the package export map subpaths (`.`, `/avif`, `/png`, `/jpeg`, `/resize`, `/quantize`, `/ops`, `/svg`, `/pipeline`, `/webgpu`, `/wasm/*`, `/dist/wasm/*`, `/package.json`; additive in 1.1.0: `/image-compression`, `/heic-heic2any`, `/heic-libheif`; additive in 1.2.0: `COMPRESSION_PRESET_DEFAULTS` on `/image-compression`), every runtime export of those modules (locked in [`tests/fixtures/api-runtime-v1.0.json`](./tests/fixtures/api-runtime-v1.0.json)), every exported TypeScript type/interface (`CommonOptions`/`GuardOptions`, codec options, `WorkerCodecDescriptor`, `CodecErrorCode`, `WasmSource`, pipeline and WebGPU types), the guard contract (`maxPixels` 50 000 000, `maxDimension` 65 535, `maxMemoryBytes` 256 MiB defaults; `INVALID_OPTION`, `TOO_MANY_PIXELS`, `INVALID_DIMENSIONS`, `MEMORY_BUDGET_EXCEEDED`), and deterministic outputs for the same input/options/version. `dist/utils.js`/`dist/types.js` are internal and not exported; `@jsquash` compatibility is through `WorkerCodecDescriptor` (tested with `@gkzlabs/image-compression` v2.1.0 contract).

**Package format:** ESM-only (`"type": "module"`, `exports` map with per-subpath `types` + `default`, `sideEffects: false`, Node ≥ 18 / browsers / bundlers; no CJS build — use dynamic `import()` from CommonJS). `publint` + `attw --profile esm-only` pass in CI.

**`/webgpu` status:** opt-in accelerator, not required for correctness. It targets real hardware WebGPU adapters only (`probeWebGpu()` rejects software adapters by default; `probeWebGpu({ rejectFallbackAdapter: false })` to allow), automatically falls back to Rust WASM when WebGPU is missing/unsupported/lost or the image is small, and GPU output is visually identical (≤ 1 LSB) rather than bit-exact. The deterministic bit-exact guarantee applies to the WASM paths; `/webgpu` APIs may gain hardware/feature support in minor releases without changing WASM outputs.

**Release integrity:** releases are tagged on `main` after all gates pass and published to npm via Trusted Publishing (OIDC) with SLSA provenance; see `SECURITY.md` for the vulnerability policy and supported versions.

## CSP and bundlers

| Environment | Verified | Notes |
| --- | --- | --- |
| Browser native ESM | CI: Playwright Chromium, Firefox, WebKit | page loads `dist/*.js` over HTTP; CSP is exactly `script-src 'self' 'wasm-unsafe-eval'` (no `'unsafe-eval'`) |
| Web Worker (module worker) | CI: Playwright | worker gets a `WebAssembly.Module` via `postMessage` — no recompile |
| Node 18/20/22/24, Bun, Deno | CI (Node 24) + local (Node 22) | `file:` URLs read with `fs.readFile`; bytes/`Response`/`Module` accepted |
| Cloudflare Workers | same code path as Node with bytes/Module | no `fs` touched when you pass a `WebAssembly.Module` or `ArrayBuffer` |
| Bundlers (Vite/Rollup/webpack/esbuild) | instructions below | the loader takes explicit URLs; no bundler plugin needed |

CSP header needed:

```
Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'
```

No `'unsafe-eval'`, no `new Function`, no blob-URL code. If your page sets `worker-src`, allow
`'self'` for your own worker script.

Bundlers: the default URLs are `new URL('./wasm/<codec>/<codec>.js', import.meta.url)` and
`…_bg.wasm`. Vite and webpack 5 recognise that pattern and emit the files. If a bundler rewrites
`import.meta.url` or inlines assets, pass explicit URLs:

```ts
// Vite — package exports cover both the glue and the binary
import pngGlueUrl from '@gkzlabs/image-codecs/wasm/png/png.js?url';
import pngWasmUrl from '@gkzlabs/image-codecs/wasm/png/png_bg.wasm?url';

const png = await encodePng(image, { glueUrl: pngGlueUrl, wasm: pngWasmUrl });
```

Serve `.wasm` with `Content-Type: application/wasm` so browsers can use the streaming compiler.

Palette mode (`encodePng(img, { colors })`) and the pipeline's `quantize` step load one extra
module on first use: `dist/wasm/quantize/quantize.js` + `quantize_bg.wasm` (~27 kB brotli). It is a
dynamic `import()`, so plain imports of `/png` do not fetch it until you actually pass `colors`.

The `/ops` module (`dist/wasm/ops/ops.js` + `ops_bg.wasm`, ~105 kB brotli) is imported on the first
op call or pipeline ops step, and `/svg` (`dist/wasm/svg/svg.js` + `svg_bg.wasm`, ~250 kB brotli) on
the first `rasterizeSvg()` / `fromSvg()` terminal call — all dynamic `import()`, nothing is fetched
statically. The SVG module does **not** fetch fonts or external resources.

## Limits: `maxPixels`, `maxDimension`, `maxMemoryBytes`

Every codec / op / resize / SVG options object extends `CommonOptions`:

| Option | Default | Rule | Failure |
| --- | ---: | --- | --- |
| `maxPixels` | 50 000 000 | pixel count `width * height` (source and resize destination) | `TOO_MANY_PIXELS` |
| `maxDimension` | 65 535 | width and height per side (source and output) — caps extreme-aspect strips | `INVALID_DIMENSIONS` (`… exceeds maxDimension of 65535 pixels`) |
| `maxMemoryBytes` | 256 MiB (268 435 456) | estimated peak WASM memory in bytes for the op | `MEMORY_BUDGET_EXCEEDED` |

All three are validated in JS (`undefined` = default, otherwise a finite integer ≥ 1 —
`0`, `0.5`, negative, `NaN`, `Infinity` throw `INVALID_OPTION`) and enforced again in Rust
before any allocation. The JS pre-flight mirrors the Rust formulas and rejects over-budget work
in under a millisecond, **before** pixel bytes are copied into WASM memory.

```ts
await encodePng(image, { maxPixels: 4096 * 4096 });            // TOO_MANY_PIXELS
await encodePng(wideStrip, { maxDimension: 65_535 });          // INVALID_DIMENSIONS (default)
await encodePng(bigImage, { level: 2, maxMemoryBytes: 1 << 28 }); // MEMORY_BUDGET_EXCEEDED if estimate > 256 MiB

// 4K images need an explicit raised budget for AVIF and lossless PNG level 2–6:
await encodeAvif(photo4k, { maxMemoryBytes: 512 * 1024 * 1024 }); // estimate 8.29M px → 348.6 MB
await encodePng(photo4k, { level: 2, maxMemoryBytes: 1024 * 1024 * 1024 }); // estimate 647.2 MB
```

**Default budget scope:** every 1080p operation fits the 256 MiB default. At 4K
(8 294 400 px) the `/avif` estimate is 348 553 216 B (~332 MiB) and `/png` level 2–6 is
647 151 616 B (~617 MiB) — both exceed 256 MiB, so the guards reject them until the caller passes
a larger `maxMemoryBytes`. PNG level 0–1, JPEG, resize, quantize, ops and SVG stay under 256 MiB at 4K.

Peak-memory estimates (calibrated against `BENCHMARKS.md`; `px` = width×height pixels):

| Operation | Formula |
| --- | --- |
| `/avif` | `px * 40 + 16 MiB` |
| `/png` level 0–1 (streaming) | `px * 16 + 4 MiB` |
| `/png` level 2–6 (`zopfli`) | `px * 76 + 16 MiB` |
| `/png` indexed / lossy output | `px * 16 + 4 MiB` |
| `/resize` sRGB | `(src_px + dst_px) * 8 + 4 MiB` |
| `/resize` linear light | `(src_px + dst_px) * 16 + tap_bytes + 4 MiB` |
| `/quantize` | `px * 10 + 4 MiB` |
| `/jpeg` | `px * 16 + 4 MiB` |
| `/ops` `blur` / `sharpen` | `px * 28 + 4 MiB` |
| `/ops` crop / trim / rotate / flip / grayscale | `px * 16 + 4 MiB` |
| `/ops` composite | `(base_px + overlay_px) * 16 + 4 MiB` |
| `/ops` ICC → sRGB | `px * 20 + 4 MiB` |
| `/svg` rasterize | `dst_px * 10 + 4 MiB` |

Example: a 12M-pixel image passes `maxPixels` but PNG `level: 2` needs
`12M * 76 + 16 MiB ≈ 929 MB` → rejected with `MEMORY_BUDGET_EXCEEDED` in ≈0.2 ms instead
of an OOM trap. Workers get the same values because `WorkerCodecDescriptor.options` carries
`maxDimension` / `maxMemoryBytes` and the descriptor `signature` lists them.

`check_dimensions(width, height, maxPixels)` is kept as the cheap 3-argument WASM guard for
`WorkerCodecDescriptor` compatibility (`guard: 'check_dimensions'`); the full limits run inside
the Rust entry points (and in the JS wrapper before loading/copying).

The `ops` Gaussian plane keeps ~16 bytes of f32 scratch per source pixel in addition to the
input/output image (blur at σ ≥ 8 uses two planes). Linear-light resize builds two flat CSR tap
tables (`starts`, `offsets`, `weights` — 3 allocations per axis, `try_reserve_exact`) and streams
source rows through a ring buffer of vertical taps; 1080p half-size peaks at 11.9 MB instead of
59.3 MB, and 1×1 → 65,535×1 stays at ~4.4 MB. The quantizer's fixed histogram grid
costs ~0.5 MB (opaque) or ~1.3 MB (alpha) up to 16M pixels, its nearest-colour table 32 kB (32³)
or 64 kB (16⁴) and the Floyd–Steinberg error buffers two rows of 12 bytes per pixel — no
per-pixel colour map. PNG level 1 streams filtered rows straight into the deflater (no filtered
image in memory, ≈8.3 MB at 1080p) and borrows the caller's RGBA buffer instead of cloning it:
measured peak WASM memory 42.5 → 33.9 → 25.6 MB. `BENCHMARKS.md` records the peak
`memory.buffer.byteLength` for every 1080p case.

The `ops` Gaussian plane keeps ~16 bytes of f32 scratch per source pixel in addition to the
input/output image (blur at σ ≥ 8 uses two planes) — pick `maxPixels` accordingly on
memory-constrained runtimes. Linear-light resize no longer allocates full f32 planes: it
streams source rows through a ring buffer of vertical taps, so 1080p half-size peaks at
11.9 MB instead of 59.3 MB. The quantizer's fixed histogram grid
costs ~0.5 MB (opaque) or ~1.3 MB (alpha) up to 16M pixels, its nearest-colour table 32 kB (32³)
or 64 kB (16⁴) and the Floyd–Steinberg error buffers two rows of 12 bytes per pixel — no
per-pixel colour map. PNG level 1 streams filtered rows straight into the deflater (no filtered
image in memory, ≈8.3 MB at 1080p) and borrows the caller's RGBA buffer instead of cloning it:
measured peak WASM memory 42.5 → 33.9 → 25.6 MB. `BENCHMARKS.md` records the peak
`memory.buffer.byteLength` for every 1080p case.

## Dependencies and licenses

Runtime npm dependencies: **none**. Dev-only: TypeScript, Vitest, Playwright core, publint, attw.

| Crate | Used by | License |
| --- | --- | --- |
| `ravif` → `rav1e` | `/avif` | BSD-3-Clause, BSD-2-Clause |
| `zopfli` | `/png` | Apache-2.0 |
| `sirocco` | `/png` | MIT OR Apache-2.0 |
| `flate2` | `/png` (level 1 streaming) | MIT OR Apache-2.0 |
| `zlib-rs` | `/png` (level 1 deflate backend) | Zlib |
| `crc32fast` | `/png` | MIT / Apache-2.0 |
| `jpeg-encoder` | `/jpeg` | (MIT OR Apache-2.0) AND IJG |
| `fast_image_resize` | `/resize` | MIT OR Apache-2.0 |
| `exoquant` (**vendored**, 0.2.1) | `/quantize` | MIT (© Dennis Ranke) |
| `moxcms` | `/ops` (ICC → sRGB) | BSD-3-Clause OR Apache-2.0 |
| `resvg` / `usvg` / `tiny-skia` | `/svg` | Apache-2.0 OR MIT / Apache-2.0 OR MIT / BSD-3-Clause |
| `wasm-bindgen` | all | MIT OR Apache-2.0 |

`exoquant` 0.2.0 is copied into `crates/quantize/vendor/exoquant` with two small additions: the
colour histogram is a `BTreeMap` (and `Color` derives `Ord`) instead of a `HashMap`, so quantization
is deterministic, and `Histogram::insert_count(color, count)` lets the binned histogram add a
whole bucket in one map lookup. Upstream's optional `random-sample` feature and dev-dependencies
are dropped; the MIT licence text ships next to the code. No other logic differs.

Supply-chain gates: `cargo deny check` (`deny.toml`: RustSec advisories, license allowlist — MIT,
Apache-2.0, BSD-2/3-Clause, ISC, Zlib, plus the IJG notice and Unicode-3.0; GPL/AGPL excluded,
`imagequant` banned by name), `npm audit --omit=dev --audit-level=high`, committed `Cargo.lock` and
`package-lock.json`, npm provenance via GitHub Actions OIDC.

`imagequant` (GPLv3) is **not** used anywhere — palette quantization is `exoquant` (MIT).

## Notes on the original plan

Two libraries from the initial Phase 1 plan cannot be used as-is in a pure-Rust WASM build:

1. **`oxipng` → `libdeflater` → C** — `libdeflate-sys` compiles C with `cc`, which fails for
   `wasm32-unknown-unknown` without a wasm C toolchain (`fatal error: 'string.h' file not found`).
   `crates/png` implements the pure-Rust equivalent in-tree: safe chunk stripping (only
   IHDR/sRGB/IDAT/IEND in Phase 1), lossless color-type reduction, adaptive filters,
   `sirocco`/`zopfli` (`miniz_oxide` in v0.1–0.3). v0.2 adds the indexed writer: color type 3 with `PLTE`/`tRNS`, 1/2/4/8-bit
   packing, palette trimming. Lossless palette reduction of arbitrary RGBA input is achieved by
   `quantizeRgba()`'s exact-palette fast path (≤ `colors` distinct values → no K-Means, no error).
2. **`fast_image_resize` has no linear-light mode** — enabling its `F32x4` pixel type to resample
   in float pulls every pixel type into the artifact (266 kB brotli instead of 25 kB). The sRGB
   path uses the SIMD crate (`only_u8x4`); `linear.rs` implements the linear-light path in f32
   (wasm32 SIMD128 `f32x4` taps, one row accumulator, 256-entry sRGB→linear and 4097-entry
   interpolated linear→sRGB tables instead of per-pixel `powf`).

`wasm-opt -all` (binaryen 134) produces a module `WebAssembly.validate` rejects; the build enables
post-MVP features explicitly and fails the build if validation does not pass.

Phase 3 additions:

3. **`resvg` 0.51 is built with `default-features = false`** — the default feature set pulls
   `text` (harfrust/skrifa/fontdb) and embedded image decoders (GIF/WebP/JPEG), which roughly
   doubles the module. Without them the SVG artifact is ~250 kB brotli and renders shapes, paths,
   gradients, patterns, clips, masks and filters; text and embedded raster images are skipped.
4. **ICC colour management uses `moxcms` 0.9** (BSD-3-Clause OR Apache-2.0) with only its `lut`
   feature: `ColorProfile::new_from_slice()` + `create_transform_8bit(Rgba → Rgba)` to sRGB.
   Profiles are limited to 4 MiB; unparsable profiles → `DECODE_FAILED`. Alpha is copied through
   untouched (colour management does not change opacity).

## Development

```sh
npm ci
npm run build:wasm      # wasm-pack --target web --release + wasm-opt -Oz per crate
npm run test:rust       # cargo test --workspace  (82 workspace tests + 1 vendored exoquant test + 12 exoquant doc-tests = 95)
npm run build           # tsc → dist/ + copy src/wasm → dist/wasm
npm test                # Vitest, Node (108 tests: node/init/determinism/api-surface, incl. golden hashes and API freeze)
npm run test:browser    # builds, then Playwright: PW_BROWSER=chromium|firefox|webkit (11 tests)
npm run test:webgpu     # builds, then WebGPU accelerator spec (3 tests per browser; Chromium gets --enable-unsafe-webgpu)
npm run check:size      # brotli budgets
npm run check:package   # publint + attw (ESM-only profile)
npm run check:deny      # cargo deny check (advisories, licenses, bans, sources)
npm run bench           # writes BENCHMARKS.md
```

Requirements: Rust stable with the `wasm32-unknown-unknown` target, `wasm-pack`, binaryen
(`wasm-opt`) on `PATH` (optional — the build skips optimization if missing), Node ≥ 18. See
[CONTRIBUTING.md](https://github.com/gkzlabs/image-codecs/blob/main/CONTRIBUTING.md) and
[SECURITY.md](https://github.com/gkzlabs/image-codecs/blob/main/SECURITY.md).

## Roadmap

| Phase | Version | Scope |
| --- | --- | --- |
| 1 | v0.1.0 | Core encoders (AVIF/PNG/JPEG) + HQ resize — **done** |
| 2 | v0.2.0 | Lossy PNG 8-bit palette (`/quantize`, `exoquant`), indexed PNG (`encodePngIndexed` + `encodePng({ colors })`), `pipeline` subpath (`fromRgba().pipe().encode()`), worker descriptors `quantizeCodec()` / `pngCodec({ indexed: true })` — **done** |
| 3 | v0.3.0 | Pixel ops (`/ops`: crop, trim, rotate, flip, composite, blur, sharpen, grayscale, ICC → sRGB via `moxcms`), SVG rasterizer (`/svg`, resvg 0.51), pipeline `fromSvg()` + ops steps, worker descriptors `opsCodec()` / `svgCodec()` — **done** |
| 3.1 | v0.4.0 | Performance + resource pass: binned-histogram / LUT quantizer, SIMD128 blur/sharpen on one f32 plane, SIMD128 PNG filters + `sirocco` deflate — **done** |
| 3.2 | v0.5.0 | Optional WebGPU accelerator (`/webgpu`: `probeWebGpu`, `createWebGpuAccelerator`, WGSL compute shaders, GPU-resident pipeline runs, auto-fallback to WASM) — **done** |
| 3.3 | v0.6.0 | Performance pass 2: `wasm-opt -O3` for avif/ops, PNG level 1 streaming `flate2`+`zlib-rs`, SIMD128 quantize LUT / Floyd register diffusion, SIMD128 ops `finish_row` + composite, peak-WASM-memory benchmarks — **done** |
| 3.4 | v0.6.1 | Memory + free-wins pass: linear-light resize row ring-buffer (peak 59.3 → 11.9 MB, −40% time), PNG RGBA borrow (peak 33.9 → 25.6 MB), `svg` `wasm-opt -O3`, AVIF opaque path verified already automatic in ravif — **done** |
| 3.5 | v0.6.2 | WorkerPool support: `init(source?)` on every WASM subpath (accepts `WebAssembly.Module`, idempotent + concurrent dedupe), `./wasm/*` (+ `./dist/wasm/*`) package exports — **done** |
| 3.6 | v0.7.0 | Hardening pass: flat CSR tap table with fallible allocation in linear-light resize (B2); `maxDimension` 65,535 + `maxMemoryBytes` 256 MiB pre-flight guards and `MEMORY_BUDGET_EXCEEDED` across every codec/op (B3) — **done** |
| 4 | v1.0.0 | Benchmarks vs `@jsquash/*` and Canvas2D (SSIM + PSNR, matched SSIM 0.95), API contract lock, SLSA Provenance + OpenSSF Scorecard workflow (OpenSSF Best Practices badge after `bestpractices.dev` registration), demo on [`compress.gkz.info`](https://compress.gkz.info) live (core 3.0.0 + image-codecs 1.2.0) — **done** |
| 4.1 | v1.1.0 | Official `@gkzlabs/image-compression` adapter (`./image-compression`), native-first HEIC decoders via bundler-safe loader subpaths (`./heic-heic2any`, `./heic-libheif`), optional peers — **done** |
| 4.2 | v1.2.0 | Encoder presets (`fast`, `balanced`, `small`), `precompile: true`, parallel module loading + documented preset quality/speed evidence — **done** |

## License

MIT © GKzLabs
