# Benchmarks

Measured 2026-12-26 with `npm run bench` on Node v22.22.3 (darwin 27.2.0 arm64).

- CPU: Apple M4 (10 logical cores)
- Image: synthetic photo-like RGBA (gradients + texture + flat card + alpha edge), deterministic seed
- Reported value: median wall time of encode/resize only (WASM already instantiated, one warm-up run)
- Re-run locally to compare your machine: `npm run build && npm run bench`

- Peak WASM memory: `memory.buffer.byteLength` after the op in a fresh 1080p process (high-water mark; includes the module's own data/heap, decimal MB), only measured for 1920×1080

| Image | Operation | Median | Output | Peak Wasm (1080p) |
| ----- | --------- | -----: | -----: | ----------------: |
| 1280x720 | avif q50 s6 | 3360.8 ms | 76.7 kB | — |
| 1280x720 | avif q50 s8 | 3372.5 ms | 76.7 kB | — |
| 1280x720 | avif q50 s10 | 1428.3 ms | 86.9 kB | — |
| 1280x720 | png level 1 (zlib-rs stream) | 66.3 ms | 1704.6 kB | — |
| 1280x720 | png level 2 (zopfli 3) | 5733.6 ms | 1590.9 kB | — |
| 1280x720 | quantize 256 (floyd) | 75.1 ms | 901.0 kB palette+indices | — |
| 1280x720 | png indexed q256 (level 1) | 20.4 ms | 502.8 kB | — |
| 1280x720 | png lossy colors=256 (level 1) | 96.3 ms | 502.8 kB | — |
| 1280x720 | ops blur sigma 4 | 32.4 ms | 3.52 MB rgba | — |
| 1280x720 | ops sharpen sigma 1 amount 1 | 21.0 ms | 3.52 MB rgba | — |
| 1280x720 | svg rasterize (original size) | 36.4 ms | 3.52 MB rgba | — |
| 1280x720 | jpeg q75 prog 4:4:4 | 21.1 ms | 199.8 kB | — |
| 1280x720 | jpeg q75 prog 4:2:0 | 15.3 ms | 185.1 kB | — |
| 1280x720 | resize lanczos3 (half) | 9.7 ms | 0.88 MB rgba | — |
| 1280x720 | resize lanczos3 (half, linear light) | 7.6 ms | 0.88 MB rgba | — |
| 1920x1080 | avif q50 s6 | 7493.4 ms | 174.2 kB | 78.8 MB |
| 1920x1080 | avif q50 s8 | 6833.4 ms | 174.2 kB | 78.8 MB |
| 1920x1080 | avif q50 s10 | 3045.3 ms | 195.2 kB | 78.8 MB |
| 1920x1080 | png level 1 (zlib-rs stream) | 144.5 ms | 3743.1 kB | 25.6 MB |
| 1920x1080 | png level 2 (zopfli 3) | 12865.1 ms | 3502.6 kB | 145.7 MB |
| 1920x1080 | quantize 256 (floyd) | 115.7 ms | 2026.0 kB palette+indices | 15.7 MB |
| 1920x1080 | png indexed q256 (level 1) | 44.0 ms | 1175.6 kB | 29.3 MB |
| 1920x1080 | png lossy colors=256 (level 1) | 153.7 ms | 1175.6 kB | 29.3 MB |
| 1920x1080 | ops blur sigma 4 | 64.2 ms | 7.91 MB rgba | 51.0 MB |
| 1920x1080 | ops sharpen sigma 1 amount 1 | 44.3 ms | 7.91 MB rgba | 51.0 MB |
| 1920x1080 | svg rasterize (original size) | 81.9 ms | 7.91 MB rgba | 17.9 MB |
| 1920x1080 | jpeg q75 prog 4:4:4 | 47.7 ms | 445.4 kB | 28.3 MB |
| 1920x1080 | jpeg q75 prog 4:2:0 | 34.3 ms | 412.9 kB | 28.3 MB |
| 1920x1080 | resize lanczos3 (half) | 22.6 ms | 1.98 MB rgba | 24.2 MB |
| 1920x1080 | resize lanczos3 (half, linear light) | 16.2 ms | 1.98 MB rgba | 11.9 MB |

## Notes

- `avif` speed 1 is much slower and smaller than speed 6/8; use speed 8–10 for interactive previews.
- `png` default is level 1: adaptive filters streamed row-by-row into `flate2` + `zlib-rs` level 3 (no full filtered buffer, ~8.4 MB less peak scratch than collecting every scanline); RGBA output borrows the caller's buffer instead of cloning it (~8.3 MB less peak). Level 0 uses sirocco level 1, levels 2..6 use zopfli (3/5/8/12/15 iterations) — level 2 is ~70x slower than level 1 at 1080p for ~7% smaller output.
- `quantize` (fixed paged histogram → exoquant K-Means palette, 4 iterations → SIMD128-built integer lookup table → fixed-point Floyd–Steinberg / ordered / none dither) is deterministic; `dither: "none"` skips error diffusion and compresses better.
- `png indexed` encodes already-quantized pixels (1/2/4/8-bit indexed PNG) in milliseconds; `png lossy colors=256` = `quantize` + `png indexed` in one call.
- `jpeg` progressive + optimized Huffman tables costs a little more CPU than baseline for a smaller file.
- `avif` ships binaryen `-O3` (rav1e hot loops beat `-Oz` by ~20%), `ops` `-O3` and `svg` `-O3` (98.7 → 90.4 ms at 1080p); other modules stay `-Oz`. `ravif` already takes its RGB-only encode path for all-opaque input (no alpha plane): opaque 1080p AVIF peaks at 72.7 MB / 6.0 s vs 78.8 MB / 7.6 s with an alpha plane. `ops blur` / `ops sharpen` are separable Gaussian passes on premultiplied alpha (wasm32 SIMD128 f32x4 taps, one f32 plane; `finish_row` un-premultiplies + unsharp-combines four channels at once with f32x4); sharpen = blur + unsharp combination. Gaussian cost grows linearly with the kernel radius (25 taps at sigma 4); `blur` at sigma >= 8 switches to three sliding-window box passes (O(1) in radius, 3-box vs Gaussian MAE 1.6/255 at the threshold).
- `svg rasterize` (resvg/usvg 0.51 + tiny-skia, no text feature) includes parsing the SVG string on every call — cache the RGBA result if the same SVG is rasterized repeatedly.
- `resize` linear light also runs SIMD128 f32x4 separable taps with table-driven sRGB transfer functions, streaming source rows through a small ring buffer instead of two full f32 planes (peak WASM memory 59.3 → 11.9 MB and ~40% faster at 1080p half-size); it is now faster than the default sRGB resize at large downscales.
- First call per codec in a process also pays WASM instantiation and is not included in these numbers.

Reference: `measure()` with 1–2 warm-up runs; `0.3 ms` for a 64x64 JPEG on an already-warm loader.

## Environment

```
node     v22.22.3
platform darwin 27.2.0 arm64
cpu      Apple M4 (10 cores)
```
