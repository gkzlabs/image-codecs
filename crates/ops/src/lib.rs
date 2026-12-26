#![allow(clippy::chunks_exact_to_as_chunks, clippy::too_many_arguments)] // fixed-size pixel loops; wasm boundary carries guard args
//! Pixel operations for `@gkzlabs/image-codecs/ops` — all Pure Rust, no C.
//!
//! Geometry: `crop_rgba`, `trim_rgba` (auto-trim a uniform / transparent
//! border), `rotate_rgba` (90/180/270), `flip_rgba`.
//! Compositing: `composite_rgba` (source-over, straight RGBA, opacity, offsets;
//! gravity is resolved in JS).
//! Filters: `blur_rgba` (separable Gaussian on premultiplied alpha),
//! `sharpen_rgba` (unsharp mask), `grayscale_rgba` (Rec. 709 luma).
//! Colour management: `convert_icc_to_srgb` (moxcms, 8-bit RGBA profile → sRGB).
//!
//! Every function validates its inputs with `validate_rgba` /
//! `validate_dimensions` (`max_pixels` guard) before allocating, is
//! deterministic (no floats with fast-math, no hash iteration order), and
//! returns a `"CODE: message"` error string on failure.

use image_codecs_common::{
    estimate_ops_blur, estimate_ops_composite, estimate_ops_icc, estimate_ops_simple,
    guard_dimensions, guard_memory_budget, validate_dimensions, validate_rgba, CodecError,
};
use moxcms::{ColorProfile, Layout, TransformOptions};
use wasm_bindgen::prelude::*;

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;

/// Guard called from JS *before* pixel data crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

/// Largest ICC profile accepted (bytes) — keeps LUT allocation bounded.
pub const MAX_ICC_BYTES: usize = 4 * 1024 * 1024;

/// Largest Gaussian sigma accepted (radius ≤ 3σ = 192 px).
pub const MAX_SIGMA: f32 = 64.0;

fn wire(code: CodecError, msg: impl AsRef<str>) -> String {
    format!("{}: {}", code.code(), msg.as_ref())
}

#[inline]
fn px_count(width: u32, height: u32) -> u64 {
    (width as u64) * (height as u64)
}

/// Pre-flight guard shared by every ops entry point: per-side caps on the
/// given image dimensions + estimated peak WASM memory vs `maxMemoryBytes`.
#[allow(clippy::too_many_arguments)]
fn guard_ops_limits(
    width: u32,
    height: u32,
    estimate: u64,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<(), String> {
    guard_dimensions(width, height, max_pixels, max_dimension)?;
    guard_memory_budget(estimate, max_memory_bytes)
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/// Copy the `out_w × out_h` rectangle at (`x`, `y`) out of an RGBA image.
pub fn crop_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    x: u32,
    y: u32,
    out_w: u32,
    out_h: u32,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    validate_dimensions(out_w, out_h, max_pixels)
        .map_err(|e| e.to_wire(out_w, out_h, max_pixels))?;
    if (x as u64) + (out_w as u64) > width as u64 || (y as u64) + (out_h as u64) > height as u64 {
        return Err(wire(
            CodecError::UnsupportedOption,
            format!(
                "crop rectangle {out_w}x{out_h} at ({x}, {y}) exceeds the {width}x{height} image"
            ),
        ));
    }
    let src_stride = width as usize * 4;
    let row = out_w as usize * 4;
    let mut out = Vec::with_capacity(row * out_h as usize);
    for yy in 0..out_h as usize {
        let start = (y as usize + yy) * src_stride + x as usize * 4;
        out.extend_from_slice(&rgba[start..start + row]);
    }
    Ok(out)
}

/// Two pixels count as the same when every channel differs by at most
/// `tolerance`; two fully transparent pixels always match (their RGB is
/// invisible), which is what a transparent border needs.
fn pixels_match(a: &[u8], b: &[u8], tolerance: u8) -> bool {
    if a[3] == 0 && b[3] == 0 {
        return true;
    }
    let mut i = 0;
    while i < 4 {
        if a[i].abs_diff(b[i]) > tolerance {
            return false;
        }
        i += 1;
    }
    true
}

fn pixel(rgba: &[u8], width: usize, x: usize, y: usize) -> &[u8] {
    let o = (y * width + x) * 4;
    &rgba[o..o + 4]
}

/// Auto-trim the border that matches the top-left pixel (`tolerance` = max
/// per-channel difference, 0 = exact; fully transparent pixels always match).
///
/// Returns the packed result `u32 LE x, y, width, height` (16 bytes) followed
/// by the trimmed RGBA pixels. A uniform image trims to `1 × 1` at (0, 0).
pub fn trim_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    tolerance: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let (w, h) = (width as usize, height as usize);
    let reference = &rgba[0..4];

    let row_differs = |y: usize| -> bool {
        (0..w).any(|x| !pixels_match(pixel(rgba, w, x, y), reference, tolerance))
    };
    let col_differs = |x: usize, top: usize, bottom: usize| -> bool {
        (top..=bottom).any(|y| !pixels_match(pixel(rgba, w, x, y), reference, tolerance))
    };

    let (mut top, mut bottom, mut left, mut right) = (0usize, h - 1, 0usize, w - 1);
    while top < h && !row_differs(top) {
        top += 1;
    }
    if top == h {
        // uniform image → 1×1 at (0, 0)
        let mut out = Vec::with_capacity(16 + 4);
        for v in [0u32, 0, 1, 1] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(reference);
        return Ok(out);
    }
    while bottom > top && !row_differs(bottom) {
        bottom -= 1;
    }
    while !col_differs(left, top, bottom) {
        left += 1;
    }
    while right > left && !col_differs(right, top, bottom) {
        right -= 1;
    }

    let out_w = right - left + 1;
    let out_h = bottom - top + 1;
    let mut out = Vec::with_capacity(16 + out_w * out_h * 4);
    for v in [left as u32, top as u32, out_w as u32, out_h as u32] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for y in top..=bottom {
        let start = (y * w + left) * 4;
        out.extend_from_slice(&rgba[start..start + out_w * 4]);
    }
    Ok(out)
}

