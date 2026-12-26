#![allow(clippy::chunks_exact_to_as_chunks)] // keep fixed-size chunks_exact loops: MSRV 1.89 + SIMD-friendly lengths
//! Pure Rust PNG encoder.
//!
//! Pipeline (all in Rust, no C, no Emscripten):
//! 1. validate RGBA input (+ `max_pixels` guard)
//! 2. lossless color-type reduction (RGBA → RGB / Gray+Alpha / Gray when the
//!    alpha channel is fully opaque or every pixel is neutral gray)
//! 3. adaptive per-row filtering (None / Sub / Up / Avg / Paeth, min-abs heuristic)
//! 4. DEFLATE: `sirocco` for level 0, `flate2`+`zlib-rs` (streaming rows) for
//!    level 1, `zopfli` for level 2..=6
//! 5. assemble PNG: signature + IHDR + sRGB + IDAT + IEND (no ancillary junk is
//!    ever written, which is the `StripChunks::Safe` behaviour of oxipng)
//!
//! `encode_png_indexed_native` writes an indexed-colour PNG (color type 3):
//! 1-bit / 2-bit / 4-bit / 8-bit packed indices chosen from the palette size,
//! `PLTE` RGB entries, `tRNS` alpha entries (trimmed to the last non-opaque
//! entry, omitted when every colour is opaque), and the same filter/deflate
//! pipeline as the RGBA encoder. It pairs with `crates/quantize` for
//! TinyPNG-style lossy palettes.

use image_codecs_common::{
    estimate_png, estimate_png_indexed, guard_dimensions, guard_memory_budget, validate_rgba,
    CodecError,
};
use std::num::NonZeroU64;
use wasm_bindgen::prelude::*;

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

const FILTER_NONE: u8 = 0;
const FILTER_SUB: u8 = 1;
const FILTER_UP: u8 = 2;
const FILTER_AVG: u8 = 3;
const FILTER_PAETH: u8 = 4;

/// Guard called from JS *before* the pixel buffer crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ColorMode {
    Gray,
    GrayAlpha,
    Rgb,
    Rgba,
}

impl ColorMode {
    fn channels(self) -> usize {
        match self {
            ColorMode::Gray => 1,
            ColorMode::GrayAlpha => 2,
            ColorMode::Rgb => 3,
            ColorMode::Rgba => 4,
        }
    }

    fn png_color_type(self) -> u8 {
        match self {
            ColorMode::Gray => 0,
            ColorMode::Rgb => 2,
            ColorMode::GrayAlpha => 4,
            ColorMode::Rgba => 6,
        }
    }
}

fn pick_mode(rgba: &[u8]) -> ColorMode {
    let mut opaque = true;
    let mut gray = true;
    for px in rgba.chunks_exact(4) {
        if px[3] != 255 {
            opaque = false;
        }
        if px[0] != px[1] || px[1] != px[2] {
            gray = false;
        }
        if !opaque && !gray {
            break;
        }
    }
    match (gray, opaque) {
        (true, true) => ColorMode::Gray,
        (true, false) => ColorMode::GrayAlpha,
        (false, true) => ColorMode::Rgb,
        (false, false) => ColorMode::Rgba,
    }
}

fn convert(rgba: &[u8], mode: ColorMode) -> std::borrow::Cow<'_, [u8]> {
    use std::borrow::Cow;
    match mode {
        // Borrow the caller's RGBA buffer instead of cloning 8.3 MB at 1080p.
        ColorMode::Rgba => Cow::Borrowed(rgba),
        ColorMode::Rgb => {
            let mut out = Vec::with_capacity(rgba.len() / 4 * 3);
            for px in rgba.chunks_exact(4) {
                out.extend_from_slice(&px[..3]);
            }
            Cow::Owned(out)
        }
        ColorMode::Gray => Cow::Owned(rgba.chunks_exact(4).map(|px| px[0]).collect()),
        ColorMode::GrayAlpha => {
            let mut out = Vec::with_capacity(rgba.len() / 2);
            for px in rgba.chunks_exact(4) {
                out.push(px[0]);
                out.push(px[3]);
            }
            Cow::Owned(out)
        }
    }
}

