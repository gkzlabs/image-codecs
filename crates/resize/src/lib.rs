#![allow(clippy::chunks_exact_to_as_chunks)] // fixed-size pixel loops in SIMD128 kernels
//! High-quality RGBA resize.
//!
//! Two pipelines:
//! * sRGB space (default): `fast_image_resize` with `PixelType::U8x4` (SIMD128
//!   on wasm32), alpha premultiplied by the crate (`mul_div_alpha = true`) so
//!   transparent edges don't pick up dark fringes.
//! * Linear light (`linear_light = true`): our own separable f32 convolution in
//!   `linear.rs` (sRGB → linear → resample premultiplied → sRGB).
//!
//! `fast_image_resize` is compiled with `only_u8x4`: every other pixel type is
//! dead monomorphised code that triples the WASM size (25 kB → 266 kB brotli).

mod linear;

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image_codecs_common::{
    estimate_resize, guard_dimensions, guard_memory_budget, validate_dimensions, validate_rgba,
    CodecError,
};
use wasm_bindgen::prelude::*;

/// Guard called from JS *before* the pixel buffer crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

/// 0 = Lanczos3, 1 = Mitchell, 2 = Bilinear
fn filter_from_u8(filter: u8) -> Result<FilterType, String> {
    match filter {
        0 => Ok(FilterType::Lanczos3),
        1 => Ok(FilterType::Mitchell),
        2 => Ok(FilterType::Bilinear),
        _ => Err(format!(
            "{}: unknown filter {filter} (expected 0=Lanczos3, 1=Mitchell, 2=Bilinear)",
            CodecError::UnsupportedOption.code()
        )),
    }
}

/// Pre-flight limits: source and destination per-side caps + peak-memory
/// estimate (sRGB: `(src+dst)*8 + 4 MiB`; linear light adds the CSR tap-table
/// bound and uses `*16`).
#[allow(clippy::too_many_arguments)]
fn guard_resize_limits(
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    filter: u8,
    linear_light: bool,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<(), String> {
    guard_dimensions(src_w, src_h, max_pixels, max_dimension)?;
    guard_dimensions(dst_w, dst_h, max_pixels, max_dimension)?;
    let src_px = (src_w as u64) * (src_h as u64);
    let dst_px = (dst_w as u64) * (dst_h as u64);
    let tap_bytes = if linear_light {
        let kernel = linear::Kernel::from_u8(filter).ok_or_else(|| {
            format!(
                "{}: unknown filter {filter} (expected 0=Lanczos3, 1=Mitchell, 2=Bilinear)",
                CodecError::UnsupportedOption.code()
            )
        })?;
        linear::tap_bytes_bound(
            src_w as usize,
            src_h as usize,
            dst_w as usize,
            dst_h as usize,
            kernel,
        )
    } else {
        0
    };
    guard_memory_budget(
        estimate_resize(src_px, dst_px, linear_light, tap_bytes),
        max_memory_bytes,
    )
}

/// Resize RGBA8 pixels.
///
/// * `filter` — 0 = Lanczos3, 1 = Mitchell, 2 = Bilinear
/// * `linear_light` — resample in linear light (gamma-correct) instead of sRGB
/// * `max_pixels` — applies to BOTH source and destination; `0` = 50_000_000
#[allow(clippy::too_many_arguments)]
pub fn resize_rgba_native(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    filter: u8,
    linear_light: bool,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, src_w, src_h, max_pixels)
        .map_err(|e| e.to_wire(src_w, src_h, max_pixels))?;
    validate_dimensions(dst_w, dst_h, max_pixels)
        .map_err(|e| e.to_wire(dst_w, dst_h, max_pixels))?;

    let filter_type = filter_from_u8(filter)?;

    if linear_light {
        let kernel = linear::Kernel::from_u8(filter).ok_or_else(|| {
            format!(
                "{}: unknown filter {filter} (expected 0=Lanczos3, 1=Mitchell, 2=Bilinear)",
                CodecError::UnsupportedOption.code()
            )
        })?;
        return linear::resize_linear(rgba, src_w, src_h, dst_w, dst_h, kernel);
    }

    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(filter_type));
    let src = ImageRef::new(src_w, src_h, rgba, PixelType::U8x4)
        .map_err(|e| format!("{}: {e}", CodecError::EncodeFailed.code()))?;
    let mut dst = Image::new(dst_w, dst_h, PixelType::U8x4);
    Resizer::new()
        .resize(&src, &mut dst, &options)
        .map_err(|e| format!("{}: {e}", CodecError::EncodeFailed.code()))?;
    Ok(dst.into_vec())
}

