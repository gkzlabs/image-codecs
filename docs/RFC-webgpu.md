# RFC — `@gkzlabs/image-codecs/webgpu` (optional WebGPU accelerator) — v0.5.0

Status: **implemented (Phase 1)** · Subpath: `@gkzlabs/image-codecs/webgpu` · Zero runtime deps,
no WASM in the module, CSP-safe (WGSL is plain strings, no `eval`/`new Function`).

## 1. Why

Large image pipelines (`resize → blur → sharpen → composite`) move a lot of RGBA through the
WASM SIMD128 path. On machines with a real GPU, WebGPU can do those pixel loops in compute
shaders without touching WASM. The accelerator is **strictly optional**: the package behaves
exactly as before when `/webgpu` is not imported, and every pipeline automatically falls back to
the Rust WASM codecs whenever the GPU path is unavailable, too small, over the device limits,
or fails at runtime.

## 2. Determinism contract

| Path | Guarantee |
| --- | --- |
| Rust WASM codecs (default) | **100 % bit-exact deterministic** across platforms and runs |
| WebGPU accelerator (opt-in) | **visually identical, ≤ 1 LSB per channel** on the parity suite — floating-point/FMA rounding order differs per GPU vendor and between GPU and SIMD128 Rust |

The parity suite (Chromium, hardware or SwiftShader) compares every GPU op against the WASM op
on the same input and asserts `maxAbsDiff <= 1` for every channel; copy-like ops (`flip`,
`rotate`, `crop`, `composite`) are asserted bit-exact (0).

## 3. Public API

```ts
import { probeWebGpu, createWebGpuAccelerator } from '@gkzlabs/image-codecs/webgpu';
import { fromRgba } from '@gkzlabs/image-codecs/pipeline';

const probe = await probeWebGpu();            // default: reject software/Fallback adapters
if (probe.supported) {
  const gpu = await createWebGpuAccelerator({ onFallback: (reason, op) => console.warn(reason, op) });
  const avif = await fromRgba(image, { accelerator: gpu })
    .resize({ width: 1920, height: 1080, linearLight: true }) // GPU resize = linear-light resampler
    .blur({ sigma: 4 })
    .sharpen({ sigma: 1, amount: 1 })
    .encode('avif', { quality: 75 });
  gpu.dispose();
}
```

### `probeWebGpu(options?): Promise<WebGpuProbeResult>`

Checks readiness **without creating a device**.

| Option | Default | Notes |
| --- | --- | --- |
| `rejectFallbackAdapter` | `true` | `adapter.isFallbackAdapter === true` **or** an adapter whose `info` names a software rasteriser (`swiftshader`, `llvmpipe`, `softpipe`, `software`, `basic render`) yields `{ supported: false, isFallbackAdapter: true, reason: 'software-adapter' }` and `requestDevice()` is **not** called |
| `powerPreference` | — | forwarded to `GPU.requestAdapter()` |

Result: `{ supported, isFallbackAdapter, reason?: 'no-navigator-gpu' | 'no-adapter' | 'software-adapter', limits: { maxStorageBufferBindingSize, maxBufferSize, maxComputeWorkgroupSizeX } | null, adapterInfo? }`.

Software adapters are rejected by default because they are **slower than our SIMD128 WASM**.
Pass `rejectFallbackAdapter: false` to allow them (used by the CI parity tests).

### `createWebGpuAccelerator(options?): Promise<WebGpuAccelerator>`

| Option | Default | Notes |
| --- | --- | --- |
| `device` | — | share an existing `GPUDevice`; `dispose()` never destroys a borrowed device |
| `minPixelsSingleOp` | `2_000_000` | a 1-op GPU run needs at least this many input pixels |
| `minPixelsChained` | `500_000` | a multi-op GPU run needs at least this many input pixels |
| `fallback` | `'auto'` | `'strict'` throws `CodecError` `WEBGPU_UNAVAILABLE` instead of degrading |
| `onFallback(reason, op?)` | — | telemetry hook |
| `rejectFallbackAdapter` | `true` | same policy as `probeWebGpu()` |

Returned object: `{ available, limits: { maxDimension, maxBufferSize } | null, dispose() }` plus an
internal method used by `/pipeline`. `device.lost` is observed: the accelerator flips
`available = false`, calls `onFallback('device-lost')` and pending runs resolve through the WASM
fallback instead of hanging. `dispose()` is idempotent.

`WebGpuFallbackReason = 'unsupported' | 'software-adapter' | 'device-lost' | 'below-threshold' |
'exceeds-limits' | 'unsupported-op'` and `CodecErrorCode` gains `'WEBGPU_UNAVAILABLE'`
(thrown only with `fallback: 'strict'`).

## 4. Pipeline integration — GPU-resident runs

`fromRgba(image, { accelerator })` and `fromSvg(svg, { accelerator, ... })` keep the same fluent
API. When terminal calls (`toRgba`, `toIndexed`, `encode`) run the steps, consecutive
**GPU-capable** steps are grouped into one GPU-resident run:

* GPU-capable: `resize` (linear-light), `blur`, `sharpen`, `grayscale`, `rotate`, `flip`, `crop`,
  `composite`.
* WASM-only (always break a run): `quantize`, `trim`, `convertIcc`, custom function steps,
  encoders (`encodePng`/`Jpeg`/`Avif`).
