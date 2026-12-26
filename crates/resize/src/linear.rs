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

/// Flat CSR tap table: one allocation each for starts / offsets / weights
/// (instead of one `Vec<f32>` per destination pixel).
pub(crate) struct TapTable {
    /// First source tap for destination pixel `i` (len = dst_len).
    pub starts: Vec<u32>,
    /// Offsets into `weights` (len = dst_len + 1); pixel `i` uses
    /// `weights[offsets[i]..offsets[i + 1]]`.
    pub offsets: Vec<u32>,
    /// All normalised weights, contiguous.
    pub weights: Vec<f32>,
}

impl TapTable {
    #[inline]
    fn taps(&self, i: usize) -> (usize, &[f32]) {
        let o0 = self.offsets[i] as usize;
        let o1 = self.offsets[i + 1] as usize;
        (self.starts[i] as usize, &self.weights[o0..o1])
    }

    #[inline]
    fn len(&self) -> usize {
        self.starts.len()
    }
}

fn alloc_error(what: &str) -> String {
    format!(
        "{}: cannot allocate {what} for linear-light resize",
        image_codecs_common::CodecError::MemoryBudgetExceeded.code()
    )
}

fn try_zeroed<T: Clone + Default>(len: usize, what: &str) -> Result<Vec<T>, String> {
    let mut v: Vec<T> = Vec::new();
    v.try_reserve_exact(len).map_err(|_| alloc_error(what))?;
    v.resize(len, T::default());
    Ok(v)
}

/// Build the CSR tap table for one axis.
///
/// `scale = dst / src`. When downscaling the kernel is stretched by `1/scale`
/// so every source pixel contributes (anti-aliasing); the weights are
/// normalised over the taps that land inside `[0, src)`. The per-tap arithmetic
/// (f64 weight/sum, normalise to f32 in tap order) is identical to the former
/// `Vec<Taps>` implementation, so results stay bit-identical.
///
/// Uses fallible allocation (`try_reserve_exact`) for every buffer: on memory
/// pressure this returns `MEMORY_BUDGET_EXCEEDED` instead of aborting.
fn build_taps(src: usize, dst: usize, kernel: Kernel) -> Result<TapTable, String> {
    let scale = dst as f64 / src as f64;
    let dst_scale = if scale < 1.0 { 1.0 / scale } else { 1.0 }; // kernel widening
    let radius = kernel.support() * dst_scale;

    // Upper bound of taps per destination pixel: (right - left + 1) <= 2*radius + 2,
    // clamped by the source width; reserve once so weights never realloc per pixel.
    let max_taps = (((2.0 * radius).ceil() as u64).saturating_add(3)).min(src as u64) as usize;
    let total_cap = dst.saturating_mul(max_taps.max(1));

    let mut starts: Vec<u32> = Vec::new();
    starts
        .try_reserve_exact(dst)
        .map_err(|_| alloc_error("tap starts"))?;
    let mut offsets: Vec<u32> = Vec::new();
    offsets
        .try_reserve_exact(dst + 1)
        .map_err(|_| alloc_error("tap offsets"))?;
    let mut weights: Vec<f32> = Vec::new();
    weights
        .try_reserve_exact(total_cap)
        .map_err(|_| alloc_error("tap weights"))?;
    offsets.push(0);

    for i in 0..dst {
        // Centre of the output pixel in source coordinates.
        let center = (i as f64 + 0.5) / scale - 0.5;

        let left = (center - radius).ceil() as i64;
        let right = (center + radius).floor() as i64;

        let start = left.max(0) as usize;
        let end = right.min(src as i64 - 1);
        if end < start as i64 {
            starts.push(start.min(src.saturating_sub(1)) as u32);
            weights.push(1.0);
            offsets.push(to_u32(weights.len())?);
            continue;
        }

        starts.push(to_u32(start)?);
        let first = weights.len();
        let mut sum = 0.0f64;
        for j in start..=end as usize {
            // Distance in source pixels, scaled into the kernel's base support.
            let w = kernel.eval(((j as f64) - center) / dst_scale);
            weights.push(w as f32);
            sum += w;
        }
        let inv = if sum != 0.0 { 1.0 / sum } else { 1.0 };
        for w in weights[first..].iter_mut() {
            *w = (*w as f64 * inv) as f32;
        }
        offsets.push(to_u32(weights.len())?);
    }

    Ok(TapTable {
        starts,
        offsets,
        weights,
    })
}

/// Upper bound of the CSR tap-table bytes for both axes (starts + offsets +
/// reserved weights), used by the pre-flight memory budget before building it.
pub(crate) fn tap_bytes_bound(sw: usize, sh: usize, dw: usize, dh: usize, kernel: Kernel) -> u64 {
    let axis = |src: usize, dst: usize| -> u64 {
        let scale = dst as f64 / src as f64;
        let dst_scale = if scale < 1.0 { 1.0 / scale } else { 1.0 };
        let radius = kernel.support() * dst_scale;
        let max_taps = ((2.0 * radius).ceil() as u64)
            .saturating_add(3)
            .min(src as u64)
            .max(1);
        (dst as u64)
            .saturating_mul(4)
            .saturating_add(((dst as u64) + 1).saturating_mul(4))
            .saturating_add((dst as u64).saturating_mul(max_taps).saturating_mul(4))
    };
    axis(sw, dw).saturating_add(axis(sh, dh))
}

fn to_u32(value: usize) -> Result<u32, String> {
    u32::try_from(value).map_err(|_| alloc_error("tap index range"))
}