/// Rotate 90 / 180 / 270 degrees clockwise. Output dimensions: 90/270 swap
/// width and height.
pub fn rotate_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    degrees: u16,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let (w, h) = (width as usize, height as usize);
    if !matches!(degrees, 90 | 180 | 270) {
        return Err(wire(
            CodecError::UnsupportedOption,
            format!("rotate degrees must be 90, 180 or 270, got {degrees}"),
        ));
    }
    let (out_w, out_h) = if degrees == 180 { (w, h) } else { (h, w) };
    let mut out = vec![0u8; out_w * out_h * 4];
    for y in 0..h {
        for x in 0..w {
            let (nx, ny) = match degrees {
                90 => (h - 1 - y, x),
                180 => (w - 1 - x, h - 1 - y),
                _ => (y, w - 1 - x),
            };
            let src = (y * w + x) * 4;
            let dst = (ny * out_w + nx) * 4;
            out[dst..dst + 4].copy_from_slice(&rgba[src..src + 4]);
        }
    }
    Ok(out)
}

/// Mirror horizontally (`vertical == false`) or vertically (`true`).
pub fn flip_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    vertical: bool,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let (w, h) = (width as usize, height as usize);
    let mut out = vec![0u8; rgba.len()];
    for y in 0..h {
        for x in 0..w {
            let (nx, ny) = if vertical {
                (x, h - 1 - y)
            } else {
                (w - 1 - x, y)
            };
            let src = (y * w + x) * 4;
            let dst = (ny * w + nx) * 4;
            out[dst..dst + 4].copy_from_slice(&rgba[src..src + 4]);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Compositing
// ---------------------------------------------------------------------------

fn to_u8(v: f32) -> u8 {
    // `floor(v + 0.5)` = round-half-away-from-zero for v >= 0; the cast
    // saturates, so this is `round().clamp(0, 255)` without the round call.
    (v.clamp(0.0, 255.0) + 0.5) as u8
}

/// Source-over composite of `overlay` onto `base` at integer offset (`x`, `y`)
/// with `opacity` (0..=1) multiplying the overlay alpha. Straight RGBA in and
/// out; blending is done per pixel and rounded to nearest.
pub fn composite_rgba_native(
    base: &[u8],
    base_w: u32,
    base_h: u32,
    overlay: &[u8],
    overlay_w: u32,
    overlay_h: u32,
    x: i32,
    y: i32,
    opacity: f32,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(base, base_w, base_h, max_pixels)
        .map_err(|e| e.to_wire(base_w, base_h, max_pixels))?;
    validate_rgba(overlay, overlay_w, overlay_h, max_pixels)
        .map_err(|e| e.to_wire(overlay_w, overlay_h, max_pixels))?;
    let opacity = if opacity.is_finite() {
        opacity.clamp(0.0, 1.0)
    } else {
        1.0
    };
    let mut out = base.to_vec();
    if opacity == 0.0 {
        return Ok(out);
    }
    let (bw, bh) = (base_w as usize, base_h as usize);
    let (ow, oh) = (overlay_w as usize, overlay_h as usize);
    for oy in 0..oh {
        let dy = y as i64 + oy as i64;
        if dy < 0 || dy >= bh as i64 {
            continue;
        }
        for ox in 0..ow {
            let dx = x as i64 + ox as i64;
            if dx < 0 || dx >= bw as i64 {
                continue;
            }
            let s = (oy * ow + ox) * 4;
            let d = (dy as usize * bw + dx as usize) * 4;
            blend_pixel(base, overlay, s, d, &mut out, opacity);
        }
    }
    Ok(out)
}

/// Blend one straight-RGBA overlay pixel onto `out` (source-over, rounded).
#[inline]
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn blend_pixel(base: &[u8], overlay: &[u8], s: usize, d: usize, out: &mut [u8], opacity: f32) {
    let sa = overlay[s + 3] as f32 / 255.0 * opacity;
    if sa <= 0.0 {
        return;
    }
    let da = base[d + 3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        out[d..d + 4].copy_from_slice(&[0, 0, 0, 0]);
        return;
    }
    for c in 0..3 {
        let src = overlay[s + c] as f32;
        let dst = base[d + c] as f32;
        let v = (src * sa + dst * da * (1.0 - sa)) / out_a;
        out[d + c] = to_u8(v);
    }
    out[d + 3] = to_u8(out_a * 255.0);
}

/// Round + clamp four f32 lanes to four bytes (`to_u8` per lane, vectorised).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn pack_u8x4(v: v128) -> [u8; 4] {
    let c = f32x4_min(f32x4_max(v, f32x4_splat(0.0)), f32x4_splat(255.0));
    let r = i32x4_trunc_sat_f32x4(f32x4_add(c, f32x4_splat(0.5)));
    [
        i32x4_extract_lane::<0>(r) as u8,
        i32x4_extract_lane::<1>(r) as u8,
        i32x4_extract_lane::<2>(r) as u8,
        i32x4_extract_lane::<3>(r) as u8,
    ]
}

/// SIMD source-over: the three colour channels run as one `f32x4` divide with
/// the exact scalar operation order (`(src·sa + (dst·da)·(1−sa)) / out_a`).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn blend_pixel(base: &[u8], overlay: &[u8], s: usize, d: usize, out: &mut [u8], opacity: f32) {
    let sa = overlay[s + 3] as f32 / 255.0 * opacity;
    if sa <= 0.0 {
        return;
    }
    let da = base[d + 3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        out[d..d + 4].copy_from_slice(&[0, 0, 0, 0]);
        return;
    }
    let src = [
        overlay[s] as f32,
        overlay[s + 1] as f32,
        overlay[s + 2] as f32,
        0.0,
    ];
    let dst = [base[d] as f32, base[d + 1] as f32, base[d + 2] as f32, 0.0];
    // SAFETY: both arrays are 16-byte f32x4 values on the stack.
    let (sv, dv) = unsafe {
        (
            v128_load(src.as_ptr() as *const v128),
            v128_load(dst.as_ptr() as *const v128),
        )
    };
    let t1 = f32x4_mul(sv, f32x4_splat(sa));
    let t2 = f32x4_mul(dv, f32x4_splat(da));
    let t3 = f32x4_mul(t2, f32x4_splat(1.0 - sa));
    let v = f32x4_div(f32x4_add(t1, t3), f32x4_splat(out_a));
    let bytes = pack_u8x4(v);
    out[d] = bytes[0];
    out[d + 1] = bytes[1];
    out[d + 2] = bytes[2];
    out[d + 3] = to_u8(out_a * 255.0);
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/// One straight RGBA8 pixel → premultiplied f32 `[r·a, g·a, b·a, a·255]`.
/// Opaque pixels (the common case) skip the division.
#[inline]
fn premul_px(px: &[u8]) -> [f32; 4] {
    if px[3] == 255 {
        return [px[0] as f32, px[1] as f32, px[2] as f32, 255.0];
    }
    let a = px[3] as f32 / 255.0;
    [
        px[0] as f32 * a,
        px[1] as f32 * a,
        px[2] as f32 * a,
        px[3] as f32,
    ]
}

/// Premultiplied f32 `[r, g, b, a]` → straight RGBA8 (un-premultiply, round).
/// Opaque pixels skip the multiply by `255 / a`.
#[inline]
#[cfg_attr(
    all(target_arch = "wasm32", target_feature = "simd128"),
    allow(dead_code)
)]
fn unpremul_px(p: &[f32]) -> [u8; 4] {
    let a = p[3].clamp(0.0, 255.0);
    if a <= 0.0 {
        return [0, 0, 0, 0];
    }
    if a >= 255.0 {
        return [
            to_u8(p[0].clamp(0.0, 255.0)),
            to_u8(p[1].clamp(0.0, 255.0)),
            to_u8(p[2].clamp(0.0, 255.0)),
            255,
        ];
    }
    let scale = 255.0 / a;
    [
        to_u8(p[0].clamp(0.0, a) * scale),
        to_u8(p[1].clamp(0.0, a) * scale),
        to_u8(p[2].clamp(0.0, a) * scale),
        to_u8(a),
    ]
}