#[inline]
fn paeth(a: i32, b: i32, c: i32) -> i32 {
    let p = a + b - c;
    let pa = (p - a).abs();
    let pb = (p - b).abs();
    let pc = (p - c).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Row filter: `out[i] = cur[i] - pred` with wrapping arithmetic, 16 bytes at
/// a time on wasm32 SIMD128 for None/Sub/Up/Average and scalar for Paeth
/// (Paeth's per-byte neighbour selection does not vectorise cleanly).
#[cfg_attr(
    all(target_arch = "wasm32", target_feature = "simd128"),
    allow(dead_code)
)]
fn filter_row(kind: u8, cur: &[u8], prev: &[u8], bpp: usize, out: &mut [u8]) {
    let len = cur.len();
    match kind {
        FILTER_NONE => out[..len].copy_from_slice(cur),
        FILTER_SUB => {
            // first pixel row: no left neighbour
            let head = bpp.min(len);
            out[..head].copy_from_slice(&cur[..head]);
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            {
                // SAFETY: i + 16 <= len, and i >= bpp so cur[i - bpp..i - bpp + 16] is in bounds.
                let mut i = head;
                while i + 16 <= len {
                    unsafe {
                        let x = v128_load(cur.as_ptr().add(i) as *const v128);
                        let a = v128_load(cur.as_ptr().add(i - bpp) as *const v128);
                        v128_store(out.as_mut_ptr().add(i) as *mut v128, i8x16_sub(x, a));
                    }
                    i += 16;
                }
                for j in i..len {
                    out[j] = cur[j].wrapping_sub(cur[j - bpp]);
                }
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            for i in head..len {
                out[i] = cur[i].wrapping_sub(cur[i - bpp]);
            }
        }
        FILTER_UP => {
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            {
                // SAFETY: i + 16 <= len for both rows (same length).
                let mut i = 0;
                while i + 16 <= len {
                    unsafe {
                        let x = v128_load(cur.as_ptr().add(i) as *const v128);
                        let b = v128_load(prev.as_ptr().add(i) as *const v128);
                        v128_store(out.as_mut_ptr().add(i) as *mut v128, i8x16_sub(x, b));
                    }
                    i += 16;
                }
                for j in i..len {
                    out[j] = cur[j].wrapping_sub(prev[j]);
                }
                return;
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            for i in 0..len {
                out[i] = cur[i].wrapping_sub(prev[i]);
            }
        }
        FILTER_AVG => {
            let head = bpp.min(len);
            for i in 0..head {
                out[i] = cur[i].wrapping_sub(prev[i] >> 1);
            }
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            {
                // floor((a + b) / 2) = (a & b) + ((a ^ b) >> 1) in unsigned u8
                // lanes, so the carry never overflows.
                // SAFETY: i + 16 <= len, i >= bpp → cur[i-bpp..] and prev[i..] in bounds.
                let mut i = head;
                while i + 16 <= len {
                    unsafe {
                        let x = v128_load(cur.as_ptr().add(i) as *const v128);
                        let a = v128_load(cur.as_ptr().add(i - bpp) as *const v128);
                        let b = v128_load(prev.as_ptr().add(i) as *const v128);
                        let avg = u8x16_add(v128_and(a, b), u8x16_shr(v128_xor(a, b), 1));
                        v128_store(out.as_mut_ptr().add(i) as *mut v128, i8x16_sub(x, avg));
                    }
                    i += 16;
                }
                for j in i..len {
                    out[j] =
                        cur[j].wrapping_sub(((cur[j - bpp] as u16 + prev[j] as u16) >> 1) as u8);
                }
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            for i in head..len {
                out[i] = cur[i].wrapping_sub(((cur[i - bpp] as u16 + prev[i] as u16) >> 1) as u8);
            }
        }
        FILTER_PAETH => {
            for i in 0..len {
                let x = cur[i] as i32;
                let a = if i >= bpp { cur[i - bpp] as i32 } else { 0 };
                let b = prev[i] as i32;
                let c = if i >= bpp { prev[i - bpp] as i32 } else { 0 };
                out[i] = (x - paeth(a, b, c)) as u8;
            }
        }
        _ => out[..len].copy_from_slice(cur),
    }
}

/// Adaptive-filter heuristic: sum of absolute values of the signed residuals.
fn score(row: &[u8]) -> u64 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let len = row.len();
        let mut lo = u32x4_splat(0);
        let mut hi = u32x4_splat(0);
        let mut i = 0;
        while i + 16 <= len {
            // SAFETY: i + 16 <= len.
            let v = unsafe { v128_load(row.as_ptr().add(i) as *const v128) };
            let a = i8x16_abs(v);
            lo = u32x4_add(lo, u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(a)));
            hi = u32x4_add(hi, u32x4_extend_high_u16x8(u16x8_extend_high_u8x16(a)));
            i += 16;
        }
        let sum = u32x4_add(lo, hi);
        let mut total = (u32x4_extract_lane::<0>(sum)
            + u32x4_extract_lane::<1>(sum)
            + u32x4_extract_lane::<2>(sum)
            + u32x4_extract_lane::<3>(sum)) as u64;
        for &b in &row[i..] {
            total += (b as i8).unsigned_abs() as u64;
        }
        return total;
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    row.iter().map(|&b| (b as i8).unsigned_abs() as u64).sum()
}

/// wasm32 SIMD128 fused filter + score: writes the filtered row to `out` and
/// returns the min-sum heuristic (sum of `|residual|` as signed bytes) while
/// the residual is still in a register — no second read pass over `out`.
/// Paeth is vectorised 16 bytes per step in two 8-lane i16 halves (the
/// predictor is one of a/b/c, chosen with compare + select masks and narrowed
/// unsigned via the `-128` bias trick).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn filter_row_and_score(kind: u8, cur: &[u8], prev: &[u8], bpp: usize, out: &mut [u8]) -> u64 {
    let len = cur.len();
    let mut lo = u32x4_splat(0);
    let mut hi = u32x4_splat(0);
    let mut tail_sum: u64 = 0;
    #[inline]
    fn acc(lo: &mut v128, hi: &mut v128, r: v128) {
        let a = i8x16_abs(r);
        *lo = u32x4_add(*lo, u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(a)));
        *hi = u32x4_add(*hi, u32x4_extend_high_u16x8(u16x8_extend_high_u8x16(a)));
    }
    match kind {
        FILTER_SUB => {
            let head = bpp.min(len);
            for i in 0..head {
                out[i] = cur[i];
                tail_sum += (cur[i] as i8).unsigned_abs() as u64;
            }
            let mut i = head;
            while i.saturating_add(16) <= len {
                // SAFETY: i + 16 <= len, i >= bpp → both 16-byte loads in bounds.
                unsafe {
                    let x = v128_load(cur.as_ptr().add(i) as *const v128);
                    let a = v128_load(cur.as_ptr().add(i - bpp) as *const v128);
                    let r = i8x16_sub(x, a);
                    v128_store(out.as_mut_ptr().add(i) as *mut v128, r);
                    acc(&mut lo, &mut hi, r);
                }
                i += 16;
            }
            for j in i..len {
                let r = cur[j].wrapping_sub(cur[j - bpp]);
                out[j] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
        }
        FILTER_UP => {
            let mut i = 0;
            while i + 16 <= len {
                // SAFETY: i + 16 <= len for both rows (same length).
                unsafe {
                    let x = v128_load(cur.as_ptr().add(i) as *const v128);
                    let b = v128_load(prev.as_ptr().add(i) as *const v128);
                    let r = i8x16_sub(x, b);
                    v128_store(out.as_mut_ptr().add(i) as *mut v128, r);
                    acc(&mut lo, &mut hi, r);
                }
                i += 16;
            }
            for j in i..len {
                let r = cur[j].wrapping_sub(prev[j]);
                out[j] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
        }
        FILTER_AVG => {
            let head = bpp.min(len);
            for i in 0..head {
                let r = cur[i].wrapping_sub(prev[i] >> 1);
                out[i] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
            let mut i = head;
            while i.saturating_add(16) <= len {
                // SAFETY: i + 16 <= len and i >= bpp → loads in bounds.
                unsafe {
                    let x = v128_load(cur.as_ptr().add(i) as *const v128);
                    let a = v128_load(cur.as_ptr().add(i - bpp) as *const v128);
                    let b = v128_load(prev.as_ptr().add(i) as *const v128);
                    let avg = u8x16_add(v128_and(a, b), u8x16_shr(v128_xor(a, b), 1));
                    let r = i8x16_sub(x, avg);
                    v128_store(out.as_mut_ptr().add(i) as *mut v128, r);
                    acc(&mut lo, &mut hi, r);
                }
                i += 16;
            }
            for j in i..len {
                let pred = ((cur[j - bpp] as u16 + prev[j] as u16) >> 1) as u8;
                let r = cur[j].wrapping_sub(pred);
                out[j] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
        }
        FILTER_PAETH => {
            // First pixel: a = 0, c = 0 → predictor is prev[i] (see paeth()).
            let head = bpp.min(len);
            for i in 0..head {
                let r = cur[i].wrapping_sub(prev[i]);
                out[i] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
            let mut i = head;
            // Need 16 valid bytes at i - bpp, i, i + 8 - bpp and i + 8.
            while i + 24 <= len {
                // SAFETY: all four 16-byte loads start <= i - bpp + ... <= len - 16.
                unsafe {
                    let xv = v128_load(cur.as_ptr().add(i) as *const v128);
                    let av = v128_load(cur.as_ptr().add(i - bpp) as *const v128);
                    let bv = v128_load(prev.as_ptr().add(i) as *const v128);
                    let cv = v128_load(prev.as_ptr().add(i - bpp) as *const v128);
                    let half = |a: v128, b: v128, c: v128, low: bool| -> v128 {
                        let (a16, b16, c16) = if low {
                            (
                                u16x8_extend_low_u8x16(a),
                                u16x8_extend_low_u8x16(b),
                                u16x8_extend_low_u8x16(c),
                            )
                        } else {
                            (
                                u16x8_extend_high_u8x16(a),
                                u16x8_extend_high_u8x16(b),
                                u16x8_extend_high_u8x16(c),
                            )
                        };
                        // a,b,c are 0..255; p = a + b - c in i16
                        let a16 = i16x8_sub(a16, i16x8_splat(0));
                        let b16 = i16x8_sub(b16, i16x8_splat(0));
                        let c16 = i16x8_sub(c16, i16x8_splat(0));
                        let p = i16x8_sub(i16x8_add(a16, b16), c16);
                        let pa = i16x8_abs(i16x8_sub(p, a16));
                        let pb = i16x8_abs(i16x8_sub(p, b16));
                        let pc = i16x8_abs(i16x8_sub(p, c16));
                        let cond_a = v128_and(i16x8_le(pa, pb), i16x8_le(pa, pc));
                        let cond_b = i16x8_le(pb, pc);
                        let pred_bc = v128_or(v128_and(cond_b, b16), v128_andnot(c16, cond_b));
                        let pred = v128_or(v128_and(cond_a, a16), v128_andnot(pred_bc, cond_a));
                        pred
                    };
                    let p_lo = half(av, bv, cv, true);
                    let p_hi = half(av, bv, cv, false);
                    // pred 0..255 → bias by -128, narrow signed, xor 0x80 → u8
                    let bias = i16x8_splat(128);
                    let p_lo = i16x8_sub(p_lo, bias);
                    let p_hi = i16x8_sub(p_hi, bias);
                    let narrowed = i8x16_narrow_i16x8(p_lo, p_hi);
                    let pred_u8 = v128_xor(narrowed, u8x16_splat(0x80));
                    let r = i8x16_sub(xv, pred_u8);
                    v128_store(out.as_mut_ptr().add(i) as *mut v128, r);
                    acc(&mut lo, &mut hi, r);
                }
                i += 16;
            }
            for j in i..len {
                let x = cur[j] as i32;
                let a = cur[j - bpp] as i32;
                let b = prev[j] as i32;
                let c = prev[j - bpp] as i32;
                let r = (x - paeth(a, b, c)) as u8;
                out[j] = r;
                tail_sum += (r as i8).unsigned_abs() as u64;
            }
        }
        _ => {}
    }
    let sum = u32x4_add(lo, hi);
    let vec_sum = (u32x4_extract_lane::<0>(sum)
        + u32x4_extract_lane::<1>(sum)
        + u32x4_extract_lane::<2>(sum)
        + u32x4_extract_lane::<3>(sum)) as u64;
    vec_sum + tail_sum
}

/// Pick the filter for one row (`cur` = source pixels, `prev` = previous
/// source row) and leave its residual in `best` when the result is not
/// `FILTER_NONE`. Shared by the collected and streaming scanline writers.
fn choose_filter(
    cur: &[u8],
    prev: &[u8],
    bpp: usize,
    scratch: &mut Vec<u8>,
    best: &mut Vec<u8>,
) -> u8 {
    // None needs no copy: score the source row directly.
    let mut best_kind = FILTER_NONE;
    let mut best_score = score(cur);
    for kind in [FILTER_SUB, FILTER_UP, FILTER_AVG, FILTER_PAETH] {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        let s = filter_row_and_score(kind, cur, prev, bpp, scratch);
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        let s = {
            filter_row(kind, cur, prev, bpp, scratch);
            score(scratch)
        };
        if s < best_score {
            best_score = s;
            best_kind = kind;
            core::mem::swap(best, scratch);
        }
    }
    best_kind
}

/// Stream the adaptive-filtered scanlines row by row into `sink` (never
/// materialising the full filtered image). Each call gets one filter byte or
/// one filtered row, both `row_len` bytes or less.
fn stream_scanlines(
    pixels: &[u8],
    width: usize,
    height: usize,
    bpp: usize,
    sink: &mut dyn FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let row_len = width * bpp;
    let mut prev = vec![0u8; row_len];
    let mut best = vec![0u8; row_len];
    let mut scratch = vec![0u8; row_len];
    let mut kind_byte = [0u8; 1];
    for y in 0..height {
        let cur = &pixels[y * row_len..(y + 1) * row_len];
        let kind = choose_filter(cur, &prev, bpp, &mut scratch, &mut best);
        kind_byte[0] = kind;
        sink(&kind_byte)?;
        if kind == FILTER_NONE {
            sink(cur)?;
        } else {
            sink(&best)?;
        }
        prev.copy_from_slice(cur);
    }
    Ok(())
}

/// Level 1: filter + deflate row by row into `flate2` + `zlib-rs` level 3 (safe
/// `Write` API; no 8.3 MB filtered image at 1080p). ~24% faster than sirocco
/// level 6 with the same output size on the benchmark image.
fn stream_deflate_level1(
    pixels: &[u8],
    width: usize,
    height: usize,
    bpp: usize,
) -> Result<Vec<u8>, String> {
    use std::io::Write;
    let mut enc = flate2::write::ZlibEncoder::new(
        Vec::with_capacity((width * bpp + 1) * height / 2),
        flate2::Compression::new(3),
    );
    stream_scanlines(pixels, width, height, bpp, &mut |chunk| {
        enc.write_all(chunk)
            .map_err(|e| format!("{}: zlib: {e}", CodecError::EncodeFailed.code()))
    })?;
    enc.finish()
        .map_err(|e| format!("{}: zlib: {e}", CodecError::EncodeFailed.code()))
}

/// Build the filtered raw stream: one filter byte + filtered row per scanline.
fn build_scanlines(pixels: &[u8], width: usize, height: usize, bpp: usize) -> Vec<u8> {
    let row_len = width * bpp;
    let mut out = Vec::with_capacity((row_len + 1) * height);
    let mut prev = vec![0u8; row_len];
    let mut best = vec![0u8; row_len];
    let mut scratch = vec![0u8; row_len];

    for y in 0..height {
        let cur = &pixels[y * row_len..(y + 1) * row_len];
        let best_kind = choose_filter(cur, &prev, bpp, &mut scratch, &mut best);
        out.push(best_kind);
        if best_kind == FILTER_NONE {
            out.extend_from_slice(cur);
        } else {
            out.extend_from_slice(&best);
        }
        prev.copy_from_slice(cur);
    }
    out
}

fn deflate(raw: &[u8], level: u8) -> Result<Vec<u8>, String> {
    match level.min(6) {
        // sirocco (pure Rust zlib): level 1 = fastest, level 6 = zlib default.
        0 => Ok(sirocco::compress(
            sirocco::Format::Zlib,
            sirocco::deflate::Level::new(1),
            raw,
        )),
        1 => Ok(sirocco::compress(
            sirocco::Format::Zlib,
            sirocco::deflate::Level::new(6),
            raw,
        )),
        // zopfli iterations ramp: 3, 5, 8, 12, 15
        2 => zopfli_compress(raw, 3),
        3 => zopfli_compress(raw, 5),
        4 => zopfli_compress(raw, 8),
        5 => zopfli_compress(raw, 12),
        _ => zopfli_compress(raw, 15),
    }
}

fn zopfli_compress(raw: &[u8], iterations: u64) -> Result<Vec<u8>, String> {
    let opts = zopfli::Options {
        iteration_count: NonZeroU64::new(iterations.max(1)).unwrap(),
        ..zopfli::Options::default()
    };
    let mut out = Vec::new();
    zopfli::compress(opts, zopfli::Format::Zlib, raw, &mut out)
        .map_err(|e| format!("{}: zopfli: {e}", CodecError::EncodeFailed.code()))?;
    Ok(out)
}

fn write_chunk(out: &mut Vec<u8>, kind: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(kind);
    hasher.update(payload);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

/// Pre-flight limits for the RGBA PNG encoder: per-side cap + peak-memory
/// estimate (streaming level 0/1 = 16 B/px + 4 MiB, zopfli level 2..=6 =
/// 76 B/px + 16 MiB).
fn guard_png_limits(
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<(), String> {
    guard_dimensions(width, height, max_pixels, max_dimension)?;
    let px = (width as u64) * (height as u64);
    guard_memory_budget(estimate_png(px, level.min(6) >= 2), max_memory_bytes)
}

/// Pre-flight limits for the indexed PNG encoder: `px * 16 + 4 MiB`.
fn guard_png_indexed_limits(
    width: u32,
    height: u32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<(), String> {
    guard_dimensions(width, height, max_pixels, max_dimension)?;
    let px = (width as u64) * (height as u64);
    guard_memory_budget(estimate_png_indexed(px), max_memory_bytes)
}

/// Encode RGBA8 pixels to PNG.
///
/// * `level` — 0..=6 (clamped). 0 = `sirocco` level 1; 1 = streaming `flate2` +
///   `zlib-rs` level 3 row by row; 2..=6 = `zopfli` with increasing iterations
///   (2 → 3, 6 → 15).
/// * `max_pixels` — `0` means the default guard of 50_000_000 pixels
pub fn encode_png_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;

    let level = level.min(6);
    let mode = pick_mode(rgba);
    let pixels = convert(rgba, mode);
    let pixels: &[u8] = &pixels;
    let bpp = mode.channels();
    let idat = if level == 1 {
        stream_deflate_level1(pixels, width as usize, height as usize, bpp)?
    } else {
        let raw = build_scanlines(pixels, width as usize, height as usize, bpp);
        deflate(&raw, level)?
    };

    let mut out = Vec::with_capacity(idat.len() + 64);
    out.extend_from_slice(&PNG_SIGNATURE);

    // IHDR
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(mode.png_color_type());
    ihdr.push(0); // compression: deflate
    ihdr.push(0); // filter method: adaptive
    ihdr.push(0); // interlace: none
    write_chunk(&mut out, b"IHDR", &ihdr);

    // sRGB (perceptual intent) — tells decoders the pixels are sRGB without
    // embedding an ICC profile. Kept because it affects display (unlike text /
    // timestamp chunks, which we never write at all).
    write_chunk(&mut out, b"sRGB", &[0]);

    write_chunk(&mut out, b"IDAT", &idat);
    write_chunk(&mut out, b"IEND", &[]);

    Ok(out)
}

/// WASM entry point. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encode_png(
    rgba: &[u8],
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_png_limits(
        width,
        height,
        level,
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))?;
    encode_png_native(rgba, width, height, level, max_pixels).map_err(|e| JsValue::from_str(&e))
}

/// Smallest PNG bit depth that can address `entries` palette colours.
fn bit_depth_for(entries: usize) -> u8 {
    if entries <= 2 {
        1
    } else if entries <= 4 {
        2
    } else if entries <= 16 {
        4
    } else {
        8
    }
}

/// Pack one index per pixel into PNG scanline bytes (MSB first, rows padded to
/// a byte boundary). Returns `(packed_rows, row_bytes)`.
fn pack_indices(indices: &[u8], width: usize, height: usize, bit_depth: u8) -> (Vec<u8>, usize) {
    let row_bytes = (width * bit_depth as usize).div_ceil(8);
    if bit_depth == 8 {
        return (indices.to_vec(), row_bytes);
    }
    let per_byte = 8 / bit_depth as usize;
    let mask = (1u16 << bit_depth) - 1;
    let mut out = vec![0u8; row_bytes * height];
    for y in 0..height {
        for x in 0..width {
            let value = indices[y * width + x] as u16 & mask;
            let shift = 8 - bit_depth as usize * (x % per_byte + 1);
            out[y * row_bytes + x / per_byte] |= (value as u8) << shift;
        }
    }
    (out, row_bytes)
}

/// Encode indexed (palette) pixels as a PNG (color type 3).
///
/// * `indices` — one palette index per pixel, row-major (`width * height` bytes)
/// * `palette_rgba` — RGBA8 palette entries (`4 * n` bytes, `1..=256` entries)
/// * `level` — 0..=6, same meaning as [`encode_png_native`]
/// * `max_pixels` — `0` means the default guard of 50_000_000 pixels
///
/// Bit depth is chosen from the palette size (1 / 2 / 4 / 8 bits per pixel).
/// `PLTE` holds the RGB entries; `tRNS` is written only when some entry has
/// alpha < 255 and is trimmed to the last such entry (PNG spec: omitted
/// trailing entries are opaque).
pub fn encode_png_indexed_native(
    indices: &[u8],
    palette_rgba: &[u8],
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;

    let pixels = (width as usize) * (height as usize);
    if indices.len() != pixels {
        return Err(format!(
            "{}: indices length must equal width * height ({width}x{height} = {pixels} bytes), got {}",
            CodecError::BufferLengthMismatch.code(),
            indices.len()
        ));
    }
    if palette_rgba.len() % 4 != 0 {
        return Err(format!(
            "{}: palette length must be a multiple of 4 (RGBA entries), got {} bytes",
            CodecError::BufferLengthMismatch.code(),
            palette_rgba.len()
        ));
    }
    let entries = palette_rgba.len() / 4;
    if entries == 0 || entries > 256 {
        return Err(format!(
            "{}: palette must contain 1..=256 RGBA entries, got {entries}",
            CodecError::UnsupportedOption.code()
        ));
    }
    let mut max_index = 0u8;
    for &index in indices {
        if index as usize >= entries {
            return Err(format!(
                "{}: palette index {index} is out of range for {entries} palette entries",
                CodecError::UnsupportedOption.code()
            ));
        }
        max_index = max_index.max(index);
    }

    // The palette may contain entries no pixel references; trim the trailing
    // unused ones so PLTE / tRNS stay as small as possible.
    let used = max_index as usize + 1;
    let palette = &palette_rgba[..used * 4];

    let bit_depth = bit_depth_for(used);
    let (packed, row_bytes) = pack_indices(indices, width as usize, height as usize, bit_depth);
    // Indexed streams are only width×height bytes (2 MB at 1080p), so the
    // collected path stays cheap and sirocco level 6 gives the smallest IDAT.
    let raw = build_scanlines(&packed, row_bytes, height as usize, 1);
    let idat = deflate(&raw, level.min(6))?;

    let mut out = Vec::with_capacity(idat.len() + 64 + used * 4);
    out.extend_from_slice(&PNG_SIGNATURE);

    // IHDR — color type 3 (indexed)
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(bit_depth);
    ihdr.push(3); // indexed-color
    ihdr.push(0); // deflate
    ihdr.push(0); // adaptive filtering
    ihdr.push(0); // no interlace
    write_chunk(&mut out, b"IHDR", &ihdr);

    write_chunk(&mut out, b"sRGB", &[0]);

    // PLTE — RGB triples
    let mut plte = Vec::with_capacity(used * 3);
    for entry in palette.chunks_exact(4) {
        plte.extend_from_slice(&entry[..3]);
    }
    write_chunk(&mut out, b"PLTE", &plte);

    // tRNS — one alpha byte per entry, trimmed after the last non-opaque one.
    if let Some(last) = palette.chunks_exact(4).rposition(|entry| entry[3] != 255) {
        let alphas: Vec<u8> = palette
            .chunks_exact(4)
            .take(last + 1)
            .map(|e| e[3])
            .collect();
        write_chunk(&mut out, b"tRNS", &alphas);
    }

    write_chunk(&mut out, b"IDAT", &idat);
    write_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

/// WASM entry point for indexed PNGs. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encode_png_indexed(
    indices: &[u8],
    palette: &[u8],
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_png_indexed_limits(width, height, max_pixels, max_dimension, max_memory_bytes)
        .map_err(|e| JsValue::from_str(&e))?;
    encode_png_indexed_native(indices, palette, width, height, level, max_pixels)
        .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::DEFAULT_MAX_PIXELS;

    fn gradient(width: u32, height: u32) -> Vec<u8> {
        let mut buf = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                buf.extend_from_slice(&[
                    ((x * 3) % 256) as u8,
                    ((y * 5) % 256) as u8,
                    (((x + y) * 7) % 256) as u8,
                    255,
                ]);
            }
        }
        buf
    }

    fn decode(data: &[u8]) -> (u32, u32, Vec<u8>) {
        let mut decoder = png::Decoder::new(std::io::Cursor::new(data));
        // EXPAND turns indexed/palette images (and tRNS) into RGB/RGBA, so the
        // same helper verifies both the RGBA and the indexed encoder.
        decoder.set_transformations(png::Transformations::EXPAND);
        let mut reader = decoder.read_info().expect("png header");
        let mut buf = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buf).expect("png frame");
        buf.truncate(info.buffer_size());
        let rgba = match info.color_type {
            png::ColorType::Rgba => buf,
            png::ColorType::Rgb => buf
                .chunks_exact(3)
                .flat_map(|p| [p[0], p[1], p[2], 255])
                .collect(),
            png::ColorType::Grayscale => buf.iter().flat_map(|&g| [g, g, g, 255]).collect(),
            png::ColorType::GrayscaleAlpha => buf
                .chunks_exact(2)
                .flat_map(|p| [p[0], p[0], p[0], p[1]])
                .collect(),
            other => panic!("unexpected color type {other:?}"),
        };
        (info.width, info.height, rgba)
    }

    fn chunks(png: &[u8]) -> Vec<(String, usize)> {
        let mut out = Vec::new();
        let mut offset = 8usize;
        while offset + 8 <= png.len() {
            let len = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind = String::from_utf8_lossy(&png[offset + 4..offset + 8]).to_string();
            out.push((kind, len));
            offset += 12 + len;
        }
        out
    }

    fn chunk(png: &[u8], wanted: &str) -> Option<Vec<u8>> {
        let mut offset = 8usize;
        while offset + 8 <= png.len() {
            let len = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind = String::from_utf8_lossy(&png[offset + 4..offset + 8]);
            if kind == wanted {
                return Some(png[offset + 8..offset + 8 + len].to_vec());
            }
            offset += 12 + len;
        }
        None
    }

    #[test]
    fn roundtrips_levels() {
        let rgba = gradient(32, 24);
        for level in 0..=6u8 {
            let png = encode_png_native(&rgba, 32, 24, level, DEFAULT_MAX_PIXELS).expect("encode");
            assert_eq!(&png[..8], &PNG_SIGNATURE, "magic bytes level {level}");
            let (w, h, decoded) = decode(&png);
            assert_eq!((w, h), (32, 24));
            assert_eq!(decoded, rgba, "pixel mismatch at level {level}");
            println!("level {level}: {} bytes", png.len());
        }
        // higher level must not be bigger than the fast level
        let fast = encode_png_native(&rgba, 32, 24, 0, DEFAULT_MAX_PIXELS).unwrap();
        let best = encode_png_native(&rgba, 32, 24, 6, DEFAULT_MAX_PIXELS).unwrap();
        assert!(
            best.len() <= fast.len(),
            "zopfli {} > miniz {}",
            best.len(),
            fast.len()
        );
    }

    #[test]
    fn roundtrips_alpha_and_gray() {
        // RGBA with varying alpha
        let mut rgba = gradient(16, 16);
        for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
            px[3] = (i % 256) as u8;
        }
        let png = encode_png_native(&rgba, 16, 16, 1, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(png[25], 6, "expected RGBA color type (6)");
        let (_, _, decoded) = decode(&png);
        assert_eq!(decoded, rgba);

        // fully opaque grayscale → color type 0
        let gray: Vec<u8> = (0..16 * 16)
            .flat_map(|i| [i as u8, i as u8, i as u8, 255])
            .collect();
        let png = encode_png_native(&gray, 16, 16, 1, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(png[25], 0, "expected grayscale color type (0)");
        let (_, _, decoded) = decode(&png);
        assert_eq!(decoded, gray);

        // opaque color → RGB (2)
        let rgb = gradient(16, 16);
        let png = encode_png_native(&rgb, 16, 16, 0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(png[25], 2, "expected RGB color type (2)");
    }

    #[test]
    fn rejects_bad_buffer_length() {
        let err = encode_png_native(&[0u8; 10], 4, 4, 0, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
    }

    #[test]
    fn rejects_too_many_pixels() {
        let err = encode_png_native(&[], 10_000, 10_000, 0, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        let err = encode_png_native(&[], 0, 4, 0, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
        // u32::MAX * u32::MAX must not wrap around to a small pixel count
        let err = encode_png_native(&[], u32::MAX, u32::MAX, 0, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    fn indexed_fixture(colors: usize, width: u32, height: u32) -> (Vec<u8>, Vec<u8>) {
        let palette: Vec<u8> = (0..colors)
            .flat_map(|i| {
                let v = (i * 255 / colors.max(1)) as u8;
                [v, v.wrapping_mul(3), v.wrapping_add(40), 255]
            })
            .collect();
        let indices: Vec<u8> = (0..width * height)
            .map(|i| ((i * 7 + (i / width) * 3) % colors as u32) as u8)
            .collect();
        (indices, palette)
    }

    fn expected_rgba(indices: &[u8], palette: &[u8]) -> Vec<u8> {
        indices
            .iter()
            .flat_map(|&i| palette[i as usize * 4..i as usize * 4 + 4].to_vec())
            .collect()
    }

    #[test]
    fn indexed_roundtrips_every_bit_depth() {
        // 2 → 1 bit, 4 → 2 bit, 16 → 4 bit, 200 → 8 bit
        for (colors, depth) in [(2usize, 1u8), (4, 2), (16, 4), (200, 8)] {
            let (w, h) = (37, 23);
            let (indices, palette) = indexed_fixture(colors, w, h);
            let png = encode_png_indexed_native(&indices, &palette, w, h, 1, DEFAULT_MAX_PIXELS)
                .expect("encode indexed");
            assert_eq!(&png[..8], &PNG_SIGNATURE);
            assert_eq!(png[24], depth, "{colors} colors → bit depth {depth}");
            assert_eq!(png[25], 3, "color type must be indexed (3)");
            let (dw, dh, rgba) = decode(&png);
            assert_eq!((dw, dh), (w, h));
            assert_eq!(rgba, expected_rgba(&indices, &palette), "colors={colors}");
            // Chunk layout: signature, IHDR, sRGB, PLTE, (tRNS), IDAT, IEND
            let kinds: Vec<String> = chunks(&png).into_iter().map(|(k, _)| k).collect();
            assert_eq!(
                kinds,
                vec!["IHDR", "sRGB", "PLTE", "IDAT", "IEND"],
                "colors={colors}"
            );
            let plte = chunk(&png, "PLTE").expect("PLTE");
            assert_eq!(plte.len(), colors * 3);
        }
    }

    #[test]
    fn indexed_writes_trimmed_trns_only_when_needed() {
        let (w, h) = (8, 4);
        let indices: Vec<u8> = (0..w * h).map(|i| (i % 4) as u8).collect();
        // entry 0 transparent, entry 1 half alpha, entries 2/3 opaque
        let palette = vec![
            10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255, 100, 110, 120, 255,
        ];
        let png =
            encode_png_indexed_native(&indices, &palette, w, h, 0, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(chunk(&png, "tRNS").expect("tRNS present"), vec![0, 128]);
        let (_, _, rgba) = decode(&png);
        assert_eq!(rgba, expected_rgba(&indices, &palette));

        // fully opaque palette → no tRNS chunk at all
        let opaque: Vec<u8> = palette
            .chunks_exact(4)
            .flat_map(|c| [c[0], c[1], c[2], 255])
            .collect();
        let png =
            encode_png_indexed_native(&indices, &opaque, w, h, 0, DEFAULT_MAX_PIXELS).unwrap();
        assert!(
            chunk(&png, "tRNS").is_none(),
            "opaque palette must not write tRNS"
        );
    }

    #[test]
    fn indexed_trims_unused_trailing_palette_entries() {
        // indices only use 0..=3 out of a 16-entry palette → 2-bit depth, 4 PLTE entries
        let (w, h) = (16, 16);
        let (indices, palette) = indexed_fixture(16, w, h);
        let small: Vec<u8> = indices.iter().map(|i| i % 4).collect();
        let png = encode_png_indexed_native(&small, &palette, w, h, 1, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(png[24], 2, "4 used colors → 2-bit depth");
        assert_eq!(chunk(&png, "PLTE").unwrap().len(), 4 * 3);
        let (_, _, rgba) = decode(&png);
        assert_eq!(rgba, expected_rgba(&small, &palette));
    }

    #[test]
    fn indexed_output_is_smaller_than_rgba_for_a_palette_image() {
        let (w, h) = (64, 64);
        let (indices, palette) = indexed_fixture(16, w, h);
        let rgba = expected_rgba(&indices, &palette);
        let indexed =
            encode_png_indexed_native(&indices, &palette, w, h, 1, DEFAULT_MAX_PIXELS).unwrap();
        let direct = encode_png_native(&rgba, w, h, 1, DEFAULT_MAX_PIXELS).unwrap();
        println!(
            "indexed {} bytes vs rgba {} bytes",
            indexed.len(),
            direct.len()
        );
        assert!(
            indexed.len() < direct.len(),
            "indexed {} >= rgba {}",
            indexed.len(),
            direct.len()
        );
    }

    #[test]
    fn indexed_rejects_bad_inputs() {
        let (indices, palette) = indexed_fixture(4, 8, 8);
        let expect_code = |result: Result<Vec<u8>, String>, code: &str| {
            let err = result.unwrap_err();
            assert!(err.starts_with(code), "expected {code}, got {err}");
        };
        // wrong indices length
        expect_code(
            encode_png_indexed_native(&indices[..10], &palette, 8, 8, 0, DEFAULT_MAX_PIXELS),
            "BUFFER_LENGTH_MISMATCH",
        );
        // palette length not a multiple of 4
        expect_code(
            encode_png_indexed_native(
                &indices,
                &palette[..palette.len() - 1],
                8,
                8,
                0,
                DEFAULT_MAX_PIXELS,
            ),
            "BUFFER_LENGTH_MISMATCH",
        );
        // empty palette
        expect_code(
            encode_png_indexed_native(&indices, &[], 8, 8, 0, DEFAULT_MAX_PIXELS),
            "UNSUPPORTED_OPTION",
        );
        // 257 palette entries
        let big = vec![0u8; 257 * 4];
        expect_code(
            encode_png_indexed_native(&indices, &big, 8, 8, 0, DEFAULT_MAX_PIXELS),
            "UNSUPPORTED_OPTION",
        );
        // index out of range for the palette
        let mut bad = indices.clone();
        bad[0] = 4;
        expect_code(
            encode_png_indexed_native(&bad, &palette, 8, 8, 0, DEFAULT_MAX_PIXELS),
            "UNSUPPORTED_OPTION",
        );
        // zero dimensions / max pixel guard / overflow
        expect_code(
            encode_png_indexed_native(&[], &palette, 0, 8, 0, DEFAULT_MAX_PIXELS),
            "INVALID_DIMENSIONS",
        );
        expect_code(
            encode_png_indexed_native(&indices, &palette, 8, 8, 0, 32),
            "TOO_MANY_PIXELS",
        );
        expect_code(
            encode_png_indexed_native(&[], &palette, u32::MAX, u32::MAX, 0, DEFAULT_MAX_PIXELS),
            "TOO_MANY_PIXELS",
        );
    }

    #[test]
    fn guards_dimension_cap_and_zopfli_memory_budget() {
        let dim = guard_png_limits(100_000, 1, 1, DEFAULT_MAX_PIXELS, 0, 0).unwrap_err();
        assert!(dim.starts_with("INVALID_DIMENSIONS: "), "{dim}");
        // 12M px zopfli: 12M*76 + 16 MiB ≈ 929 MB > 256 MiB default
        let mem = guard_png_limits(4000, 3000, 2, DEFAULT_MAX_PIXELS, 0, 0).unwrap_err();
        assert!(mem.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{mem}");
        assert!(guard_png_limits(4000, 3000, 1, DEFAULT_MAX_PIXELS, 0, 0).is_ok());
        assert!(guard_png_indexed_limits(4000, 3000, DEFAULT_MAX_PIXELS, 0, 0).is_ok());
        assert!(guard_png_limits(1920, 1080, 2, DEFAULT_MAX_PIXELS, 0, 0).is_ok());
    }
}
