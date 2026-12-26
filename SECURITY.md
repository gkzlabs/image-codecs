# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.x     | :white_check_mark: (current) |
| 0.7.x   | :white_check_mark: critical fixes only |
| 0.6.x and older | :x: (superseded — upgrade to 1.x) |

From `v1.0.0` the 1.x line is the supported stable API; the latest 1.x minor/patch receives
security fixes (see the Stability & SemVer Policy in README.md).

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities through public GitHub issues.**

Report them privately via GitHub Security Advisories
(<https://github.com/gkzlabs/image-codecs/security/advisories/new>) or by email to:

**gkz.labs@gmail.com**

You should receive a response within 48 hours. If you do not, follow up by email to make
sure the original message arrived.

### What to include

- Type of vulnerability (e.g. out-of-bounds read, memory exhaustion, infinite loop, unsafe WASM import)
- Affected versions of `@gkzlabs/image-codecs`
- Affected codec / subpath (`/avif`, `/png`, `/jpeg`, `/resize`, `/quantize`, `/ops`, `/svg`, `/pipeline`) and input that triggers it
- Minimal reproduction (image dimensions, options, bytes if small)
- Impact — what can an attacker do?
- Suggested fix, if any

### What to expect

1. Acknowledgment — within 48 hours
2. Initial assessment — within 5 business days
3. Fix timeline by severity: Critical 1–3 days, High 1–2 weeks, Medium 2–4 weeks, Low next release
4. Credit in the release notes if desired

## Security Model

- **Pre-allocation limits (`GuardOptions`)** — every codec/op/resize/SVG entry validates
  `width`/`height` against `maxPixels` (default 50 000 000), `maxDimension` (default 65 535 per
  side — rejects extreme-aspect strips) and an estimated peak-WASM-memory budget
  `maxMemoryBytes` (default 256 MiB). Bad values (`0`, fractions, negatives, `NaN`,
  `Infinity`) throw `INVALID_OPTION`; pixel-count overflow throws `TOO_MANY_PIXELS`; per-side
  cap throws `INVALID_DIMENSIONS`; over-budget throws `MEMORY_BUDGET_EXCEEDED`. The JS wrapper
  runs the same pure formula before copying pixels into WASM; the Rust entry points re-check
  before allocating. Linear-light resize builds flat CSR tap tables (`try_reserve_exact` →
  `MEMORY_BUDGET_EXCEEDED` instead of an abort) and all row/output buffers use fallible
  allocation too. 4K AVIF / PNG level 2–6 may exceed the default 256 MiB estimate; raise
  `maxMemoryBytes` explicitly (documented in README Limits).

- **Memory safety** — all codecs are Rust compiled to `wasm32-unknown-unknown`; the WASM sandbox
  bounds every load/store, so a malformed input cannot read outside the module's linear memory.
  The workspace crates use `unsafe` only for wasm32 SIMD128 vector accesses (`v128_load` /
  `v128_store` of 16-byte pixel/scanline chunks in `/png` row filters, `/ops` blur/sharpen/`finish_row`/composite, `/resize` linear-light resampling and the `/quantize` LUT builder — every block carries a `// SAFETY:` comment),
  each inside a bounds-checked loop (`i + 16 <= len` / `x + radius < width`) with a SAFETY comment;
  native builds use the scalar fallbacks and compile no `unsafe` at all.
- **Optional WebGPU accelerator (`/webgpu`)** — pure TypeScript + WGSL source strings, no WASM
  in the module and no `eval`/`new Function`; it compiles shaders with
  `GPUDevice.createShaderModule` under the same CSP (`script-src 'self' 'wasm-unsafe-eval'`).
  Every compute shader bounds-checks its pixel index and clamps neighbour taps; JS validates step
  options and falls back to WASM for anything it does not recognise. Run buffers are sized only
  after checking `device.limits.maxStorageBufferBindingSize` / `maxBufferSize` and the workgroup
  count (`exceeds-limits` falls back), all per-run GPU buffers are destroyed in `finally`,
  `GPUDevice.lost` flips `available` to false and resolves via WASM, and `dispose()` only calls
  `device.destroy()` for a device the accelerator created itself (a shared `device` is never
  destroyed). Software adapters (`isFallbackAdapter` / SwiftShader / llvmpipe) are rejected by
  default; a run is only submitted after its step plan fits the device limits.
- **Pure-Rust dependencies only** — the PNG level 1 streaming deflater uses `flate2`
  (MIT OR Apache-2.0) with the pure-Rust `zlib-rs` backend (Zlib licence); no C sources are
  compiled (`cargo deny check` verifies licences/advisories/bans/sources).
- **PNG memory** — level 1 filters and deflates one row at a time into `flate2`'s safe
  `Write` encoder instead of collecting the full filtered stream (≈8.3 MB at 1080p), and RGBA
  output borrows the caller's input buffer (`Cow::Borrowed`) instead of cloning it: peak WASM
  memory drops from 42.5 MB (v0.5) to 25.6 MB in the benchmark (33.9 MB with only streaming).
  Level 0 (`sirocco`) and the indexed-PNG path keep the collected buffer; levels 2..=6
  (`zopfli`) need the full stream (145.7 MB).
- **Linear-light resize memory** — `/resize` streams source rows through a ring buffer of
  vertical taps instead of allocating two full f32 planes: 1080p half-size peak WASM memory
  drops from 59.3 MB to 11.9 MB; output is bit-identical.
- **No dynamic code generation** — no Emscripten, no `new Function`, no `eval`. The browser test
  suite runs under `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'` with no
  `'unsafe-eval'`, which would fail if any glue needed it. That CSP test runs in Chromium, Firefox
  and WebKit on every push.
- **Input validation before allocation** — every WASM module exports
  `check_dimensions(width, height, maxPixels)` (default 50 000 000 pixels) and the JS wrapper calls
  it *before* the RGBA buffer is copied into WASM memory. Dimensions are validated twice:
  1. JS: width/height must be non-negative integers ≤ 2³²−1 (`INVALID_DIMENSIONS`), so NaN,
     negative, fractional or non-number values never reach the boundary.
  2. Rust: `validate_rgba` re-checks with `u64` math — `width * height` overflow (`u32::MAX` ×
     `u32::MAX`), zero dimensions, `width * height > maxPixels` (`TOO_MANY_PIXELS`) and
     `rgba.len() != width * height * 4` (`BUFFER_LENGTH_MISMATCH`) are rejected before any buffer
     is allocated inside the codec.
  These paths are covered by unit tests in every crate (`common`, `avif`, `png`, `jpeg`,
  `resize`, `quantize`, `ops`, `svg`) plus the Node suite (`tests/node.spec.ts` → "Security guardrails").
- **Ops inputs** — every `/ops` call validates the RGBA buffer and both dimensions before copying
  (`maxPixels` guard) and re-validates in Rust. Options are clamped or rejected: `crop` rectangle
  must lie inside the image, `rotate` accepts only 90/180/270, `opacity` 0..=1, `blur` sigma
  0..=64 (kernel radius ≤ 192 px), `sharpen` sigma 0.1..=10 / amount 0..=10, `trim` tolerance
  0..=255. `blur`/`sharpen` keep one premultiplied f32 plane (16 bytes/pixel) plus two row
  buffers and write straight to the RGBA8 output; `blur` at σ ≥ 8 uses three sliding-window box
  passes over two f32 planes (32 bytes/pixel) with O(1) cost per pixel in the radius;
  `composite` copies the base — the same `maxPixels` tuning applies on memory-bound runtimes.
- **SVG parsing (untrusted markup)** — `usvg`/`roxmltree` parse the markup with no filesystem,
  network or font access: `resources_dir` is unset, no font database is compiled in (text is
  ignored), embedded raster image decoders are disabled, and no external resource is fetched. The
  output canvas is validated with `validate_dimensions(out_w, out_h, maxPixels)` **before** the
  tiny-skia pixmap is allocated; malformed markup or a missing intrinsic size fails with
  `DECODE_FAILED`, oversized canvases with `TOO_MANY_PIXELS`. `usvg`'s default nesting limit
  (`max_depth = 1024`) is kept.
- **ICC profiles (untrusted bytes)** — `/ops` caps the profile at 4 MiB before `moxcms` parses it;
  unparsable profiles → `DECODE_FAILED`, profiles that cannot build an RGBA → sRGB transform →
  `UNSUPPORTED_OPTION`. The transform runs row by row on the already-validated pixel buffer.
- **Reduced SVG feature set** — the `/svg` module is compiled with resvg's `default-features =
  false` (no text shaping / font parsing, no GIF/WebP/JPEG decoders, no gzip `.svgz`): less
  parsing surface and a smaller artifact.
- **Indexed PNG input** (`encodePngIndexed`, `encodePng(indexed)`) is validated in Rust before any
  allocation: palette length must be a non-zero multiple of 4 with ≤ 256 entries, `indices.len()`
  must equal `width * height`, and every index must be `< palette.len()` — a palette index is never
  used as an unchecked offset into `PLTE` / `tRNS`.
- **Quantizer memory** — `quantize_rgba` runs behind the same `check_dimensions` guard, and its
  `colors` argument is clamped to 2..=256 (a 256-entry palette, never user-sized). Heap use is
  bounded and independent of the number of distinct colours: a fixed histogram grid (~0.5 MB
  opaque / ~1.3 MB with alpha up to 16M pixels, 1–2.6 MB above that for u64 sums), an eager
  nearest-colour table (32 kB or 64 kB), and two Floyd–Steinberg error rows (12 bytes/pixel of
  width).
- **Deterministic output** — `exoquant` is vendored with a `BTreeMap` histogram and the quantizer
  remaps through an integer fixed-point lookup table (no float hashing, no hash iteration order), so
  identical input always yields identical bytes (no random palette variation, no
  environment-dependent ordering).
- **Linear-light resize memory** allocates roughly 16 bytes per source pixel for its f32 scratch
  buffers in addition to the input/output image (`src` f32 + horizontal temp + output). Keep
  `maxPixels` tuned for that path on memory-constrained runtimes.
- **No network access, no filesystem access from WASM** — the modules have no WASI imports; file
  reads happen only in the JS loader (Node `fs.readFile` for `file:` URLs).
- **WASM source is trusted input** — like any WebAssembly library, only load `.wasm`/glue from your
  own bundle or a CDN you trust. The `wasm` / `glueUrl` options accept arbitrary URLs and
  `WebAssembly.Module`s by design; never pass user-controlled values there.
- **Supply chain** — 0 runtime npm dependencies; dev toolchain is covered by `npm audit --omit=dev
  --audit-level=high` in CI. Rust crates pass `cargo deny check` (`deny.toml`): RustSec advisories,
  license allowlist (MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, IJG, Unicode-3.0 — GPL/AGPL/LGPL
  rejected, `imagequant` banned by name), no wildcard dependencies, crates.io sources only (plus the
  in-tree vendored `exoquant` copy under `crates/quantize/vendor/exoquant`).
  `Cargo.lock` and `package-lock.json` are committed, and npm publishes are built and signed by
  GitHub Actions (`npm publish --provenance`, OIDC — no long-lived npm token on developer machines).

## Security Best Practices for Consumers

- Validate uploads (size and pixel dimensions) and rely on `maxPixels` rather than trusting byte size
- Keep `Content-Security-Policy` tight: `script-src 'self' 'wasm-unsafe-eval'` is enough
- Serve `.wasm` with `Content-Type: application/wasm`
- Pin a version or use a lockfile, and enable npm provenance verification (`npm audit signatures`)
- Report issues privately as described above