fn gaussian_kernel(sigma: f32) -> Vec<f32> {
    let radius = ((3.0 * sigma).ceil() as usize).max(1);
    let mut kernel = Vec::with_capacity(radius * 2 + 1);
    let denom = 2.0 * sigma * sigma;
    let mut sum = 0.0f32;
    for k in -(radius as i32)..=(radius as i32) {
        let v = (-((k * k) as f32) / denom).exp();
        kernel.push(v);
        sum += v;
    }
    for v in &mut kernel {
        *v /= sum;
    }
    kernel
}

/// `acc[i..i+4] += row[i..i+4] * w` for every lane — one f32x4 (RGBA pixel) per
/// step on wasm32 SIMD128, scalar fallback elsewhere. The per-lane operation
/// order is the same in both paths (multiply, then add, tap by tap), so the
/// results are bit-identical across builds.
#[inline]
fn add_scaled(acc: &mut [f32], row: &[f32], w: f32) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let n = acc.len();
        let wv = f32x4_splat(w);
        let mut i = 0;
        while i + 4 <= n {
            // SAFETY: i + 4 <= n == row.len(); v128_load/store on f32 pointers
            // are unaligned 16-byte accesses (4 f32 = one RGBA pixel).
            unsafe {
                let r = v128_load(row.as_ptr().add(i) as *const v128);
                let a = v128_load(acc.as_ptr().add(i) as *const v128);
                v128_store(
                    acc.as_mut_ptr().add(i) as *mut v128,
                    f32x4_add(a, f32x4_mul(r, wv)),
                );
            }
            i += 4;
        }
        for j in i..n {
            acc[j] += row[j] * w;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    for (a, r) in acc.iter_mut().zip(row.iter()) {
        *a += *r * w;
    }
}

/// Horizontal separable pass for one row: `premul` (premultiplied f32 row) →
/// `out` blurred row, edges clamped. Interior pixels run as f32x4 tap loops
/// on wasm32 SIMD128.
fn blur_row_h(premul: &[f32], out: &mut [f32], width: usize, kernel: &[f32], radius: usize) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        for x in radius..width.saturating_sub(radius) {
            let mut acc = f32x4_splat(0.0);
            for (k, &w) in kernel.iter().enumerate() {
                let s = (x + k - radius) * 4;
                // SAFETY: s + 4 <= premul.len() (x + radius < width), unaligned 16-byte load.
                unsafe {
                    let p = v128_load(premul.as_ptr().add(s) as *const v128);
                    acc = f32x4_add(acc, f32x4_mul(p, f32x4_splat(w)));
                }
            }
            // SAFETY: x < width → x*4 + 4 <= out.len(), unaligned 16-byte store.
            unsafe { v128_store(out.as_mut_ptr().add(x * 4) as *mut v128, acc) };
        }
        let head = radius.min(width);
        let tail_start = width.saturating_sub(radius).max(head);
        for x in (0..head).chain(tail_start..width) {
            edge_taps(premul, out, width, x, kernel, radius);
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    for x in 0..width {
        edge_taps(premul, out, width, x, kernel, radius);
    }
}

#[inline]
fn edge_taps(
    premul: &[f32],
    out: &mut [f32],
    width: usize,
    x: usize,
    kernel: &[f32],
    radius: usize,
) {
    let mut acc = [0.0f32; 4];
    let last = width as i32 - 1;
    for (k, &w) in kernel.iter().enumerate() {
        let sx = (x as i32 + k as i32 - radius as i32).clamp(0, last) as usize;
        let s = sx * 4;
        acc[0] += premul[s] * w;
        acc[1] += premul[s + 1] * w;
        acc[2] += premul[s + 2] * w;
        acc[3] += premul[s + 3] * w;
    }
    out[x * 4..x * 4 + 4].copy_from_slice(&acc);
}

/// Sigma at and above which `blur` uses three sliding-window box passes
/// instead of the exact Gaussian: the 3×3-box variance matches σ², so the
/// result is O(1) per pixel regardless of radius (σ 64 used to cost 385
/// Gaussian taps per pixel).
pub const BOX_SIGMA_MIN: f32 = 8.0;

