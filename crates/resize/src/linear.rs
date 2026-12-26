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

#[inline]
fn linear_to_srgb_u8(x: f32) -> u8 {
    let x = x.clamp(0.0, 1.0);
    let s = if x <= 0.0031308 {
        x * 12.92
    } else {
        1.055 * x.powf(1.0 / 2.4) - 0.055
    };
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

/// Horizontal pass: `src` (sw × sh × 4 f32, premultiplied) → `dst` (dw × sh × 4).
fn pass_horizontal(src: &[f32], sw: usize, sh: usize, dw: usize, kernel: Kernel, dst: &mut [f32]) {
    let taps = build_taps(sw, dw, kernel);
    for y in 0..sh {
        let row_in = &src[y * sw * 4..(y + 1) * sw * 4];
        let row_out = &mut dst[y * dw * 4..(y + 1) * dw * 4];
        for (x, tap) in taps.iter().enumerate() {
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

/// Vertical pass: `src` (w × sh × 4 f32) → `out` RGBA8 sRGB (w × dh × 4).
fn pass_vertical_to_srgb(
    src: &[f32],
    w: usize,
    sh: usize,
    dh: usize,
    kernel: Kernel,
    out: &mut [u8],
) {
    let taps = build_taps(sh, dh, kernel);
    for (y, tap) in taps.iter().enumerate() {
        let row_out = &mut out[y * w * 4..(y + 1) * w * 4];
        for x in 0..w {
            let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for (k, &wt) in tap.weights.iter().enumerate() {
                let px = ((tap.start + k) * w + x) * 4;
                r += src[px] * wt;
                g += src[px + 1] * wt;
                b += src[px + 2] * wt;
                a += src[px + 3] * wt;
            }
            let o = x * 4;
            if a > 1e-6 {
                let inv = 1.0 / a;
                row_out[o] = linear_to_srgb_u8(r * inv);
                row_out[o + 1] = linear_to_srgb_u8(g * inv);
                row_out[o + 2] = linear_to_srgb_u8(b * inv);
            } else {
                row_out[o] = 0;
                row_out[o + 1] = 0;
                row_out[o + 2] = 0;
            }
            row_out[o + 3] = (a.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }
}

/// Resize RGBA8 pixels in linear light.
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

    // sRGB → linear, premultiplied by alpha.
    let mut linear = vec![0f32; sw * sh * 4];
    for (i, px) in rgba.chunks_exact(4).enumerate() {
        let a = px[3] as f32 / 255.0;
        let o = i * 4;
        linear[o] = srgb_to_linear(px[0]) * a;
        linear[o + 1] = srgb_to_linear(px[1]) * a;
        linear[o + 2] = srgb_to_linear(px[2]) * a;
        linear[o + 3] = a;
    }

    let mut tmp = vec![0f32; dw * sh * 4];
    pass_horizontal(&linear, sw, sh, dw, kernel, &mut tmp);
    drop(linear);

    let mut out = vec![0u8; dw * dh * 4];
    pass_vertical_to_srgb(&tmp, dw, sh, dh, kernel, &mut out);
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