* Per run: upload input once → record every pass into **one command encoder** (2 ping-pong f32
  buffers `RGBA32F` + 1 temp for sharpen + per-composite overlay buffers + 1 uniform buffer) →
  one `copyBufferToBuffer` into a `MAP_READ` staging buffer → `mapAsync` → one readback →
  `destroy()` every per-run buffer in `finally`.
* The planner stops at an op it cannot run GPU-side and returns the steps it did consume; the
  pipeline then continues from there (partial prefix stays on the GPU). A plan that cannot start
  (`unsupported-op`, below threshold, over limits) runs the whole run through WASM, step by step.

### Shaders (WGSL, Phase 1)

All shaders are bounds-checked (`if (i >= pixels) return;`), use `array<f32>` RGBA32F storage
(=∠1 LSB precision between passes), premultiplied alpha for filters (matching `crates/ops`), and
`round(clamp(v,0,255))` at each step boundary (matching the u8 image between WASM steps).

| Step | Shader(s) | Notes |
| --- | --- | --- |
| `resize` | `resize_h` + `resize_v` (2-pass separable) | Lanczos3, Mitchell, Bilinear, Catmull-Rom; **linear-light only** (`linearLight: true`) — matches `crates/resize/src/linear.rs` within 1 LSB. The default sRGB resize uses `fast_image_resize` fixed-point kernels which differ from a float shader by more than 1 LSB, so it intentionally falls back to WASM (`unsupported-op`) |
| `blur` | `blur_h` + `blur_v` (separable Gaussian, σ ≤ 64 clamped, radius = ⌈3σ⌉) | premultiplied f32 in the intermediate buffer; σ 0 = identity |
| `sharpen` | `blur_h` + `sharpen_v` (vertical blur + unsharp `orig + amount·(orig − blur)`, alpha unchanged) | σ 0.1..=10, amount 0..=10; amount 0 = identity |
| `grayscale` | `gray` | Rec. 709 luma, alpha kept |
| `rotate` | `transform` (affine, 90/180/270 clockwise) | swaps dims for 90/270 |
| `flip` | `transform` | horizontal / vertical |
| `crop` | `transform` | validated integer rectangle |
| `composite` | `composite` | source-over, gravity + x/y offsets + opacity resolved in TS exactly like `/ops`; overlay uploaded as its own buffer |

Phase 2 candidates (not in v0.5.0): `convertIccToSrgb` via a 3D LUT texture, `quantize` on GPU,
sRGB-space resize parity with `fast_image_resize`.

## 5. Limits & memory

Before allocating, the planner checks the largest intermediate image against
`device.limits.maxStorageBufferBindingSize` / `maxBufferSize` (`pixels × 16 bytes` per f32
buffer) and `⌈pixels / 128⌉ ≤ maxComputeWorkgroupsPerDimension`; an over-limit run reports
`exceeds-limits` and falls back to WASM. Workgroup size is 128 (4K = 64,800 groups, below the
65,535 default). All GPU buffers are created per run and destroyed in `finally` — nothing is held
between runs. Compiled compute pipelines are cached per device in a `WeakMap<GPUDevice, Map>`
(`getPipeline`), so the `WeakMap` does not keep a device alive.

## 6. Security / CSP

* No `eval`, no `new Function`, no blob URLs: WGSL sources are plain template strings compiled
  with `device.createShaderModule` — works under `script-src 'self' 'wasm-unsafe-eval'`.
* The module contains no WASM and imports no codec at load time; `/pipeline` only calls into the
  accelerator object it is given (no static import of `/webgpu`).
* Every shader guards `i >= width * height` and clamps neighbour indices; JS validates options
  and falls back to WASM for anything it does not recognise (where the Rust validation errors
  apply unchanged).
* `device.lost` → `available = false`, runs resolve via WASM; `device.destroy()` is only called
  for devices the accelerator created (`dispose()`).
* Size: pure TypeScript + WGSL strings, budget **≤ 10 kB brotli** (`scripts/check-size.mjs`
  `TS_BUDGETS_KB.webgpu`, measured in CI).

## 7. Testing

* **Vitest (Node, no `navigator.gpu`)**: `probeWebGpu()` → `{ supported: false, isFallbackAdapter:
  false, reason: 'no-navigator-gpu', limits: null }`; mocked `isFallbackAdapter: true` adapter is
  rejected by default (`software-adapter`) without calling `requestDevice()`, accepted with
  `rejectFallbackAdapter: false`; `fallback: 'strict'` throws `CodecError('WEBGPU_UNAVAILABLE')`;
  pipeline output with an unavailable accelerator is byte-identical to the WASM pipeline.
* **Playwright (`tests/webgpu.browser.spec.ts`, `npm run test:webgpu`)**:
  * Chromium is launched with `--enable-unsafe-webgpu` (+ SwiftShader/Vulkan flags) so CI without
    a GPU still compiles and runs every WGSL shader with `rejectFallbackAdapter: false`; the
    default policy must reject that software adapter and the pipeline falls back byte-identically.
  * Parity: every GPU op and chained runs are compared with Rust WASM, `maxAbsDiff <= 1`
    (`0` for copy ops; the default sRGB resize falls back → 0). GPU-resident
    `resize → blur → sharpen → composite → encodePng` is decoded back with `createImageBitmap`.
  * `dispose()` flips `available` to false, is idempotent and later pipelines fall back cleanly.
  * Firefox / WebKit: same spec — if the browser exposes WebGPU (Safari/WebKit does on some
    machines) the parity suite runs, otherwise the auto-fallback assertions run.
* **CI**: the browser job runs the WebGPU spec for every matrix browser in addition to the
  regular browser suite.