/// Finish premultiplied f32 rows → straight RGBA8 (`sharpen` folds the unsharp
/// mask of the original in). Shared by the Gaussian and box paths.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn finish_row(acc: &[f32], orig: &[u8], dst: &mut [u8], sharpen: Option<f32>) {
    #[inline]
    fn unpremul_store(p: v128, d: &mut [u8]) {
        let a = f32x4_extract_lane::<3>(p).clamp(0.0, 255.0);
        if a <= 0.0 {
            d.copy_from_slice(&[0, 0, 0, 0]);
            return;
        }
        if a >= 255.0 {
            d.copy_from_slice(&pack_u8x4(p));
            return;
        }
        let av = f32x4_splat(a);
        let c = f32x4_min(f32x4_max(p, f32x4_splat(0.0)), av);
        let mut bytes = pack_u8x4(f32x4_mul(c, f32x4_splat(255.0 / a)));
        bytes[3] = (a + 0.5) as u8; // to_u8(a), a in (0, 255)
        d.copy_from_slice(&bytes);
    }
    match sharpen {
        None => {
            for (p, d) in acc.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                // SAFETY: p is a 4-float chunk (16 bytes), unaligned load is allowed.
                let pv = unsafe { v128_load(p.as_ptr() as *const v128) };
                unpremul_store(pv, d);
            }
        }
        Some(amount) => {
            for ((p, o), d) in acc
                .chunks_exact(4)
                .zip(orig.chunks_exact(4))
                .zip(dst.chunks_exact_mut(4))
            {
                let base = premul_px(o);
                let a = base[3].clamp(0.0, 255.0);
                // SAFETY: p and base are 4-float values (16 bytes), unaligned loads allowed.
                let pv = unsafe { v128_load(p.as_ptr() as *const v128) };
                let bv = unsafe { v128_load(base.as_ptr() as *const v128) };
                let m = f32x4_add(bv, f32x4_mul(f32x4_splat(amount), f32x4_sub(bv, pv)));
                let clamped = f32x4_min(f32x4_max(m, f32x4_splat(0.0)), f32x4_splat(a));
                if a <= 0.0 {
                    d.copy_from_slice(&[0, 0, 0, 0]);
                } else if a >= 255.0 {
                    d.copy_from_slice(&pack_u8x4(clamped));
                } else {
                    let mut bytes = pack_u8x4(f32x4_mul(clamped, f32x4_splat(255.0 / a)));
                    bytes[3] = (a + 0.5) as u8;
                    d.copy_from_slice(&bytes);
                }
            }
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn finish_row(acc: &[f32], orig: &[u8], dst: &mut [u8], sharpen: Option<f32>) {
    match sharpen {
        None => {
            for (p, d) in acc.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                d.copy_from_slice(&unpremul_px(p));
            }
        }
        Some(amount) => {
            for ((p, o), d) in acc
                .chunks_exact(4)
                .zip(orig.chunks_exact(4))
                .zip(dst.chunks_exact_mut(4))
            {
                let base = premul_px(o);
                let a = base[3].clamp(0.0, 255.0);
                let mut m = [0.0f32; 4];
                for c in 0..3 {
                    m[c] = (base[c] + amount * (base[c] - p[c])).clamp(0.0, a);
                }
                m[3] = a;
                d.copy_from_slice(&unpremul_px(&m));
            }
        }
    }
}

fn finish_plane(
    plane: &[f32],
    rgba: &[u8],
    out: &mut [u8],
    row_len: usize,
    height: usize,
    sharpen: Option<f32>,
) {
    for y in 0..height {
        finish_row(
            &plane[y * row_len..(y + 1) * row_len],
            &rgba[y * row_len..(y + 1) * row_len],
            &mut out[y * row_len..(y + 1) * row_len],
            sharpen,
        );
    }
}

/// Three separable box passes with sliding windows (O(1) per pixel, radius
/// independent): horizontal pass in place per row, vertical pass streamed with
/// one running row of column sums into a second plane (ping-pong), f64
/// accumulators for exact flat regions. Deterministic.
fn box_into(
    rgba: &[u8],
    out: &mut [u8],
    width: usize,
    height: usize,
    sigma: f32,
    sharpen: Option<f32>,
) {
    let row_len = width * 4;
    let mut a = vec![0.0f32; row_len * height];
    let mut b = vec![0.0f32; row_len * height];
    for (p, o) in rgba.chunks_exact(4).zip(a.chunks_exact_mut(4)) {
        let v = premul_px(p);
        o.copy_from_slice(&v);
    }
    // Three boxes of odd width w have variance (w² − 1)/4; match σ².
    let w_box = (((4.0f64 * sigma as f64 * sigma as f64 + 1.0).sqrt()).round() as usize).max(1) | 1;
    let r = (w_box / 2) as i32;
    let inv = 1.0f64 / w_box as f64;
    let mut row = vec![0.0f32; row_len];
    let mut sums = vec![[0.0f64; 4]; width];

    for _pass in 0..3 {
        // Horizontal: row → sliding window over a row copy → back into `a`.
        for y in 0..height {
            let band = &mut a[y * row_len..(y + 1) * row_len];
            row.copy_from_slice(band);
            let mut sum = [0.0f64; 4];
            for k in 0..w_box {
                let sx = (k as i32 - r).clamp(0, width as i32 - 1) as usize;
                for c in 0..4 {
                    sum[c] += row[sx * 4 + c] as f64;
                }
            }
            for x in 0..width {
                let d = &mut band[x * 4..x * 4 + 4];
                for c in 0..4 {
                    d[c] = (sum[c] * inv) as f32;
                }
                let add = (x as i32 + r + 1).clamp(0, width as i32 - 1) as usize;
                let sub = (x as i32 - r).clamp(0, width as i32 - 1) as usize;
                for c in 0..4 {
                    sum[c] += row[add * 4 + c] as f64 - row[sub * 4 + c] as f64;
                }
            }
        }
        // Vertical: a → b via running column sums, then ping-pong.
        for x in 0..width {
            let mut s = [0.0f64; 4];
            for k in 0..w_box {
                let sy = (k as i32 - r).clamp(0, height as i32 - 1) as usize;
                let px = &a[sy * row_len + x * 4..];
                for c in 0..4 {
                    s[c] += px[c] as f64;
                }
            }
            sums[x] = s;
        }
        for y in 0..height {
            let (da, db) = (&a, &mut b);
            let dst = &mut db[y * row_len..(y + 1) * row_len];
            for x in 0..width {
                for c in 0..4 {
                    dst[x * 4 + c] = (sums[x][c] * inv) as f32;
                }
            }
            let add_row = (y as i32 + r + 1).clamp(0, height as i32 - 1) as usize;
            let sub_row = (y as i32 - r).clamp(0, height as i32 - 1) as usize;
            let add = &da[add_row * row_len..(add_row + 1) * row_len];
            let sub = &da[sub_row * row_len..(sub_row + 1) * row_len];
            for x in 0..width {
                for c in 0..4 {
                    sums[x][c] += add[x * 4 + c] as f64 - sub[x * 4 + c] as f64;
                }
            }
        }
        core::mem::swap(&mut a, &mut b);
    }
    finish_plane(&a, rgba, out, row_len, height, sharpen);
}

