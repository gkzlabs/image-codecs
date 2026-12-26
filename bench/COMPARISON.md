# Comparative Benchmarks — `@gkzlabs/image-codecs` v1.0.0

> Generated automatically by `bench/compare/report.mjs` from `results/full.json`. All outputs from `@gkzlabs/image-codecs` are verified bit-exact deterministic (SHA-256 recorded per run; see `tests/fixtures/golden-hashes-v1.0.json`).

## Environment & Methodology
- **Hardware / OS:** Apple M4 (10-core) · macOS 27.2.1 (Darwin 27.2.0) · 24 GB RAM
- **Runtimes:** Node.js v22.22.3 · Chromium 159.0.8154.113 (Playwright)
- **Versions:** `@gkzlabs/image-codecs@1.0.0` · `@jsquash/avif@2.1.1` · `@jsquash/jpeg@1.6.0` · `@jsquash/png@3.1.1` · `@jsquash/oxipng@2.3.0` · `@jsquash/resize@2.1.1`
- **Corpus:** primary tables use `photo-1920x1080` (1920×1080 CC0 photograph, Wikimedia); capability quantize uses `ui-1920x1080` (1920×1080 HTML fixture with alpha). Provenance and SHA-256: `bench/compare/corpus/MANIFEST.md`.
- **Timing:** warm-up + measured rounds in one isolated Node subprocess per candidate (`/usr/bin/time -l`); browser fresh context/page per candidate with cache disabled. `n=3` rounds for AVIF / zopfli / oxipng, `n=7` for fast ops (Node) and `n=7` for browser ops except oxipng `n=3`. Report is median; p95 with n=3 equals max.
- **Quality Parity:** lossy AVIF/JPEG (and Canvas JPEG) are bisected per encoder to **SSIM 0.95** on RGB; every encoded output is decoded by one common decoder per environment (Node: jsquash decoders; browser: Chromium `createImageBitmap`). SSIM uses an 11×11 Gaussian window (σ=1.5, K1=0.01, K2=0.03, L=255), RGB-only for lossy codecs. Lossless PNG must be PSNR ∞ / SSIM 1.
- **Peak Memory:** Node peak RSS via isolated subprocess (`/usr/bin/time -l` on macOS); `@gkzlabs` peak WASM linear memory (`memory.buffer.byteLength` after encode) is reported separately — `@jsquash/*` does not export `WebAssembly.Memory`, so it is N/A there. Browser JS heap is CDP `JSHeapUsedSize` delta; Canvas2D GPU/Skia backing stores are outside that heap and not comparable to WASM memory.
- **Scope of this run:** Primary tables: photo-1920x1080 (CC0, 1920×1080). Capability row: quantize + png on ui-1920x1080. 4K/WebGPU hardware rows are not part of this run.

---

### 1. Node.js — Speed, Output Size, Quality & Peak RSS (`photo-1920x1080`)

| Task | Candidate | Median (ms) | p95 (ms) | Output Size | SSIM (RGB) | PSNR (dB) | Peak RSS (MB) | WASM Mem (MB)* |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **AVIF** (speed 6, matched SSIM) | `@gkzlabs/image-codecs/avif` | 10134.0 | 10461.8 | 164.4 kB | 0.9517 | 40.15 | 142.3 MB | 58.9 MB |
|  | `@jsquash/avif` | 928.5 | 999.6 | 167.9 kB | 0.9492 | 40.13 | 198.1 MB | — |
| **JPEG** (matched SSIM) | `@gkzlabs/image-codecs/jpeg` | 44.3 | 47.6 | 354.2 kB | 0.9475 | 38.30 | 103.8 MB | 27.0 MB |
|  | `@jsquash/jpeg` | 193.1 | 216.7 | 257.6 kB | 0.9459 | 39.06 | 111.4 MB | — |
| **PNG Lossless** | `@gkzlabs/image-codecs/png` (l1) | 122.5 | 123.9 | 2656.5 kB | 1.0000 | ∞ | 119.7 MB | 26.3 MB |
|  | `@gkzlabs/image-codecs/png` (l2 zopfli) | 19926.5 | 20351.6 | 2443.7 kB | 1.0000 | ∞ | 163.9 MB | 103.8 MB |
|  | `@jsquash/png` | 23.7 | 30.9 | 3686.4 kB | 1.0000 | ∞ | 132.1 MB | — |
|  | `@jsquash/png` + `@jsquash/oxipng` (l2) | 1610.5 | 1836.3 | 2435.8 kB | 1.0000 | ∞ | 166.9 MB | — |
| **Resize** (Lanczos3 sRGB, 1080p → 720p) | `@gkzlabs/image-codecs/resize` | 24.0 | 27.9 | — | 0.9964 | — | 128.4 MB | 25.9 MB |
|  | `@jsquash/resize` | 61.5 | 63.9 | — | ref | — | 193.0 MB | — |

*\*WASM Mem = peak `memory.buffer.byteLength` of `@gkzlabs/image-codecs` only.*

Matched quality by SSIM bisection: AVIF `@gkzlabs` q=83 vs `@jsquash` q=68; JPEG `@gkzlabs` q=76 vs `@jsquash` q=83. Resize rows compare cross-candidate SSIM against `@jsquash/resize`.

