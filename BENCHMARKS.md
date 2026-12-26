# Benchmarks

Measured 2026-12-26 with `npm run bench` on Node v22.22.3 (darwin 27.2.0 arm64).

- CPU: Apple M4 (10 logical cores)
- Image: synthetic photo-like RGBA (gradients + texture + flat card + alpha edge), deterministic seed
- Reported value: median wall time of encode/resize only (WASM already instantiated, one warm-up run)
- Re-run locally to compare your machine: `npm run build && npm run bench`

| Image | Operation | Median | Output |
| ----- | --------- | -----: | -----: |
| 1280x720 | avif q50 s6 | 3830.3 ms | 76.7 kB |
| 1280x720 | avif q50 s8 | 3662.2 ms | 76.7 kB |
| 1280x720 | avif q50 s10 | 1582.6 ms | 86.9 kB |
| 1280x720 | png level 1 (miniz) | 216.0 ms | 1693.9 kB |
| 1280x720 | png level 2 (zopfli 3) | 5507.0 ms | 1590.9 kB |
| 1280x720 | jpeg q75 prog 4:4:4 | 20.8 ms | 199.8 kB |
| 1280x720 | jpeg q75 prog 4:2:0 | 14.9 ms | 185.1 kB |
| 1280x720 | resize lanczos3 (half) | 9.4 ms | 0.88 MB rgba |
| 1280x720 | resize lanczos3 (half, linear light) | 86.1 ms | 0.88 MB rgba |
| 1920x1080 | avif q50 s6 | 9009.6 ms | 174.2 kB |
| 1920x1080 | avif q50 s8 | 8452.9 ms | 174.2 kB |
| 1920x1080 | avif q50 s10 | 3873.9 ms | 195.2 kB |
| 1920x1080 | png level 1 (miniz) | 494.5 ms | 3742.2 kB |
| 1920x1080 | png level 2 (zopfli 3) | 12316.2 ms | 3502.7 kB |
| 1920x1080 | jpeg q75 prog 4:4:4 | 46.5 ms | 445.4 kB |
| 1920x1080 | jpeg q75 prog 4:2:0 | 33.4 ms | 412.9 kB |
| 1920x1080 | resize lanczos3 (half) | 21.1 ms | 1.98 MB rgba |
| 1920x1080 | resize lanczos3 (half, linear light) | 193.5 ms | 1.98 MB rgba |

## Notes

- `avif` speed 1 is much slower and smaller than speed 6/8; use speed 8–10 for interactive previews.
- `png` default is level 1 (miniz_oxide level 10): fast, within a few percent of zopfli. Levels 2..6 use zopfli (3/5/8/12/15 iterations) — level 2 is ~25x slower than level 1 at 1080p for ~6% smaller output.
- `jpeg` progressive + optimized Huffman tables costs a little more CPU than baseline for a smaller file.
- `resize` linear light runs a f32 convolution in Rust (not the SIMD u8 path), so it is slower than the default sRGB resize.
- First call per codec in a process also pays WASM instantiation and is not included in these numbers.

Reference: `measure()` with 1–2 warm-up runs; `0.3 ms` for a 64x64 JPEG on an already-warm loader.

## Environment

```
node     v22.22.3
platform darwin 27.2.0 arm64
cpu      Apple M4 (10 cores)
```
