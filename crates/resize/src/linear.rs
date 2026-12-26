//! Gamma-correct (linear light) resampler.
//!
//! Why this exists: `fast_image_resize` has no linear-light mode, and enabling
//! its `F32x4` pixel type (to resample in float) pulls every other pixel type
//! into the artifact and grows the WASM from ~25 kB to ~266 kB brotli. So the
//! sRGB path uses the SIMD crate (`only_u8x4`) and this module implements the
//! linear-light path directly: separable convolution on premultiplied f32.
//!
//! Semantics match a classic high-quality resizer:
//! * filter support widens by 1/scale when downscaling (anti-aliasing)
//! * taps outside the image are dropped and the remaining weights renormalised
//! * alpha is premultiplied before resampling and unpremultiplied after

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;

/// Resampling kernel. The discriminant matches `RESIZE_FILTER_IDS` in `src/resize.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kernel {
    Lanczos3,
    Mitchell,
    Bilinear,
}

impl Kernel {
    pub fn from_u8(filter: u8) -> Option<Self> {
        match filter {
            0 => Some(Kernel::Lanczos3),
            1 => Some(Kernel::Mitchell),
            2 => Some(Kernel::Bilinear),
            _ => None,
        }
    }

    /// Radius of the kernel in source pixels (at scale 1).
    fn support(self) -> f64 {
        match self {
            Kernel::Lanczos3 => 3.0,
            Kernel::Mitchell => 2.0,
            Kernel::Bilinear => 1.0,
        }
    }

    fn eval(self, x: f64) -> f64 {
        match self {
            Kernel::Lanczos3 => lanczos3(x),
            Kernel::Mitchell => mitchell(x),
            Kernel::Bilinear => (1.0 - x.abs()).max(0.0),
        }
    }
}

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-8 {
        1.0
    } else {
        let px = std::f64::consts::PI * x;
        px.sin() / px
    }
}

fn lanczos3(x: f64) -> f64 {
    let x = x.abs();
    if x < 3.0 {
        sinc(x) * sinc(x / 3.0)
    } else {
        0.0
    }
}

/// Mitchell–Netravali bicubic with B = C = 1/3 (the classic "Mitchell").
fn mitchell(x: f64) -> f64 {
    let x = x.abs();
    const B: f64 = 1.0 / 3.0;
    const C: f64 = 1.0 / 3.0;
    if x < 1.0 {
        ((12.0 - 9.0 * B - 6.0 * C) * x.powi(3)
            + (-18.0 + 12.0 * B + 6.0 * C) * x.powi(2)
            + (6.0 - 2.0 * B))
            / 6.0
    } else if x < 2.0 {
        ((-B - 6.0 * C) * x.powi(3)
            + (6.0 * B + 30.0 * C) * x.powi(2)
            + (-12.0 * B - 48.0 * C) * x
            + (8.0 * B + 24.0 * C))
            / 6.0
    } else {
        0.0
    }
}

#[inline]
fn srgb_to_linear(c: u8) -> f32 {
    let x = c as f32 / 255.0;
    if x <= 0.04045 {
        x / 12.92
    } else {
        ((x + 0.055) / 1.055).powf(2.4)
    }
}

/// 4097-entry table of the sRGB transfer function (linear → sRGB) with linear
/// interpolation — replaces one `powf` per channel per output pixel (1.5M+ powf
/// calls on a 1080p half-size resize) while staying within ±0.05 of an 8-bit step.
const SRGB_LUT_N: usize = 4096;

fn build_srgb_out_lut() -> Vec<f32> {
    (0..=SRGB_LUT_N)
        .map(|i| {
            let x = i as f32 / SRGB_LUT_N as f32;
            if x <= 0.0031308 {
                x * 12.92
            } else {
                1.055 * x.powf(1.0 / 2.4) - 0.055
            }
        })
        .collect()
}