---

### 2. Browser (Chromium) — Including Native `Canvas2D` (`photo-1920x1080`)

> **Canvas2D Timing Scope:** includes `putImageData()` upload + `convertToBlob()` for encodes; resize includes `drawImage()` + `getImageData()` (source upload prepared before timed rounds).  
> **Memory Note:** browser JS heap (CDP `JSHeapUsedSize`) excludes Canvas2D GPU/Skia backing stores; do not compare directly against WASM linear memory. Module rows show cold `import + fetch/compile/instantiate` as Setup.

| Task | Candidate | Total Median (ms) | Upload / Setup (ms) | Output Size | SSIM (RGB) | JS Heap Delta (MB) |
|---|---|---:|---:|---:|---:|---:|
| **JPEG** | `@gkzlabs/image-codecs/jpeg` | 36.7 | 5.6 | 354.2 kB | 0.9475 | 0.47 |
|  | `@jsquash/jpeg` | 180.0 | 6.9 | 257.6 kB | 0.9459 | 0.54 |
|  | Browser `Canvas2D` | 10.6 | 0.2 | 294.7 kB | 0.9519 | 0.43 |
| **PNG** | `@gkzlabs/image-codecs/png` (l1) | 95.3 | 6.4 | 2656.5 kB | 1.0000 | 0.46 |
|  | `@jsquash/png` | 22.5 | 8.8 | 3686.4 kB | 1.0000 | 0.40 |
|  | `@jsquash/png` + `@jsquash/oxipng` (l2) | 1631.1 | 13.3 | 2435.8 kB | 1.0000 | 0.46 |
|  | Browser `Canvas2D` | 49.5 | 0.4 | 3457.9 kB | 1.0000 | 0.47 |
| **Resize** (1080p → 720p) | `@gkzlabs/image-codecs/resize` | 20.8 | 5.4 | — | — | 0.37 |
|  | `@jsquash/resize` | 45.6 | 7.8 | — | — | 0.20 |
|  | Browser `Canvas2D` | 11.5 | — | — | — | 0.25 |

Canvas JPEG matched quality: 0.768 (SSIM 0.9519).

---

### 3. Bundle Size & Cold Start (Fresh Process / Page)

> Counts shipped `.js` glue + `.wasm` + all transitive runtime dependencies, compressed per file (gzip level 9, brotli quality 11). Static closure; skipped unused dynamic branches are documented in `bundle-size.mjs`. The `@jsquash/avif` MT closure used by a crossOriginIsolated page measures 849.2 kB brotli (vs ST 835.0 kB).

| Codec | Candidate | Transfer (Brotli) | Transfer (Gzip) | Import + Compile (ms) | First Encode (ms) | Runtime Deps |
|---|---|---:|---:|---:|---:|---:|
| **AVIF** | `@gkzlabs/image-codecs/avif` | 271.9 kB | 346.2 kB | 10.5 | 9866.8 | **0** |
|  | `@jsquash/avif` | 835.0 kB | 1113.2 kB | 8.1 | 1035.4 | `wasm-feature-detect` |
| **JPEG** | `@gkzlabs/image-codecs/jpeg` | 25.5 kB | 29.8 kB | 11.9 | 68.0 | **0** |
|  | `@jsquash/jpeg` | 59.5 kB | 71.0 kB | 6.1 | 203.3 | 0 |
| **PNG** | `@gkzlabs/image-codecs/png` (l1) | 105.2 kB | 123.4 kB | 11.2 | 130.2 | **0** |
|  | `@jsquash/png` + `@jsquash/oxipng` | 139.1 kB | 164.8 kB | 43.6 | 2048.7 | `wasm-feature-detect` |
| **Resize** | `@gkzlabs/image-codecs/resize` | 34.2 kB | 40.0 kB | 12.1 | 35.7 | **0** |
|  | `@jsquash/resize` | 21.0 kB | 24.2 kB | 12.4 | 160.4 | 0 |

Cold start is measured in a fresh Node subprocess per candidate: import → read → compile → instantiate → first encode.

---

### 4. `@gkzlabs/image-codecs` Capability-Only Rows (No Direct `@jsquash` / `Canvas2D` Equivalent)

| Feature | Input | Median (ms) | Output / Quality | Peak WASM Mem (MB) | Notes |
|---|---|---:|---:|---:|---|
| **Lossy PNG** (`/quantize` + `/png`) | `ui-1920x1080` | 147.3 | 380.7 kB · SSIM 0.7946 | 24.4 MB | Deterministic Floyd–Steinberg, 256 colors |
| **Linear-Light Resize** (`/resize`) | `photo-1920x1080` → 1280×720 | 32.9 | 1280×720 rgba, sha256 `24b62f2b5ab9…` | 12.9 MB | Gamma-correct, flat CSR taps |
| **WebGPU 4K Pipeline** (`/webgpu`) | `photo-3840x2160` | — | — | — | **Not measured in this run** — hardware GPU only (Apple M4), skipped on SwiftShader; requires a dedicated hardware WebGPU run |

Generated 2026-12-26T17:48:48.795Z from `bench/compare/results/full.json` · internal micro-benchmarks: [BENCHMARKS.md](./BENCHMARKS.md)

