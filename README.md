# @gkzlabs/image-codecs

[![npm version](https://img.shields.io/npm/v/@gkzlabs/image-codecs.svg)](https://www.npmjs.com/package/@gkzlabs/image-codecs)
[![CI](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml/badge.svg)](https://github.com/gkzlabs/image-codecs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![wasm: SIMD128](https://img.shields.io/badge/wasm-simd128-blue.svg)](#size-budget-brotli-q11-per-wasm)

Pure Rust → WebAssembly SIMD128 image codecs (**AVIF**, **PNG**, **JPEG**, **lossy PNG palette**), a
high-quality resizer (**Lanczos3**, **Mitchell**, **Bilinear** + linear light) and a lazy
**pipeline** API. Zero runtime dependencies, MIT licensed, subpath exports, CSP-safe.

```ts
import { encodeAvif } from '@gkzlabs/image-codecs/avif';

const avif = await encodeAvif(ctx.getImageData(0, 0, w, h), { quality: 50, speed: 8 });
```

Lossy PNG (TinyPNG-style palette) and the sharp-style pipeline, in one line each:

```ts
import { encodePng } from '@gkzlabs/image-codecs/png';
import { fromRgba } from '@gkzlabs/image-codecs/pipeline';

const tiny = await encodePng(ctx.getImageData(0, 0, w, h), { colors: 256 }); // indexed 8-bit PNG

const out = await fromRgba(imageData)
  .resize({ width: 1280 })
  .quantize({ colors: 256 })
  .encode('png');
```

## Why

- **One `.wasm` per codec, loaded on demand** — import `/jpeg` and you never download the AVIF encoder.
- **Pure Rust** — memory-safe, no `unsafe` in the workspace crates, no Emscripten `new Function`.
- **CSP-friendly** — needs only `'wasm-unsafe-eval'`, never `'unsafe-eval'`.
- **0 runtime dependencies** — the WASM is bundled in the package (the one vendored crate, exoquant, is compiled into `/quantize`).
- **Runs everywhere** — Browser, Web Worker, Node ≥ 18, Deno, Bun, Cloudflare Workers.
- **Lossy PNG in one call** — `encodePng(img, { colors })` quantizes (exoquant K-Means, 4-channel so alpha is kept) and writes an indexed PNG (color type 3, 1/2/4/8-bit, `PLTE` + `tRNS`); **deterministic** — same pixels, same bytes.
- **Pipeline** — `fromRgba(img).resize().quantize().encode()` keeps one decoded buffer between steps (no intermediate encode/decode); the module itself contains **no WASM** and imports codecs only when a step runs.
- **`maxPixels` guard in Rust** (default 50 000 000) — checked before pixel data is copied into WASM memory.
- **Provenance-published** — CI builds the WASM, runs every gate, and `npm publish --provenance` runs on GitHub Actions.

## How it compares

| | Canvas2D `toBlob` | `@jsquash/*` | `@gkzlabs/image-codecs` |
| --- | --- | --- | --- |
| AVIF encode | ✗ (no AVIF encoder in canvas) | ✅ (prebuilt Emscripten/libavif) | ✅ pure Rust `ravif` |
| JPEG control | quality only | ✅ mozjpeg (progressive, chroma) | ✅ progressive, 4:4:4 / 4:2:0, optimized Huffman |
| PNG control | default browser encoder | ✅ oxipng (C + Emscripten) | ✅ pure Rust (adaptive filters, miniz/zopfli, lossless reductions) |
| Lossy PNG (8-bit palette) | ✗ | ✗ (`@jsquash/png` is lossless only) | ✅ exoquant K-Means + indexed PNG (1/2/4/8-bit, `PLTE`/`tRNS`, alpha-aware) |
| Resize | browser-dependent `drawImage` | ✅ prebuilt WASM | ✅ Lanczos3 / Mitchell / Bilinear + linear light, SIMD128 |
| Chained transforms (resize → quantize → encode) | manual canvas passes | manual jsquash calls | ✅ `fromRgba().pipe().encode()` on one RGBA buffer |
| Same output on every browser | ✗ (OS/browser encoders differ) | ✅ | ✅ |
| Runtime npm dependencies | 0 | `@jsquash/avif` → `wasm-feature-detect`; others 0 | 0 |
| Implementation | browser native | C/C++ via Emscripten | pure Rust + wasm-bindgen |
| License | browser | Apache-2.0 | MIT |
| Subpath tree-shaking | — | ✅ per format | ✅ per format |
| WASM size (brotli) | — | packed binary per codec (see npm) | 18–267 kB per codec (table below) |
| npm unpacked size (avif + png + jpeg + resize) | — | 9.4 MB (`@jsquash/avif` 8.36 MB, png 0.22, jpeg 0.53, resize 0.25 — npm registry, Dec 2026) | **1.5 MB** (avif + png + jpeg + resize + quantize + pipeline, 541 kB tarball) |

Numbers for the other libraries come from the npm registry (`dist.unpackedSize`, Dec 2026) — they
change over time; ours are reproduced by `npm run check:size`.

## Size budget (brotli q11, per `.wasm`)

| Subpath     | WASM (raw) | WASM (brotli) | Budget | Status |
| ----------- | ---------: | ------------: | -----: | ------ |
| `/avif`     |   957.0 kB |      267.1 kB | 650 kB | ok     |
| `/png`      |   154.7 kB |       67.4 kB | 140 kB | ok     |
| `/jpeg`     |    46.8 kB |       18.3 kB |  95 kB | ok     |
| `/resize`   |    68.7 kB |       25.1 kB | 110 kB | ok     |
| `/quantize` |    78.1 kB |       26.8 kB |  65 kB | ok     |

Measured on the GitHub Actions `ubuntu-latest` runner by `npm run check:size` after
`wasm-opt -Oz` (Rust stable, `opt-level="z"` + LTO + `panic="abort"`); a CI step fails on overrun.
Budgets live in `scripts/check-size.mjs`. `/pipeline` ships **no WASM** at all (pure TypeScript,
~8 kB unminified).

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

Measured on the bench image (256×192 photo-like noise, `level: 1`): lossless RGBA **109.8 kB** →
indexed 256 colours, no dither **42.7 kB** (0.39×) → indexed 16 colours **22.4 kB** (0.20×).

| Option (`encodePng` / `encodePngIndexed`) | Default | Notes |
| --- | ---: | --- |
| `colors` | — | Set it to switch to lossy palette mode: 2..=256 (`0` = 256). Omit for lossless RGBA PNG. |
| `dither` | `'floyd-steinberg'` | `'none'` \| `'ordered'` \| `'floyd-steinberg'` \| `false`/`true` \| `0`/`1`/`2`. Dithering looks better on gradients; `'none'` compresses better. |
| `level` | 1 | Deflate level 0..=6 for the indexed PNG too (0..1 miniz, 2..=6 zopfli). |
| `quantizeWasm`, `quantizeGlueUrl` | bundled | Override the `/quantize` WASM used by `colors` mode (the `wasm`/`glueUrl` options apply to the PNG module). |

Limits: palette 1..=256 entries, `indices.length` must equal `width * height`, every index must be
`< palette.length` — otherwise `CodecError` (`BUFFER_LENGTH_MISMATCH` / `UNSUPPORTED_OPTION`).
Trailing unreferenced palette entries are trimmed, `tRNS` is trimmed to the last non-opaque entry
and omitted when the palette is fully opaque. Images that already use ≤ `colors` distinct RGBA
values are mapped **losslessly** (no K-Means, byte-identical pixels); quantization is
**deterministic** — same input, same bytes, every run.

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
```

| `encode(target, options?)` target | Behaviour |
| --- | --- |
| `'png'` (default) | Quantized pipeline → `encodePngIndexed` (color type 3); RGBA pipeline → `encodePng`. |
| `'jpeg'` / `'avif'` | Expands a quantized pipeline back to RGBA (palette lookup, pure TS) then encodes. |
| `pngCodec()` / `jpegCodec()` / `avifCodec()` / `lanczos3Codec()` descriptors | Uses the descriptor's `format` and merges `descriptor.options` under `options`. |
| `createPngEncoder()` / `createJpegEncoder()` / any `{ format, encode }` | Calls the encoder's own `encode()`; a `png` encoder receives the indexed image directly. |

Steps run in the order added. A `resize` after `quantize` expands the palette to RGBA
automatically. Each terminal call (`encode`, `toRgba`, `toIndexed`) runs the steps once; the
pipeline object is reusable. `steps` exposes the queued steps for introspection, and bad input
(unknown op, non-object options) throws `CodecError` `INVALID_OPTION`.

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

### 4. Edge / Cloudflare Workers

No `fs` is touched when you pass bytes or a module. Import the `.wasm` as compiled WASM and hand
it over:

```ts
import { encodeAvif } from '@gkzlabs/image-codecs/avif';
import avifWasm from '@gkzlabs/image-codecs/dist/wasm/avif/avif_bg.wasm'; // wrangler `CompiledWasm`

export default {
  async fetch(request: Request) {
    const module = await WebAssembly.compile(avifWasm);
    const out = await encodeAvif(image, { quality: 50, wasm: module });
    return new Response(out, { headers: { 'content-type': 'image/avif' } });
  },
};
```

Deno and Bun work the same as Node (the default loader uses `fs.readFile` for `file:` URLs).

## API reference

Every subpath exports:

- a standalone function — `encodeAvif()` / `encodePng()` / `encodeJpeg()` / `resizeRgba()`
- an encoder factory — `createAvifEncoder(defaults)` → `{ format, mimeType, encode(image, options?) }`
- a worker codec descriptor — `avifCodec(options)` / `pngCodec()` / `jpegCodec()` / `lanczos3Codec()`

Each call also accepts `wasm` and `glueUrl` to override where the WASM comes from; passing them to
`createXEncoder(defaults)` / `xCodec(options)` bakes them into the descriptor.

### `encodeAvif(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `quality` | 50 | 1..100 | Quantizer for color and alpha (clamped) |
| `speed` | 6 | 1..10 | 1 = slowest/smallest … 10 = fastest; 8-bit AV1 output |
| `maxPixels` | 50 000 000 | > 0 | Rust guard, source only (`0` = default) |
| `wasm`, `glueUrl` | bundled | — | Override WASM source |

### `encodePng(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `level` | 1 | 0..6 | 0..1 = `miniz_oxide` (fast); 2..6 = `zopfli` 3/5/8/12/15 iterations |
| `colors` | — | 2..256 | **Lossy palette mode**: quantize RGBA to at most `colors` entries and write an indexed PNG (color type 3). Omit for lossless RGBA PNG. |
| `dither` | `'floyd-steinberg'` | `'none'` \| `'ordered'` \| `'floyd-steinberg'` \| bool \| 0/1/2 | Dithering for palette mode |
| `maxPixels` | 50 000 000 | > 0 | Rust guard |
| `wasm`, `glueUrl` | bundled | — | Override PNG WASM source |
| `quantizeWasm`, `quantizeGlueUrl` | bundled | — | Override `/quantize` WASM source (palette mode only) |

`image` may be RGBA (`{ rgba, width, height }` / `ImageData`) or **indexed**
(`{ indices, palette, width, height }` — the shape `quantizeRgba()` returns). Lossless mode does
color-type reduction (RGBA → RGB / Gray+Alpha / Gray when possible), adaptive row filters
(None/Sub/Up/Avg/Paeth), and only writes `IHDR`/`sRGB`/`IDAT`/`IEND`. Palette mode loads the
`/quantize` module on demand, quantizes, then writes the indexed PNG (`IHDR`, `sRGB`, `PLTE`,
`tRNS` if alpha, `IDAT`, `IEND`) — no intermediate file and no extra copy of the pixel buffer.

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

Helpers: `dequantizeRgba(q) → { rgba, width, height }` (pure TS palette lookup, used by the
pipeline when encoding a quantized image as JPEG/AVIF) and `unpackQuantized(packed, width, height)`
(parses the raw `quantize_rgba` WASM output: `u32 LE palette_count | indices | palette RGBA`).
`QUANTIZE_DEFAULTS`, `QUANTIZE_DITHER_IDS` (`none: 0, ordered: 1, 'floyd-steinberg': 2`),
`QUANTIZE_SIGNATURE` are exported for descriptor-style callers.

### `fromRgba(image)` — pipeline API

See [Pipeline](#pipeline--fromrgbaimagepipestepencodeencoder) in the quick start. Type surface:
`Pipeline` with `resize()`, `quantize()`, `pipe(step | op, options?)`, `toRgba()`, `toIndexed()`,
`encode(target?, options?)`, `steps`; `PipelineStep` = `{ op: 'resize' | 'quantize', options }` or
`(image) => image | Promise<image>`; `PipelineEncodeTarget` = `'png' | 'jpeg' | 'avif'` |
`CodecEncoder` | `WorkerCodecDescriptor`. `src/pipeline.ts` has no static imports of codec modules
(checked by a unit test) and is fully tree-shakeable.

### `encodeJpeg(image, options?) → Promise<Uint8Array>`

| Option | Default | Range | Notes |
| --- | ---: | --- | --- |
| `quality` | 75 | 1..100 | |
| `progressive` | `true` | bool | Progressive scan (SOF2) |
| `chromaSubsampling` | `'4:4:4'` | `'4:4:4'` \| `'4:2:0'` | 4:2:0 halves chroma resolution |
| `maxPixels` | 50 000 000 | > 0 | Rust guard |
| `wasm`, `glueUrl` | bundled | — | Override WASM source |

Optimized Huffman tables are always on; width and height must fit in `u16` (≤ 65535).

### `resizeRgba(image, options) → Promise<{ rgba, width, height }>`

| Option | Default | Notes |
| --- | --- | --- |
| `width`, `height` | — | Give both, or one — the other follows the aspect ratio |
| `filter` | `'lanczos3'` | `'lanczos3'` \| `'mitchell'` \| `'bilinear'` |
| `linearLight` | `false` | Gamma-correct resampling (sRGB → linear f32 → sRGB) |
| `maxPixels` | 50 000 000 | Applies to source **and** destination |
| `wasm`, `glueUrl` | bundled | Override WASM source |

Alpha is premultiplied during resampling in both pipelines. The sRGB path is `fast_image_resize`
SIMD128 (`only_u8x4`); linear light is a separable f32 convolution in `crates/resize/src/linear.rs`.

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
| `INVALID_DIMENSIONS` | width/height is 0, negative, NaN, fractional, > 2³²−1, or not a number |
| `TOO_MANY_PIXELS` | `width * height` exceeds `maxPixels` (default 50 000 000) — source or resize destination |
| `BUFFER_LENGTH_MISMATCH` | `rgba.length !== width * height * 4` |
| `UNSUPPORTED_OPTION` | value not supported by the codec (e.g. unknown filter id, JPEG dimension > 65535) |
| `INVALID_OPTION` | bad JS option (non-finite number, unknown filter name, resize without width/height, missing image object) |
| `ENCODE_FAILED` | the underlying encoder returned an error |
| `WASM_LOAD_FAILED` | glue import / WASM fetch or instantiation failed |

Indexed PNG input errors use the same codes: wrong `indices` / `palette` length →
`BUFFER_LENGTH_MISMATCH`; empty palette, more than 256 entries or an out-of-range index →
`UNSUPPORTED_OPTION`. Pipeline errors are `CodecError` too (`INVALID_OPTION` for unknown steps or
bad step results, plus whatever the failing step throws).

## Benchmarks

Median wall time on Node 22 (`npm run bench`), synthetic photo-like RGBA image with gradients,
texture and a flat card. Full table + machine details:
[BENCHMARKS.md](https://github.com/gkzlabs/image-codecs/blob/main/BENCHMARKS.md).

| Image | Operation | Median | Output |
| --- | --- | ---: | ---: |
| 1280×720 | `encodeAvif` q50 speed 6 | 3829 ms | 76.7 kB |
| 1280×720 | `encodeAvif` q50 speed 10 | 1582 ms | 86.9 kB |
| 1280×720 | `encodePng` level 1 (miniz) | 218 ms | 1693.9 kB |
| 1280×720 | `encodePng` level 2 (zopfli) | 5558 ms | 1590.9 kB |
| 1280×720 | `quantizeRgba` 256 colours (Floyd–Steinberg) | 2545 ms | 901.0 kB palette+indices |
| 1280×720 | `encodePngIndexed` q256 level 1 | 78 ms | 627.1 kB |
| 1280×720 | `encodePng` `{ colors: 256 }` level 1 (end-to-end) | 2612 ms | 627.1 kB |
| 1280×720 | `encodeJpeg` q75 4:4:4 progressive | 20.7 ms | 199.8 kB |
| 1280×720 | `encodeJpeg` q75 4:2:0 progressive | 14.9 ms | 185.1 kB |
| 1280×720 | `resizeRgba` Lanczos3 → 640×360 | 9.4 ms | — |
| 1280×720 | `resizeRgba` Lanczos3 linear light | 86.2 ms | — |
| 1920×1080 | `encodeAvif` q50 speed 6 | 9033 ms | 174.2 kB |
| 1920×1080 | `encodeJpeg` q75 4:4:4 progressive | 46.6 ms | 445.4 kB |
| 1920×1080 | `encodePng` level 1 | 503 ms | 3742.2 kB |
| 1920×1080 | `quantizeRgba` 256 colours (Floyd–Steinberg) | 4844 ms | 2026.0 kB palette+indices |
| 1920×1080 | `encodePngIndexed` q256 level 1 | 183 ms | 1400.0 kB |
| 1920×1080 | `encodePng` `{ colors: 256 }` level 1 (end-to-end) | 5029 ms | 1400.0 kB |
| 1920×1080 | `resizeRgba` Lanczos3 → 960×540 | 21.1 ms | — |

Practical notes: AVIF is the slow codec (speed 10 ≈ 2.3× faster than speed 6 for ~13% larger
output); PNG default (`level: 1`) is ~25× faster than zopfli `level: 2` for ~5% larger output;
lossy PNG at 1080p is **1.4 MB vs 3.7 MB** lossless (0.37×) but `quantize` owns ~96% of that time
(4.8 s of 5.0 s — run it in a Worker; `encodePngIndexed` itself is 183 ms);
linear-light resize is ~9× slower than the SIMD sRGB path.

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
// Vite
import pngGlueUrl from '@gkzlabs/image-codecs/dist/wasm/png/png.js?url';
import pngWasmUrl from '@gkzlabs/image-codecs/dist/wasm/png/png_bg.wasm?url';

const png = await encodePng(image, { glueUrl: pngGlueUrl, wasm: pngWasmUrl });
```

Serve `.wasm` with `Content-Type: application/wasm` so browsers can use the streaming compiler.

Palette mode (`encodePng(img, { colors })`) and the pipeline's `quantize` step load one extra
module on first use: `dist/wasm/quantize/quantize.js` + `quantize_bg.wasm` (~27 kB brotli). It is a
dynamic `import()`, so plain imports of `/png` do not fetch it until you actually pass `colors`.

## `maxPixels` guard

`check_dimensions(width, height, maxPixels)` is exported from every WASM module and called from
JS *before* the RGBA buffer is copied into WASM memory. The Rust side re-validates inside every
encoder (`validate_rgba`) with checked 64-bit arithmetic, so `width * height` overflow, a short
buffer or an oversized image never reaches an allocator.

```ts
await encodePng(image, { maxPixels: 4096 * 4096 }); // CodecError: TOO_MANY_PIXELS
```

The linear-light resize path keeps ~16 bytes of f32 scratch per source pixel in addition to the
input/output image — pick `maxPixels` accordingly on memory-constrained runtimes. The quantizer
builds a histogram keyed by distinct RGBA value plus an f32 working pixel array (4 bytes/pixel),
so its peak heap is larger than the other codecs on noisy photos — keep `maxPixels` in mind on
low-memory devices.

## Dependencies and licenses

Runtime npm dependencies: **none**. Dev-only: TypeScript, Vitest, Playwright core, publint, attw.

| Crate | Used by | License |
| --- | --- | --- |
| `ravif` → `rav1e` | `/avif` | BSD-3-Clause, BSD-2-Clause |
| `zopfli` | `/png` | Apache-2.0 |
| `miniz_oxide` | `/png` | MIT / Zlib |
| `crc32fast` | `/png` | MIT / Apache-2.0 |
| `jpeg-encoder` | `/jpeg` | (MIT OR Apache-2.0) AND IJG |
| `fast_image_resize` | `/resize` | MIT OR Apache-2.0 |
| `exoquant` (**vendored**, 0.2.1) | `/quantize` | MIT (© Dennis Ranke) |
| `wasm-bindgen` | all | MIT OR Apache-2.0 |

`exoquant` 0.2.0 is copied into `crates/quantize/vendor/exoquant` with one change: the colour
histogram is a `BTreeMap` (and `Color` derives `Ord`) instead of a `HashMap`, so quantization is
deterministic. Upstream's optional `random-sample` feature and dev-dependencies are dropped; the
MIT licence text ships next to the code. No other logic differs.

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
   `miniz_oxide`/`zopfli`. v0.2 adds the indexed writer: color type 3 with `PLTE`/`tRNS`, 1/2/4/8-bit
   packing, palette trimming. Lossless palette reduction of arbitrary RGBA input is achieved by
   `quantizeRgba()`'s exact-palette fast path (≤ `colors` distinct values → no K-Means, no error).
2. **`fast_image_resize` has no linear-light mode** — enabling its `F32x4` pixel type to resample
   in float pulls every pixel type into the artifact (266 kB brotli instead of 25 kB). The sRGB
   path uses the SIMD crate (`only_u8x4`); `linear.rs` implements the linear-light path in f32.

`wasm-opt -all` (binaryen 134) produces a module `WebAssembly.validate` rejects; the build enables
post-MVP features explicitly and fails the build if validation does not pass.

## Development

```sh
npm ci
npm run build:wasm      # wasm-pack --target web --release + wasm-opt -Oz per crate
npm run test:rust       # cargo test --workspace  (46 workspace tests + 13 vendored exoquant tests/doctests)
npm run build           # tsc → dist/ + copy src/wasm → dist/wasm
npm test                # Vitest, Node (67 tests)
npm run test:browser    # builds, then Playwright: PW_BROWSER=chromium|firefox|webkit (9 tests)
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
| 3 | v0.3.0 | `ops` (crop/trim/composite/blur/sharpen/grayscale, ICC → sRGB) and `svg` (`resvg`) |
| 4 | v1.0.0 | Benchmarks vs `@jsquash/*` and Canvas2D (SSIMULACRA2/PSNR), API contract lock, OpenSSF Best Practices, demo on `compress.gkz.info` |

## License

MIT © GKzLabs