/// Separable Gaussian blur engine, also used by `sharpen` (`Some(amount)`).
///
/// Memory: one full-size f32 plane (horizontal pass result) plus two row
/// buffers; the vertical pass accumulates into a row buffer (L1-resident) and
/// writes straight RGBA8 into `out`. `sharpen` combines `orig + amount *
/// (orig - blur)` per pixel while finishing each row, so the unsharp mask
/// needs no extra plane either.
fn blur_into(
    rgba: &[u8],
    out: &mut [u8],
    width: usize,
    height: usize,
    sigma: f32,
    sharpen: Option<f32>,
) {
    if sigma >= BOX_SIGMA_MIN {
        box_into(rgba, out, width, height, sigma, sharpen);
    } else {
        gaussian_into(rgba, out, width, height, sigma, sharpen);
    }
}

#[allow(clippy::too_many_arguments)]
fn gaussian_into(
    rgba: &[u8],
    out: &mut [u8],
    width: usize,
    height: usize,
    sigma: f32,
    sharpen: Option<f32>,
) {
    let kernel = gaussian_kernel(sigma);
    let radius = kernel.len() / 2;
    let row_len = width * 4;

    // Single full-size f32 plane: rows after the horizontal pass.
    let mut plane = vec![0.0f32; row_len * height];
    let mut row = vec![0.0f32; row_len];
    let mut acc = vec![0.0f32; row_len];

    for y in 0..height {
        let px = &rgba[y * row_len..(y + 1) * row_len];
        for (p, o) in px.chunks_exact(4).zip(row.chunks_exact_mut(4)) {
            let v = premul_px(p);
            o[0] = v[0];
            o[1] = v[1];
            o[2] = v[2];
            o[3] = v[3];
        }
        blur_row_h(
            &row,
            &mut plane[y * row_len..(y + 1) * row_len],
            width,
            &kernel,
            radius,
        );
    }

    let last = height as i32 - 1;
    for y in 0..height {
        // Vertical pass: acc_row = sum_k kernel[k] * plane[row_k].
        let mut first = true;
        for (k, &w) in kernel.iter().enumerate() {
            let sy = (y as i32 + k as i32 - radius as i32).clamp(0, last) as usize;
            let src = &plane[sy * row_len..(sy + 1) * row_len];
            if first {
                for (a, s) in acc.iter_mut().zip(src.iter()) {
                    *a = *s * w;
                }
                first = false;
            } else {
                add_scaled(&mut acc, src, w);
            }
        }
        finish_row(
            &acc,
            &rgba[y * row_len..(y + 1) * row_len],
            &mut out[y * row_len..(y + 1) * row_len],
            sharpen,
        );
    }
}

/// Separable Gaussian blur, `sigma` clamped to `0..=MAX_SIGMA` (0 = copy).
/// Runs on premultiplied alpha so transparent pixels never bleed colour, then
/// un-premultiplies back to straight RGBA.
pub fn blur_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    sigma: f32,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let sigma = if sigma.is_finite() {
        sigma.clamp(0.0, MAX_SIGMA)
    } else {
        0.0
    };
    if sigma <= 0.0 {
        return Ok(rgba.to_vec());
    }
    let mut out = vec![0u8; rgba.len()];
    blur_into(rgba, &mut out, width as usize, height as usize, sigma, None);
    Ok(out)
}

/// Unsharp mask: `orig + amount * (orig - gaussian(orig, sigma))` on
/// premultiplied channels, alpha unchanged. `sigma` 0.1..=10, `amount` 0..=10
/// (amount 0 = copy).
pub fn sharpen_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    sigma: f32,
    amount: f32,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let sigma = if sigma.is_finite() {
        sigma.clamp(0.1, 10.0)
    } else {
        1.0
    };
    let amount = if amount.is_finite() {
        amount.clamp(0.0, 10.0)
    } else {
        0.0
    };
    if amount <= 0.0 {
        return Ok(rgba.to_vec());
    }
    let mut out = vec![0u8; rgba.len()];
    blur_into(
        rgba,
        &mut out,
        width as usize,
        height as usize,
        sigma,
        Some(amount),
    );
    Ok(out)
}

