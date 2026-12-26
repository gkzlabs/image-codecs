# Benchmarks

Measured 2026-12-26 with `npm run bench` on Node v22.22.3 (darwin 27.2.0 arm64).

- CPU: Apple M4 (10 logical cores)
- Image: synthetic photo-like RGBA (gradients + texture + flat card + alpha edge), deterministic seed
- Reported value: median wall time of encode/resize only (WASM already instantiated, one warm-up run)
- Re-run locally to compare your machine: `npm run build && npm run bench`

| Image | Operation | Median | Output |
| ----- | --------- | -----: | -----: |
| 1280x720 | avif q50 s6 | 3819.0 ms | 76.7 kB |
| 1280x720 | avif q50 s8 | 3646.7 ms | 76.7 kB |
| 1280x720 | avif q50 s10 | 1580.3 ms | 86.9 kB |
| 1280x720 | png level 1 (miniz) | 217.8 ms | 1693.9 kB |
| 1280x720 | png level 2 (zopfli 3) | 5520.8 ms | 1590.9 kB |
| 1280x720 | quantize 256 (floyd) | 2512.8 ms | 901.0 kB palette+indices |
| 1280x720 | png indexed q256 (level 1) | 78.3 ms | 627.1 kB |
| 1280x720 | png lossy colors=256 (level 1) | 2591.0 ms | 627.1 kB |
| 1280x720 | ops blur sigma 4 | 194.1 ms | 3.52 MB rgba |
| 1280x720 | ops sharpen sigma 1 amount 1 | 87.1 ms | 3.52 MB rgba |
| 1280x720 | svg rasterize (original size) | 36.7 ms | 3.52 MB rgba |
| 1280x720 | jpeg q75 prog 4:4:4 | 20.7 ms | 199.8 kB |
| 1280x720 | jpeg q75 prog 4:2:0 | 14.9 ms | 185.1 kB |
| 1280x720 | resize lanczos3 (half) | 9.4 ms | 0.88 MB rgba |
| 1280x720 | resize lanczos3 (half, linear light) | 86.0 ms | 0.88 MB rgba |
| 1920x1080 | avif q50 s6 | 8989.1 ms | 174.2 kB |
| 1920x1080 | avif q50 s8 | 8408.2 ms | 174.2 kB |
| 1920x1080 | avif q50 s10 | 3888.8 ms | 195.2 kB |
| 1920x1080 | png level 1 (miniz) | 498.5 ms | 3742.2 kB |
| 1920x1080 | png level 2 (zopfli 3) | 12372.8 ms | 3502.7 kB |
| 1920x1080 | quantize 256 (floyd) | 4823.5 ms | 2026.0 kB palette+indices |
| 1920x1080 | png indexed q256 (level 1) | 183.6 ms | 1400.0 kB |
| 1920x1080 | png lossy colors=256 (level 1) | 4998.6 ms | 1400.0 kB |
| 1920x1080 | ops blur sigma 4 | 427.7 ms | 7.91 MB rgba |
| 1920x1080 | ops sharpen sigma 1 amount 1 | 191.8 ms | 7.91 MB rgba |
| 1920x1080 | svg rasterize (original size) | 82.0 ms | 7.91 MB rgba |
| 1920x1080 | jpeg q75 prog 4:4:4 | 47.5 ms | 445.4 kB |
| 1920x1080 | jpeg q75 prog 4:2:0 | 33.4 ms | 412.9 kB |
| 1920x1080 | resize lanczos3 (half) | 21.1 ms | 1.98 MB rgba |
| 1920x1080 | resize lanczos3 (half, linear light) | 193.5 ms | 1.98 MB rgba |

## Notes

- `avif` speed 1 is much slower and smaller than speed 6/8; use speed 8–10 for interactive previews.
- `png` default is level 1 (miniz_oxide level 10): fast, within a few percent of zopfli. Levels 2..6 use zopfli (3/5/8/12/15 iterations) — level 2 is ~25x slower than level 1 at 1080p for ~6% smaller output.
- `quantize` (exoquant K-Means + Floyd–Steinberg, deterministic) is the expensive step of the lossy PNG path — seconds at 1080p; `dither: "none"` is ~15% faster and compresses better.
- `png indexed` encodes already-quantized pixels (1/2/4/8-bit indexed PNG) in milliseconds; `png lossy colors=256` = `quantize` + `png indexed` in one call.
- `jpeg` progressive + optimized Huffman tables costs a little more CPU than baseline for a smaller file.
- `ops blur` / `ops sharpen` are pure-Rust separable Gaussian passes on premultiplied alpha; sharpen = blur + unsharp combination, so it costs ~2× blur.
- `svg rasterize` (resvg/usvg 0.51 + tiny-skia, no text feature) includes parsing the SVG string on every call — cache the RGBA result if the same SVG is rasterized repeatedly.
- `resize` linear light runs a f32 convolution in Rust (not the SIMD u8 path), so it is slower than the default sRGB resize.
- First call per codec in a process also pays WASM instantiation and is not included in these numbers.

Reference: `measure()` with 1–2 warm-up runs; `0.3 ms` for a 64x64 JPEG on an already-warm loader.

## Environment

```
node     v22.22.3
platform darwin 27.2.0 arm64
cpu      Apple M4 (10 cores)
```