/// WASM entry point. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn resize_rgba(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    filter: u8,
    linear_light: bool,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_resize_limits(
        src_w,
        src_h,
        dst_w,
        dst_h,
        filter,
        linear_light,
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;
    resize_rgba_native(
        rgba,
        src_w,
        src_h,
        dst_w,
        dst_h,
        filter,
        linear_light,
        max_pixels,
    )
    .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::DEFAULT_MAX_PIXELS;

    fn solid(width: u32, height: u32, px: [u8; 4]) -> Vec<u8> {
        px.iter()
            .copied()
            .cycle()
            .take((width * height * 4) as usize)
            .collect()
    }

    #[test]
    fn downscale_solid_color_keeps_color() {
        let rgba = solid(64, 64, [10, 120, 240, 255]);
        let out = resize_rgba_native(&rgba, 64, 64, 16, 16, 0, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out.len(), 16 * 16 * 4);
        for px in out.chunks_exact(4) {
            assert_eq!(px, [10, 120, 240, 255], "solid color drifted: {px:?}");
        }
    }

    #[test]
    fn upscale_returns_requested_size() {
        let rgba = solid(8, 8, [200, 30, 60, 255]);
        let out = resize_rgba_native(&rgba, 8, 8, 33, 17, 1, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out.len(), 33 * 17 * 4);
    }

    #[test]
    fn bilinear_and_linear_light_work() {
        // horizontal black → white ramp
        let w = 64u32;
        let mut rgba = Vec::new();
        for _y in 0..16u32 {
            for x in 0..w {
                let v = (x * 255 / (w - 1)) as u8;
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        for linear in [false, true] {
            let out =
                resize_rgba_native(&rgba, w, 16, 32, 8, 2, linear, DEFAULT_MAX_PIXELS).unwrap();
            assert_eq!(out.len(), 32 * 8 * 4);
            // endpoints stay black / white
            assert!(out[0] < 12, "left edge should stay dark, got {}", out[0]);
            let last = (31 * 4) as usize;
            assert!(
                out[last] > 244,
                "right edge should stay bright, got {}",
                out[last]
            );
            // monotonic across the row
            for x in 1..32usize {
                assert!(out[x * 4] >= out[(x - 1) * 4], "ramp not monotonic at {x}");
            }
        }
    }

    #[test]
    fn linear_light_midtone_differs_from_srgb() {
        // black/white checkerboard: sRGB averaging vs linear averaging differ
        let mut rgba = Vec::new();
        for y in 0..16u32 {
            for x in 0..16u32 {
                let v = if (x + y) % 2 == 0 { 0 } else { 255 };
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        let srgb = resize_rgba_native(&rgba, 16, 16, 4, 4, 2, false, DEFAULT_MAX_PIXELS).unwrap();
        let lin = resize_rgba_native(&rgba, 16, 16, 4, 4, 2, true, DEFAULT_MAX_PIXELS).unwrap();
        assert_ne!(srgb[0], lin[0], "linear light should brighten midtones");
        assert!(lin[0] > srgb[0], "srgb {} vs linear {}", srgb[0], lin[0]);
    }

    #[test]
    fn alpha_channel_is_handled() {
        // opaque red left half, transparent right half → resized output must not
        // contain dark red fringes in the opaque area
        let mut rgba = Vec::new();
        for _y in 0..16 {
            for x in 0..16 {
                if x < 8 {
                    rgba.extend_from_slice(&[255, 0, 0, 255]);
                } else {
                    rgba.extend_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
        for linear in [false, true] {
            let out =
                resize_rgba_native(&rgba, 16, 16, 8, 8, 0, linear, DEFAULT_MAX_PIXELS).unwrap();
            for px in out.chunks_exact(4) {
                if px[3] > 200 {
                    assert_eq!(px[1], 0, "opaque red should stay red (linear={linear})");
                    assert!(px[0] > 240, "opaque red should stay red, got {px:?}");
                }
            }
        }
    }

    #[test]
    fn validates_inputs() {
        let rgba = solid(8, 8, [1, 2, 3, 255]);
        let err =
            resize_rgba_native(&[0u8; 4], 8, 8, 4, 4, 0, false, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
        let err = resize_rgba_native(&rgba, 8, 8, 0, 4, 0, false, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
        let err = resize_rgba_native(&rgba, 8, 8, 4, 4, 9, false, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
        let err = resize_rgba_native(&rgba, 8, 8, 4, 4, 9, true, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
        let err = resize_rgba_native(&rgba, 8, 8, 10_000, 10_000, 0, false, DEFAULT_MAX_PIXELS)
            .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        // u32::MAX * u32::MAX must not wrap around to a small pixel count
        let err = resize_rgba_native(
            &rgba,
            u32::MAX,
            u32::MAX,
            4,
            4,
            0,
            false,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        let err = resize_rgba_native(
            &rgba,
            8,
            8,
            u32::MAX,
            u32::MAX,
            0,
            false,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    #[test]
    fn guard_rejects_dimension_cap_and_memory_budget() {
        let dim = guard_resize_limits(100_000, 1, 10, 10, 0, false, DEFAULT_MAX_PIXELS, 0, 0)
            .unwrap_err();
        assert!(dim.starts_with("INVALID_DIMENSIONS: "), "{dim}");
        let mem = guard_resize_limits(
            2000,
            2000,
            2000,
            2000,
            0,
            false,
            DEFAULT_MAX_PIXELS,
            0,
            8 * 1024 * 1024,
        )
        .unwrap_err();
        assert!(mem.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{mem}");
        assert!(
            guard_resize_limits(1920, 1080, 960, 540, 0, true, DEFAULT_MAX_PIXELS, 0, 0).is_ok()
        );
    }
}