#[inline]
fn linear_to_srgb_u8(lut: &[f32], x: f32) -> u8 {
    let x = x.clamp(0.0, 1.0);
    let pos = x * SRGB_LUT_N as f32;
    let i = (pos as usize).min(SRGB_LUT_N - 1);
    let frac = pos - i as f32;
    let s = lut[i] + (lut[i + 1] - lut[i]) * frac;
    (s * 255.0 + 0.5) as u8
}

/// One output sample: the source tap range and its normalised weights.
struct Taps {
    start: usize,
    weights: Vec<f32>,
}

/// Build the tap table for one axis.
///
/// `scale = dst / src`. When downscaling the kernel is stretched by `1/scale`
/// so every source pixel contributes (anti-aliasing); the weights are
/// normalised over the taps that land inside `[0, src)`.
fn build_taps(src: usize, dst: usize, kernel: Kernel) -> Vec<Taps> {
    let scale = dst as f64 / src as f64;
    let dst_scale = if scale < 1.0 { 1.0 / scale } else { 1.0 }; // kernel widening
    let radius = kernel.support() * dst_scale;
    let mut table = Vec::with_capacity(dst);

    for i in 0..dst {
        // Centre of the output pixel in source coordinates.
        let center = (i as f64 + 0.5) / scale - 0.5;

        let left = (center - radius).ceil() as i64;
        let right = (center + radius).floor() as i64;

        let start = left.max(0) as usize;
        let end = right.min(src as i64 - 1);
        if end < start as i64 {
            table.push(Taps {
                start: start.min(src.saturating_sub(1)),
                weights: vec![1.0],
            });
            continue;
        }

        let count = end as usize - start + 1;
        let mut weights: Vec<f32> = Vec::with_capacity(count);
        let mut sum = 0.0f64;
        for j in start..=end as usize {
            // Distance in source pixels, scaled into the kernel's base support.
            let w = kernel.eval(((j as f64) - center) / dst_scale);
            weights.push(w as f32);
            sum += w;
        }
        let inv = if sum != 0.0 { 1.0 / sum } else { 1.0 };
        for w in weights.iter_mut() {
            *w = (*w as f64 * inv) as f32;
        }
        table.push(Taps { start, weights });
    }
    table
}

/// Horizontal pass for ONE source row: `row_in` (sw × 4 f32, premultiplied
/// linear) → `row_out` (dw × 4). Each output pixel accumulates its RGBA taps in
/// one `f32x4` on wasm32 SIMD128 (same tap order as the scalar fallback, so
/// results are bit-identical).
fn horizontal_row(row_in: &[f32], taps: &[Taps], dw: usize, row_out: &mut [f32]) {
    for (x, tap) in taps.iter().enumerate() {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            let mut acc = f32x4_splat(0.0);
            for (k, &w) in tap.weights.iter().enumerate() {
                let px = (tap.start + k) * 4;
                // SAFETY: px + 4 <= row_in.len() (taps are clamped to sw); unaligned 16-byte load.
                unsafe {
                    let v = v128_load(row_in.as_ptr().add(px) as *const v128);
                    acc = f32x4_add(acc, f32x4_mul(v, f32x4_splat(w)));
                }
            }
            // SAFETY: x < dw → x*4 + 4 <= row_out.len().
            unsafe { v128_store(row_out.as_mut_ptr().add(x * 4) as *mut v128, acc) };
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for (k, &w) in tap.weights.iter().enumerate() {
                let px = (tap.start + k) * 4;
                r += row_in[px] * w;
                g += row_in[px + 1] * w;
                b += row_in[px + 2] * w;
                a += row_in[px + 3] * w;
            }
            let out = x * 4;
            row_out[out] = r;
            row_out[out + 1] = g;
            row_out[out + 2] = b;
            row_out[out + 3] = a;
        }
    }
}