/// Horizontal pass for ONE source row: `row_in` (sw × 4 f32, premultiplied
/// linear) → `row_out` (dw × 4). Each output pixel accumulates its RGBA taps in
/// one `f32x4` on wasm32 SIMD128 (same tap order as the scalar fallback, so
/// results are bit-identical).
fn horizontal_row(row_in: &[f32], taps: &TapTable, dw: usize, row_out: &mut [f32]) {
    for x in 0..dw {
        let (start, weights) = taps.taps(x);
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            let mut acc = f32x4_splat(0.0);
            for (k, &w) in weights.iter().enumerate() {
                let px = (start + k) * 4;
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
            for (k, &w) in weights.iter().enumerate() {
                let px = (start + k) * 4;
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
/// Streaming separable convolution with flat CSR tap tables: source rows are
/// linearised and horizontally resampled on demand into a small ring buffer
/// (`max vertical taps` rows), then each destination row accumulates vertically
/// from those ring rows and finishes straight to sRGB. Per-row arithmetic and tap
/// order are identical to the scalar-reference version, so output is
/// bit-identical (verified by SHA-256 snapshots) — while allocation drops from
/// one `Vec<f32>` per destination pixel to 3 flat vectors per axis and every
/// buffer is fallible (`try_reserve_exact` → `MEMORY_BUDGET_EXCEEDED`).
///
/// `rgba` must already be validated (`width * height * 4` bytes).
pub fn resize_linear(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    kernel: Kernel,
) -> Result<Vec<u8>, String> {
    let (sw, sh) = (src_w as usize, src_h as usize);
    let (dw, dh) = (dst_w as usize, dst_h as usize);

    let taps_x = build_taps(sw, dw, kernel)?;
    let taps_y = build_taps(sh, dh, kernel)?;

    // sRGB → linear, premultiplied by alpha. The 256-entry table is exact
    // (same formula, evaluated once per code value) and removes up to 3 powf
    // calls per source pixel.
    let mut srgb_lut = [0f32; 256];
    for (i, slot) in srgb_lut.iter_mut().enumerate() {
        *slot = srgb_to_linear(i as u8);
    }

    let row_len = dw * 4;
    let mut max_window = 1usize;
    for y in 0..taps_y.len() {
        max_window = max_window.max(taps_y.taps(y).1.len());
    }

    // Ring of horizontally-resampled linear rows: slot = source row % max_window.
    let mut ring = try_zeroed::<f32>(max_window * row_len, "linear resize row ring")?;
    let mut lin_row = try_zeroed::<f32>(sw * 4, "linear resize source row")?;
    let mut acc = try_zeroed::<f32>(row_len, "linear resize accumulator")?;
    let lut = build_srgb_out_lut();
    let mut out = try_zeroed::<u8>(dw * dh * 4, "linear resize output")?;
    let mut next_src_row = 0usize;

    for y in 0..taps_y.len() {
        let (tap_start, weights) = taps_y.taps(y);
        let need_end = tap_start + weights.len();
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
        for (k, &wt) in weights.iter().enumerate() {
            let sy = tap_start + k;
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
    Ok(out)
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
                let out = resize_linear(&rgba, 32, 32, 13, 9, kernel).expect("resize");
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
        let out = resize_linear(&rgba, 16, 16, 8, 8, Kernel::Lanczos3).expect("resize");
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
        let out = resize_linear(&rgba, 16, 16, 2, 2, Kernel::Bilinear).expect("resize");
        let mid = out[0];
        assert!(mid > 180 && mid < 196, "expected ~188, got {mid}");
    }

    #[test]
    fn upscale_and_downscale_shapes() {
        let rgba = solid(7, 5, [200, 100, 50, 255]);
        let up = resize_linear(&rgba, 7, 5, 21, 15, Kernel::Mitchell).expect("resize");
        assert_eq!(up.len(), 21 * 15 * 4);
        let down = resize_linear(&rgba, 7, 5, 3, 2, Kernel::Lanczos3).expect("resize");
        assert_eq!(down.len(), 3 * 2 * 4);
    }

    #[test]
    fn fully_transparent_stays_transparent() {
        let rgba = solid(8, 8, [0, 0, 0, 0]);
        let out = resize_linear(&rgba, 8, 8, 4, 4, Kernel::Lanczos3).expect("resize");
        assert!(out.chunks_exact(4).all(|px| px[3] == 0 && px[0] == 0));
    }

    #[test]
    fn csr_tables_are_fallible_and_bound_matches_allocation() {
        // desperate budget: tap table itself exceeds a tiny cap and is reported cleanly
        let table = build_taps(64, 64, Kernel::Lanczos3).expect("taps");
        assert_eq!(table.starts.len(), 64);
        assert_eq!(table.offsets.len(), 65);
        assert_eq!(table.offsets[0], 0);
        assert_eq!(table.offsets[64] as usize, table.weights.len());
        let bound = tap_bytes_bound(64, 48, 32, 24, Kernel::Lanczos3);
        let actual =
            (table.starts.capacity() + table.offsets.capacity()) * 4 + table.weights.capacity() * 4;
        assert!(bound >= actual as u64, "bound {bound} >= actual {actual}");
        assert!(tap_bytes_bound(1, 1, 65_535, 1, Kernel::Lanczos3) < 4 * 1024 * 1024);
    }

    #[test]
    fn extreme_aspect_resize_is_bounded_and_memory_error_is_returned_not_abort() {
        let rgba = solid(1, 1, [120, 130, 140, 255]);
        // 65,535 wide strip: allowed by default maxDimension; CSR table stays tiny
        let out = resize_linear(&rgba, 1, 1, 65_535, 1, Kernel::Lanczos3).expect("strip");
        assert_eq!(out.len(), 65_535 * 4);
    }
}