/// Rec. 709 luma (`0.2126 R + 0.7152 G + 0.0722 B`), alpha preserved.
pub fn grayscale_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let mut out = rgba.to_vec();
    // SIMD128 was measured slower here (3.4 ms -> 14.3 ms @1080p): the scalar
    // loop is already vectorised well by LLVM and needs no byte gather.
    for px in out.chunks_exact_mut(4) {
        let y = to_u8(0.2126 * px[0] as f32 + 0.7152 * px[1] as f32 + 0.0722 * px[2] as f32);
        px[0] = y;
        px[1] = y;
        px[2] = y;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Colour management (moxcms)
// ---------------------------------------------------------------------------

/// Convert RGBA8 pixels carrying an ICC profile (bytes) to sRGB with moxcms.
///
/// The profile is parsed as an 8-bit RGBA → sRGB transform; alpha is copied
/// through untouched. Profile parse failures are `DECODE_FAILED`, profiles that
/// cannot be transformed to sRGB are `UNSUPPORTED_OPTION`.
pub fn convert_icc_to_srgb_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    icc: &[u8],
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    if icc.is_empty() || icc.len() > MAX_ICC_BYTES {
        return Err(wire(
            CodecError::UnsupportedOption,
            format!(
                "ICC profile must be 1..={MAX_ICC_BYTES} bytes, got {}",
                icc.len()
            ),
        ));
    }
    let src = ColorProfile::new_from_slice(icc).map_err(|e| {
        wire(
            CodecError::DecodeFailed,
            format!("invalid ICC profile: {e}"),
        )
    })?;
    let dst = ColorProfile::new_srgb();
    let transform = src
        .create_transform_8bit(
            Layout::Rgba,
            &dst,
            Layout::Rgba,
            TransformOptions::default(),
        )
        .map_err(|e| {
            wire(
                CodecError::UnsupportedOption,
                format!("ICC profile cannot be converted to sRGB: {e}"),
            )
        })?;

    let row = width as usize * 4;
    let mut out = vec![0u8; rgba.len()];
    for (src_row, dst_row) in rgba.chunks_exact(row).zip(out.chunks_exact_mut(row)) {
        transform.transform(src_row, dst_row).map_err(|e| {
            wire(
                CodecError::EncodeFailed,
                format!("ICC transform failed: {e}"),
            )
        })?;
        // Alpha is not a colour — keep the source alpha byte-for-byte.
        for i in 0..width as usize {
            dst_row[i * 4 + 3] = src_row[i * 4 + 3];
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// WASM entry points
// ---------------------------------------------------------------------------

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn crop_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    x: u32,
    y: u32,
    out_width: u32,
    out_height: u32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_simple(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;
    guard_dimensions(out_width, out_height, max_pixels, max_dimension)
        .map_err(|e| JsValue::from_str(&e))?;

    crop_rgba_native(rgba, width, height, x, y, out_width, out_height, max_pixels)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn trim_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    tolerance: u8,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_simple(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    trim_rgba_native(rgba, width, height, tolerance, max_pixels).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn rotate_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    degrees: u16,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_simple(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    rotate_rgba_native(rgba, width, height, degrees, max_pixels).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn flip_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    vertical: bool,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_simple(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    flip_rgba_native(rgba, width, height, vertical, max_pixels).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn composite_rgba(
    base: &[u8],
    base_width: u32,
    base_height: u32,
    overlay: &[u8],
    overlay_width: u32,
    overlay_height: u32,
    x: i32,
    y: i32,
    opacity: f32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        base_width,
        base_height,
        estimate_ops_composite(
            px_count(base_width, base_height),
            px_count(overlay_width, overlay_height),
        ),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;
    guard_dimensions(overlay_width, overlay_height, max_pixels, max_dimension)
        .map_err(|e| JsValue::from_str(&e))?;

    composite_rgba_native(
        base,
        base_width,
        base_height,
        overlay,
        overlay_width,
        overlay_height,
        x,
        y,
        opacity,
        max_pixels,
    )
    .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn blur_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    sigma: f32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_blur(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    blur_rgba_native(rgba, width, height, sigma, max_pixels).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn sharpen_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    sigma: f32,
    amount: f32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_blur(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    sharpen_rgba_native(rgba, width, height, sigma, amount, max_pixels)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn grayscale_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_simple(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    grayscale_rgba_native(rgba, width, height, max_pixels).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn convert_icc_to_srgb(
    rgba: &[u8],
    width: u32,
    height: u32,
    icc: &[u8],
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_ops_limits(
        width,
        height,
        estimate_ops_icc(px_count(width, height)),
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    convert_icc_to_srgb_native(rgba, width, height, icc, max_pixels)
        .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::DEFAULT_MAX_PIXELS;

    fn image(w: u32, h: u32, f: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
        let mut out = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                out.extend_from_slice(&f(x, y));
            }
        }
        out
    }

    fn px(buf: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        let o = (y * w + x) * 4;
        [buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]
    }

    #[test]
    fn crop_extracts_the_requested_rectangle() {
        // R = x, G = y, B = 7
        let rgba = image(8, 6, |x, y| [x as u8, y as u8, 7, 255]);
        let out = crop_rgba_native(&rgba, 8, 6, 2, 1, 3, 4, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out.len(), 3 * 4 * 4);
        for y in 0..4 {
            for x in 0..3 {
                assert_eq!(px(&out, 3, x, y), [(x + 2) as u8, (y + 1) as u8, 7, 255]);
            }
        }
        // out of bounds / zero size
        let err = crop_rgba_native(&rgba, 8, 6, 6, 0, 3, 1, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
        let err = crop_rgba_native(&rgba, 8, 6, 0, 0, 0, 1, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
    }

    #[test]
    fn trim_removes_a_transparent_and_a_solid_border() {
        // 10x8 with a transparent border of 2 px and a 6x4 content box
        let rgba = image(10, 8, |x, y| {
            if (2..8).contains(&x) && (2..6).contains(&y) {
                [200, 100, 50, 255]
            } else {
                // noisy RGB under alpha 0 still counts as transparent
                [(x * 31) as u8, (y * 17) as u8, 9, 0]
            }
        });
        let packed = trim_rgba_native(&rgba, 10, 8, 0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(u32::from_le_bytes(packed[0..4].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(packed[4..8].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(packed[8..12].try_into().unwrap()), 6);
        assert_eq!(u32::from_le_bytes(packed[12..16].try_into().unwrap()), 4);
        assert_eq!(packed.len(), 16 + 6 * 4 * 4);
        assert!(packed[16..]
            .chunks_exact(4)
            .all(|p| p == [200, 100, 50, 255]));

        // opaque solid-colour border with slight noise inside tolerance
        let rgba = image(8, 8, |x, y| {
            if (2..6).contains(&x) && (2..6).contains(&y) {
                [100, 100, 100, 255]
            } else {
                [10 + (x % 2) as u8, 20, 30, 255]
            }
        });
        let packed = trim_rgba_native(&rgba, 8, 8, 2, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(u32::from_le_bytes(packed[8..12].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(packed[12..16].try_into().unwrap()), 4);
    }

    #[test]
    fn trim_of_a_uniform_image_is_one_pixel() {
        let rgba = [9u8, 8, 7, 6].repeat(5 * 5);
        let packed = trim_rgba_native(&rgba, 5, 5, 0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(packed.len(), 20);
        let dims: Vec<u32> = (0..4)
            .map(|i| u32::from_le_bytes(packed[i * 4..i * 4 + 4].try_into().unwrap()))
            .collect();
        assert_eq!(dims, vec![0, 0, 1, 1]);
        assert_eq!(&packed[16..], &[9, 8, 7, 6]);
    }

    #[test]
    fn rotate_maps_corners() {
        let rgba = image(3, 2, |x, y| [x as u8, y as u8, 0, 255]);
        let r90 = rotate_rgba_native(&rgba, 3, 2, 90, DEFAULT_MAX_PIXELS).unwrap();
        // 2x3: top-left of the source ends up top-right
        assert_eq!(r90.len(), 24);
        assert_eq!(px(&r90, 2, 1, 0), [0, 0, 0, 255]);
        assert_eq!(px(&r90, 2, 0, 0), [0, 1, 0, 255]);
        let r180 = rotate_rgba_native(&rgba, 3, 2, 180, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&r180, 3, 2, 1), [0, 0, 0, 255]);
        let r270 = rotate_rgba_native(&rgba, 3, 2, 270, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&r270, 2, 0, 2), [0, 0, 0, 255]);
        // 4× 90° is the identity
        let back = rotate_rgba_native(&r270, 2, 3, 90, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(back, rgba);
        let err = rotate_rgba_native(&rgba, 3, 2, 45, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
    }

    #[test]
    fn flip_mirrors_rows_and_columns() {
        let rgba = image(2, 2, |x, y| [x as u8, y as u8, 1, 255]);
        let h = flip_rgba_native(&rgba, 2, 2, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&h, 2, 0, 0), [1, 0, 1, 255]);
        assert_eq!(px(&h, 2, 1, 1), [0, 1, 1, 255]);
        let v = flip_rgba_native(&rgba, 2, 2, true, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&v, 2, 0, 0), [0, 1, 1, 255]);
        assert_eq!(px(&v, 2, 1, 0), [1, 1, 1, 255]);
        // flipping twice restores the image
        assert_eq!(
            flip_rgba_native(&h, 2, 2, false, DEFAULT_MAX_PIXELS).unwrap(),
            rgba
        );
    }

    #[test]
    fn composite_blends_with_opacity_and_clips_offsets() {
        let base = image(4, 4, |_, _| [0, 0, 0, 255]);
        let red = image(2, 2, |_, _| [255, 0, 0, 255]);

        // fully opaque, top-left
        let out =
            composite_rgba_native(&base, 4, 4, &red, 2, 2, 1, 1, 1.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&out, 4, 1, 1), [255, 0, 0, 255]);
        assert_eq!(px(&out, 4, 0, 0), [0, 0, 0, 255]);
        assert_eq!(px(&out, 4, 3, 3), [0, 0, 0, 255]);

        // 50% opacity over black
        let out =
            composite_rgba_native(&base, 4, 4, &red, 2, 2, 0, 0, 0.5, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&out, 4, 0, 0), [128, 0, 0, 255]);

        // partial clip (negative offset) and fully-outside overlay
        let out = composite_rgba_native(&base, 4, 4, &red, 2, 2, -1, -1, 1.0, DEFAULT_MAX_PIXELS)
            .unwrap();
        assert_eq!(px(&out, 4, 0, 0), [255, 0, 0, 255]);
        assert_eq!(px(&out, 4, 1, 1), [0, 0, 0, 255]);
        let out = composite_rgba_native(&base, 4, 4, &red, 2, 2, 10, 10, 1.0, DEFAULT_MAX_PIXELS)
            .unwrap();
        assert_eq!(out, base);

        // opacity 0 is a no-op; transparent overlay pixels are skipped
        let transparent = image(2, 2, |_, _| [255, 255, 255, 0]);
        let out = composite_rgba_native(
            &base,
            4,
            4,
            &transparent,
            2,
            2,
            0,
            0,
            1.0,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap();
        assert_eq!(out, base);
    }

    #[test]
    fn composite_blends_semi_transparent_over_transparent() {
        // 50% red over 50% blue: out_a = .5 + .5*(1-.5) ≈ 0.752 → 192;
        // red = 255*.502/.752 ≈ 170, blue = 255*.502*.498/.752 ≈ 85
        let base = image(1, 1, |_, _| [0, 0, 255, 128]);
        let over = image(1, 1, |_, _| [255, 0, 0, 128]);
        let out =
            composite_rgba_native(&base, 1, 1, &over, 1, 1, 0, 0, 1.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out[0], 170);
        assert_eq!(out[2], 85);
        assert_eq!(out[3], 192);
    }

    #[test]
    fn blur_keeps_flat_images_and_spreads_an_impulse() {
        let flat = image(8, 8, |_, _| [100, 150, 200, 255]);
        let out = blur_rgba_native(&flat, 8, 8, 2.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out, flat, "a flat image must be unchanged by blur");

        let mut impulse = vec![0u8; 9 * 9 * 4];
        impulse.chunks_exact_mut(4).for_each(|p| p[3] = 255);
        let c = (4 * 9 + 4) * 4;
        impulse[c..c + 4].copy_from_slice(&[255, 255, 255, 255]);
        let out = blur_rgba_native(&impulse, 9, 9, 1.5, DEFAULT_MAX_PIXELS).unwrap();
        // centre lost energy, neighbours gained it, symmetry preserved
        assert!(out[c] < 255);
        let left = px(&out, 9, 3, 4)[0];
        let right = px(&out, 9, 5, 4)[0];
        let up = px(&out, 9, 4, 3)[0];
        assert_eq!(left, right, "horizontal symmetry");
        assert_eq!(up, px(&out, 9, 4, 5)[0], "vertical symmetry");
        assert!(left > 8, "blur spreads the impulse (got {left})");
        // sigma 0 returns an exact copy
        assert_eq!(
            blur_rgba_native(&impulse, 9, 9, 0.0, DEFAULT_MAX_PIXELS).unwrap(),
            impulse
        );
    }

    #[test]
    fn blur_does_not_bleed_colour_from_transparent_pixels() {
        // left half transparent with bright red RGB, right half opaque black
        let rgba = image(8, 4, |x, _| {
            if x < 4 {
                [255, 0, 0, 0]
            } else {
                [0, 0, 0, 255]
            }
        });
        let out = blur_rgba_native(&rgba, 8, 4, 2.0, DEFAULT_MAX_PIXELS).unwrap();
        // premultiplied blur: the transparent side stays black, not red
        for x in 0..8 {
            let p = px(&out, 8, x, 0);
            assert!(p[0] <= 2, "red bled into column {x}: {p:?}");
        }
    }

    #[test]
    fn sharpen_increases_edge_contrast_and_keeps_flat_images() {
        let flat = image(8, 8, |_, _| [90, 90, 90, 255]);
        assert_eq!(
            sharpen_rgba_native(&flat, 8, 8, 1.0, 1.0, DEFAULT_MAX_PIXELS).unwrap(),
            flat
        );

        // left 40 / right 200 step
        let step = image(10, 4, |x, _| {
            let v = if x < 5 { 40 } else { 200 };
            [v, v, v, 255]
        });
        let out = sharpen_rgba_native(&step, 10, 4, 1.0, 1.5, DEFAULT_MAX_PIXELS).unwrap();
        assert!(out[4 * 4] < 40, "dark side of the edge gets darker");
        assert!(out[5 * 4] > 200, "light side of the edge gets brighter");
        // far from the edge the values are untouched
        assert_eq!(px(&out, 10, 0, 0)[0], 40);
        assert_eq!(px(&out, 10, 9, 0)[0], 200);
        // amount 0 = copy
        assert_eq!(
            sharpen_rgba_native(&step, 10, 4, 1.0, 0.0, DEFAULT_MAX_PIXELS).unwrap(),
            step
        );
    }

    #[test]
    fn grayscale_uses_rec709_luma_and_keeps_alpha() {
        let rgba = make_rgb([
            [255, 0, 0, 255],
            [0, 255, 0, 128],
            [0, 0, 255, 64],
            [255, 255, 255, 255],
        ]);
        let out = grayscale_rgba_native(&rgba, 4, 1, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(px(&out, 4, 0, 0), [54, 54, 54, 255]); // 0.2126 * 255 = 54.2
        assert_eq!(px(&out, 4, 1, 0), [182, 182, 182, 128]); // 0.7152 * 255 = 182.4
        assert_eq!(px(&out, 4, 2, 0), [18, 18, 18, 64]); // 0.0722 * 255 = 18.4
        assert_eq!(px(&out, 4, 3, 0), [255, 255, 255, 255]);
    }

    fn make_rgb(pixels: [[u8; 4]; 4]) -> Vec<u8> {
        pixels.into_iter().flatten().collect()
    }

    #[test]
    fn icc_srgb_profile_roundtrips_and_invalid_profiles_fail() {
        let srgb = ColorProfile::new_srgb()
            .encode()
            .expect("encode sRGB profile");
        let rgba = image(4, 4, |x, y| [(x * 60) as u8, (y * 60) as u8, 128, 200]);
        let out = convert_icc_to_srgb_native(&rgba, 4, 4, &srgb, DEFAULT_MAX_PIXELS).unwrap();
        for (i, (a, b)) in rgba.chunks_exact(4).zip(out.chunks_exact(4)).enumerate() {
            // sRGB → sRGB should be (near) identity; allow ±1 rounding
            for c in 0..3 {
                assert!(
                    a[c].abs_diff(b[c]) <= 1,
                    "pixel {i} channel {c}: {} -> {}",
                    a[c],
                    b[c]
                );
            }
            assert_eq!(a[3], b[3], "alpha must pass through untouched");
        }
        let err =
            convert_icc_to_srgb_native(&rgba, 4, 4, b"not an icc profile", DEFAULT_MAX_PIXELS)
                .unwrap_err();
        assert!(err.starts_with("DECODE_FAILED"), "{err}");
        let err = convert_icc_to_srgb_native(&rgba, 4, 4, &[], DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
    }

    #[test]
    fn ops_are_deterministic() {
        let rgba = image(24, 16, |x, y| {
            [
                ((x * 11) % 256) as u8,
                ((y * 13) % 256) as u8,
                ((x + y) * 7 % 256) as u8,
                (x % 2 * 255) as u8,
            ]
        });
        let a = blur_rgba_native(&rgba, 24, 16, 3.0, DEFAULT_MAX_PIXELS).unwrap();
        let b = blur_rgba_native(&rgba, 24, 16, 3.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(a, b);
        let a = sharpen_rgba_native(&rgba, 24, 16, 2.0, 1.0, DEFAULT_MAX_PIXELS).unwrap();
        let b = sharpen_rgba_native(&rgba, 24, 16, 2.0, 1.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(a, b);
        let a = composite_rgba_native(&rgba, 24, 16, &rgba, 24, 16, 3, -2, 0.7, DEFAULT_MAX_PIXELS)
            .unwrap();
        let b = composite_rgba_native(&rgba, 24, 16, &rgba, 24, 16, 3, -2, 0.7, DEFAULT_MAX_PIXELS)
            .unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn rejects_bad_buffers_dimensions_and_guards() {
        let rgba = image(8, 8, |_, _| [1, 2, 3, 255]);
        // short buffer
        let err = blur_rgba_native(&rgba[..100], 8, 8, 1.0, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
        let err = crop_rgba_native(&rgba, 8, 8, 0, 0, 4, 4, 32).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        let err = grayscale_rgba_native(&[], 0, 8, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
        // u32::MAX dimensions must not overflow
        let err = grayscale_rgba_native(&[], u32::MAX, u32::MAX, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        // overlay buffer validated as well
        let err = composite_rgba_native(
            &rgba,
            8,
            8,
            &rgba[..10],
            8,
            8,
            0,
            0,
            1.0,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
        // huge sigma is clamped, not a denial of service
        let out = blur_rgba_native(&rgba, 8, 8, f32::INFINITY, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out.len(), rgba.len());
        let out = blur_rgba_native(&rgba, 8, 8, 1e9, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(out.len(), rgba.len());
    }

    #[test]
    fn box_blur_is_close_to_gaussian_and_deterministic() {
        let (w, h) = (48u32, 32u32);
        let rgba = image(w, h, |x, y| {
            [
                ((x * 37 + y * 11) % 256) as u8,
                ((x * 13 + y * 29) % 256) as u8,
                ((x + y) * 7 % 256) as u8,
                255,
            ]
        });
        let boxed = blur_rgba_native(&rgba, w, h, 8.0, DEFAULT_MAX_PIXELS).unwrap();
        let mut reference = vec![0u8; rgba.len()];
        gaussian_into(&rgba, &mut reference, w as usize, h as usize, 8.0, None);
        let mae: f64 = boxed
            .iter()
            .zip(&reference)
            .map(|(a, b)| (*a as i32 - *b as i32).abs() as f64)
            .sum::<f64>()
            / boxed.len() as f64;
        println!("3-box vs Gaussian sigma 8 MAE = {mae:.2}");
        assert!(mae < 6.0, "3-box approximation drifted: MAE {mae}");
        let again = blur_rgba_native(&rgba, w, h, 8.0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(boxed, again, "box path must be deterministic");

        let flat = image(32, 32, |_, _| [100, 150, 200, 255]);
        assert_eq!(
            blur_rgba_native(&flat, 32, 32, 12.0, DEFAULT_MAX_PIXELS).unwrap(),
            flat
        );
        let big = blur_rgba_native(&rgba, w, h, 1e9, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(big.len(), rgba.len());
        let alpha = image(8, 4, |x, _| {
            if x < 4 {
                [255, 0, 0, 0]
            } else {
                [0, 0, 0, 255]
            }
        });
        let out = blur_rgba_native(&alpha, 8, 4, 8.0, DEFAULT_MAX_PIXELS).unwrap();
        for px in out.chunks_exact(4) {
            assert!(px[0] <= 2, "red bled through alpha-0 pixels: {px:?}");
        }
    }

    #[test]
    fn guards_dimension_cap_and_memory_budget_per_op() {
        let dim = guard_ops_limits(100_000, 1, estimate_ops_simple(100_000), 0, 0, 0).unwrap_err();
        assert!(dim.starts_with("INVALID_DIMENSIONS: "), "{dim}");
        let px = px_count(3000, 3000);
        let mem = guard_ops_limits(3000, 3000, estimate_ops_blur(px), 0, 0, 200 * 1024 * 1024)
            .unwrap_err();
        assert!(mem.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{mem}");
        assert!(
            guard_ops_limits(1920, 1080, estimate_ops_blur(px_count(1920, 1080)), 0, 0, 0).is_ok()
        );
    }
}
