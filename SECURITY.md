# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | :white_check_mark: (current) |

Pre-1.0: only the latest minor receives security fixes.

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
- Affected codec / subpath (`/avif`, `/png`, `/jpeg`, `/resize`) and input that triggers it
- Minimal reproduction (image dimensions, options, bytes if small)
- Impact — what can an attacker do?
- Suggested fix, if any

### What to expect

1. Acknowledgment — within 48 hours
2. Initial assessment — within 5 business days
3. Fix timeline by severity: Critical 1–3 days, High 1–2 weeks, Medium 2–4 weeks, Low next release
4. Credit in the release notes if desired

## Security Model

- **Memory safety** — all codecs are Rust compiled to `wasm32-unknown-unknown`; the WASM sandbox
  bounds every load/store, so a malformed input cannot read outside the module's linear memory.
  The workspace crates contain no `unsafe` blocks.
- **No dynamic code generation** — no Emscripten, no `new Function`, no `eval`. The browser test
  suite runs under `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'` with no
  `'unsafe-eval'`, which would fail if any glue needed it.
- **Allocation guard** — every WASM module exports `check_dimensions(width, height, maxPixels)`
  (default 50 000 000 pixels) and the JS wrapper calls it *before* the RGBA buffer is copied into
  WASM memory. Rust re-validates with 64-bit math inside each encoder, so `width * height`
  overflow, a short buffer or a decompression-bomb-style dimension pair is rejected before any
  allocation.
- **Linear-light resize** allocates roughly 16 bytes per source pixel for its f32 scratch buffers
  in addition to the input/output image; keep `maxPixels` tuned for that path.
- **No network access, no filesystem access from WASM** — the modules have no WASI imports.
- **WASM source is trusted input** — like any WebAssembly library, only load `.wasm`/glue from
  your own bundle or a CDN you trust. The `wasm` / `glueUrl` options accept arbitrary URLs and
  `WebAssembly.Module`s by design; never pass user-controlled values there.
- **Dependencies** — runtime dependencies: none. Build-time crates are limited to permissive
  licenses (MIT / Apache-2.0 / BSD-2 / BSD-3 / Zlib / IJG); GPL crates such as `imagequant` are
  excluded. `npm audit` and Dependabot cover the dev toolchain.

## Security Best Practices for Consumers

- Validate uploads (size and pixel dimensions) and rely on `maxPixels` rather than trusting byte size
- Keep `Content-Security-Policy` tight: `script-src 'self' 'wasm-unsafe-eval'` is enough
- Serve `.wasm` with `Content-Type: application/wasm`
- Pin a version or use a lockfile, and enable npm provenance verification (`npm audit signatures`)
- Report issues privately as described above
