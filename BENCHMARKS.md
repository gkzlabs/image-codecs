# Benchmarks

Measured 2026-12-26 with `npm run bench` on Node v22.22.3 (darwin 27.2.0 arm64).

- CPU: Apple M4 (10 logical cores)
- Image: synthetic photo-like RGBA (gradients + texture + flat card + alpha edge), deterministic seed
- Reported value: median wall time of encode/resize only (WASM already instantiated, one warm-up run)
- Re-run locally to compare your machine: `npm run build && npm run bench`

| Image | Operation | Median | Output |
| ----- | --------- | -----: | -----: |
| 1280x720 | avif q50 s6 | 4038.7 ms | 76.7 kB |
| 1280x720 | avif q50 s8 | 3900.9 ms | 76.7 kB |
| 1280x720 | avif q50 s10 | 1752.6 ms | 86.9 kB |
| 1280x720 | png level 1 (sirocco) | 97.7 ms | 1718.4 kB |
| 1280x720 | png level 2 (zopfli 3) | 5700.1 ms | 1590.9 kB |
| 1280x720 | quantize 256 (floyd) | 107.9 ms | 901.0 kB palette+indices |
| 1280x720 | png indexed q256 (level 1) | 22.6 ms | 585.4 kB |
| 1280x720 | png lossy colors=256 (level 1) | 132.9 ms | 585.4 kB |
| 1280x720 | ops blur sigma 4 | 36.0 ms | 3.52 MB rgba |
| 1280x720 | ops sharpen sigma 1 amount 1 | 36.4 ms | 3.52 MB rgba |
| 1280x720 | svg rasterize (original size) | 38.6 ms | 3.52 MB rgba |
| 1280x720 | jpeg q75 prog 4:4:4 | 22.1 ms | 199.8 kB |
| 1280x720 | jpeg q75 prog 4:2:0 | 15.8 ms | 185.1 kB |
| 1280x720 | resize lanczos3 (half) | 12.0 ms | 0.88 MB rgba |
| 1280x720 | resize lanczos3 (half, linear light) | 94.0 ms | 0.88 MB rgba |
| 1920x1080 | avif q50 s6 | 9170.4 ms | 174.2 kB |
| 1920x1080 | avif q50 s8 | 9074.4 ms | 174.2 kB |
| 1920x1080 | avif q50 s10 | 4355.3 ms | 195.2 kB |
| 1920x1080 | png level 1 (sirocco) | 221.3 ms | 3787.2 kB |
| 1920x1080 | png level 2 (zopfli 3) | 12889.7 ms | 3502.6 kB |
| 1920x1080 | quantize 256 (floyd) | 156.2 ms | 2026.0 kB palette+indices |
| 1920x1080 | png indexed q256 (level 1) | 48.7 ms | 1337.6 kB |
| 1920x1080 | png lossy colors=256 (level 1) | 210.3 ms | 1337.6 kB |
| 1920x1080 | ops blur sigma 4 | 80.0 ms | 7.91 MB rgba |
| 1920x1080 | ops sharpen sigma 1 amount 1 | 81.5 ms | 7.91 MB rgba |
| 1920x1080 | svg rasterize (original size) | 85.7 ms | 7.91 MB rgba |
| 1920x1080 | jpeg q75 prog 4:4:4 | 48.8 ms | 445.4 kB |
| 1920x1080 | jpeg q75 prog 4:2:0 | 35.5 ms | 412.9 kB |
| 1920x1080 | resize lanczos3 (half) | 22.6 ms | 1.98 MB rgba |
| 1920x1080 | resize lanczos3 (half, linear light) | 219.5 ms | 1.98 MB rgba |

## Notes

- `avif` speed 1 is much slower and smaller than speed 6/8; use speed 8–10 for interactive previews.
- `png` default is level 1 (`sirocco` level 6): fast, within a few percent of zopfli. Level 0 uses sirocco level 1, levels 2..6 use zopfli (3/5/8/12/15 iterations) — level 2 is ~30x slower than level 1 at 1080p for ~6-7% smaller output.
- `quantize` (binned histogram → exoquant K-Means palette → integer lookup-table remap, Floyd–Steinberg dither) is deterministic; `dither: "none"` skips error diffusion and compresses better.
- `png indexed` encodes already-quantized pixels (1/2/4/8-bit indexed PNG) in milliseconds; `png lossy colors=256` = `quantize` + `png indexed` in one call.
- `jpeg` progressive + optimized Huffman tables costs a little more CPU than baseline for a smaller file.
- `ops blur` / `ops sharpen` are separable Gaussian passes on premultiplied alpha (wasm32 SIMD128 f32x4 taps, one f32 plane); sharpen = blur + unsharp combination. Cost grows linearly with the kernel radius (25 taps at sigma 4, 385 at the sigma 64 clamp).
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