/// sRGB8 row → premultiplied linear f32 row (exact same per-pixel arithmetic as
/// the former full-plane conversion).
fn linearize_row(rgba_row: &[u8], srgb_lut: &[f32; 256], row_out: &mut [f32]) {
    for (i, px) in rgba_row.chunks_exact(4).enumerate() {
        let a = px[3] as f32 / 255.0;
        let o = i * 4;
        row_out[o] = srgb_lut[px[0] as usize] * a;
        row_out[o + 1] = srgb_lut[px[1] as usize] * a;
        row_out[o + 2] = srgb_lut[px[2] as usize] * a;
        row_out[o + 3] = a;
    }
}

/// Resize RGBA8 pixels in linear light.
///
/// Streaming separable convolution: source rows are linearised and horizontally
/// resampled on demand into a small ring buffer (`max vertical taps` rows), then
/// each destination row accumulates vertically from those ring rows and finishes
/// straight to sRGB. The per-row arithmetic and tap order are identical to the
/// former two-full-plane version, so the output is bit-identical — but peak
/// memory is O(taps × dst width) instead of 2 full f32 planes (59 MB → ~24 MB
/// at 1080p half-size).
///
/// `rgba` must already be validated (`width * height * 4` bytes).
pub fn resize_linear(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    kernel: Kernel,
) -> Vec<u8> {
    let (sw, sh) = (src_w as usize, src_h as usize);
    let (dw, dh) = (dst_w as usize, dst_h as usize);

    // sRGB → linear, premultiplied by alpha. The 256-entry table is exact
    // (same formula, evaluated once per code value) and removes up to 3 powf
    // calls per source pixel.
    let mut srgb_lut = [0f32; 256];
    for (i, slot) in srgb_lut.iter_mut().enumerate() {
        *slot = srgb_to_linear(i as u8);
    }

    let taps_x = build_taps(sw, dw, kernel);
    let taps_y = build_taps(sh, dh, kernel);
    let row_len = dw * 4;
    let max_window = taps_y
        .iter()
        .map(|t| t.weights.len())
        .max()
        .unwrap_or(1)
        .max(1);

    // Ring of horizontally-resampled linear rows: slot = source row % max_window.
    let mut ring = vec![0f32; max_window * row_len];
    let mut lin_row = vec![0f32; sw * 4];
    let mut acc = vec![0.0f32; row_len];
    let lut = build_srgb_out_lut();
    let mut out = vec![0u8; dw * dh * 4];
    let mut next_src_row = 0usize;

    for (y, tap) in taps_y.iter().enumerate() {
        let need_end = tap.start + tap.weights.len();
        // Materialise only the source rows the vertical window actually needs;
        // tap ranges move monotonically forward, so each row is computed once
        // and its ring slot is never overwritten while the window still uses it.
        while next_src_row < need_end {
            let slot = next_src_row % max_window;
            let src_off = next_src_row * sw * 4;
            linearize_row(&rgba[src_off..src_off + sw * 4], &srgb_lut, &mut lin_row);
            horizontal_row(
                &lin_row,
                &taps_x,
                dw,
                &mut ring[slot * row_len..(slot + 1) * row_len],
            );
            next_src_row += 1;
        }

        acc.fill(0.0);
        for (k, &wt) in tap.weights.iter().enumerate() {
            let sy = tap.start + k;
            let slot = sy % max_window;
            let src_row = &ring[slot * row_len..(slot + 1) * row_len];
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            {
                let wv = f32x4_splat(wt);
                let mut i = 0;
                while i + 4 <= row_len {
                    // SAFETY: i + 4 <= row_len; unaligned 16-byte load/store.
                    unsafe {
                        let v = v128_load(src_row.as_ptr().add(i) as *const v128);
                        let a = v128_load(acc.as_ptr().add(i) as *const v128);
                        v128_store(
                            acc.as_mut_ptr().add(i) as *mut v128,
                            f32x4_add(a, f32x4_mul(v, wv)),
                        );
                    }
                    i += 4;
                }
                for j in i..row_len {
                    acc[j] += src_row[j] * wt;
                }
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            for (a, s) in acc.iter_mut().zip(src_row.iter()) {
                *a += *s * wt;
            }
        }

        let row_out = &mut out[y * dw * 4..(y + 1) * dw * 4];
        for x in 0..dw {
            let p = &acc[x * 4..x * 4 + 4];
            let a = p[3];
            let o = x * 4;
            if a > 1e-6 {
                let inv = 1.0 / a;
                row_out[o] = linear_to_srgb_u8(&lut, p[0] * inv);
                row_out[o + 1] = linear_to_srgb_u8(&lut, p[1] * inv);
                row_out[o + 2] = linear_to_srgb_u8(&lut, p[2] * inv);
            } else {
                row_out[o] = 0;
                row_out[o + 1] = 0;
                row_out[o + 2] = 0;
            }
            row_out[o + 3] = (a.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: u32, h: u32, px: [u8; 4]) -> Vec<u8> {
        px.iter()
            .copied()
            .cycle()
            .take((w * h * 4) as usize)
            .collect()
    }

    #[test]
    fn solid_color_is_preserved() {
        for kernel in [Kernel::Lanczos3, Kernel::Mitchell, Kernel::Bilinear] {
            for (rgb, tol) in [
                ([10u8, 120, 240], 2u8),
                ([128, 128, 128], 1),
                ([255, 255, 255], 0),
            ] {
                let rgba = solid(32, 32, [rgb[0], rgb[1], rgb[2], 255]);
                let out = resize_linear(&rgba, 32, 32, 13, 9, kernel);
                assert_eq!(out.len(), 13 * 9 * 4);
                for px in out.chunks_exact(4) {
                    for c in 0..3 {
                        assert!(
                            (px[c] as i16 - rgb[c] as i16).abs() <= tol as i16,
                            "kernel {kernel:?}: {:?} drifted from {rgb:?}",
                            &px[..3]
                        );
                    }
                    assert_eq!(px[3], 255);
                }
            }
        }
    }

    #[test]
    fn transparent_pixels_do_not_darken_edges() {
        // left half opaque white, right half fully transparent
        let mut rgba = Vec::new();
        for _y in 0..16 {
            for x in 0..16 {
                if x < 8 {
                    rgba.extend_from_slice(&[255, 255, 255, 255]);
                } else {
                    rgba.extend_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
        let out = resize_linear(&rgba, 16, 16, 8, 8, Kernel::Lanczos3);
        for px in out.chunks_exact(4) {
            if px[3] > 16 {
                assert!(px[0] > 200, "opaque region picked up dark fringe: {:?}", px);
            }
        }
    }

    #[test]
    fn midtones_brighten_compared_to_srgb_averaging() {
        // 50% black/white checkerboard: sRGB average is ~127, linear is ~188
        let mut rgba = Vec::new();
        for y in 0..16u32 {
            for x in 0..16u32 {
                let v = if (x + y) % 2 == 0 { 0 } else { 255 };
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        let out = resize_linear(&rgba, 16, 16, 2, 2, Kernel::Bilinear);
        let mid = out[0];
        assert!(mid > 180 && mid < 196, "expected ~188, got {mid}");
    }

    #[test]
    fn upscale_and_downscale_shapes() {
        let rgba = solid(7, 5, [200, 100, 50, 255]);
        let up = resize_linear(&rgba, 7, 5, 21, 15, Kernel::Mitchell);
        assert_eq!(up.len(), 21 * 15 * 4);
        let down = resize_linear(&rgba, 7, 5, 3, 2, Kernel::Lanczos3);
        assert_eq!(down.len(), 3 * 2 * 4);
    }

    #[test]
    fn fully_transparent_stays_transparent() {
        let rgba = solid(8, 8, [0, 0, 0, 0]);
        let out = resize_linear(&rgba, 8, 8, 4, 4, Kernel::Lanczos3);
        assert!(out.chunks_exact(4).all(|px| px[3] == 0 && px[0] == 0));
    }
}
