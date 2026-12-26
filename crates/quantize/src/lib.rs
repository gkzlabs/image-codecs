//! RGBA8 → indexed palette quantization (`exoquant` 0.2, MIT).
//!
//! `quantize_rgba_native` builds a palette (RGBA entries, at most `max_colors`)
//! and one palette index per pixel. Quantization happens in a 4-channel colour
//! space, so alpha is quantized too: fully transparent pixels land on a palette
//! entry with `a == 0`, and semi-transparent colours get entries with
//! intermediate alpha values (written as `tRNS` by the indexed PNG encoder).
//!
//! # Pipeline (deterministic, bounded memory)
//!
//! 1. `exact_palette` — if the image already holds at most `max_colors`
//!    distinct RGBA values (flat graphics, screenshots, pixel art) the palette
//!    and indices are built directly in one pass, pixel-exact. The lookup is a
//!    fixed 512-slot open-addressing table (no hash-map iteration order).
//! 2. **Binned histogram** — otherwise pixels are counted into a fixed grid
//!    (RGB 5:5:5 = 32 768 bins for opaque images, RGBA 4:4:4:4 = 65 536 bins
//!    when any pixel is not opaque). Each bin stores the pixel count and the
//!    exact channel sums, so its entry is the true mean colour of that bin.
//!    This replaces a per-distinct-colour `BTreeMap` (hundreds of thousands of
//!    entries on photos) with a few thousand to tens of thousands of weighted
//!    points — the palette optimizer then runs ~10x faster on the same data.
//! 3. **Palette** — exoquant's variance-splitting quantizer + K-Means
//!    (`generate_palette` then 8 `optimize_palette` iterations) over the
//!    weighted bin means. Deterministic: sorted, counted, no hash iteration.
//!    Alpha is normalised after K-Means (opaque inputs snap to 255, values
//!    within one step of 0 or 255 snap to the endpoint).
//! 4. **Remap** — palette indices via a nearest-colour lookup table built once
//!    per call: 32³ RGB for opaque images, 16⁴ RGBA otherwise, indexed by the
//!    top bits of each channel and holding the palette index of the nearest
//!    entry under the weighted distance `1.0·R² + 1.44·G² + 0.64·B² + 2.0·A²`
//!    (squared weights fit in i32 fixed point — integer compares, so the table
//!    is identical on every target). Dithering:
//!    * `NONE` — the table lookup of the pixel itself;
//!    * `ORDERED` — 2×2 Bayer offset scaled by the palette gap of the first
//!      nearest entry, then a second table lookup;
//!    * `FLOYD_STEINBERG` — 7/3/5/1 error diffusion on f32 RGB with two row
//!      buffers (alpha is not diffused, and fully transparent pixels map to
//!      the most transparent palette entry without spreading error).
//!    Every remap path reads the table only — no per-pixel nearest search.
//! 5. `compact_palette` — unused / duplicate entries dropped, indices remapped.
//!
//! # Packed output layout (little endian)
//!
//! ```text
//! u32 palette_count
//! u8  indices[width * height]      // each < palette_count
//! u8  palette[palette_count * 4]   // RGBA entries
//! ```
//!
//! The palette is compacted after quantization: unused entries are dropped and
//! identical RGBA entries merged, so `palette_count` is the number of colours
//! actually referenced by the image (1..=256).

use exoquant::optimizer::{self, Optimizer};
use exoquant::{generate_palette, Color, Histogram, SimpleColorSpace};
use image_codecs_common::{validate_rgba, CodecError};
use wasm_bindgen::prelude::*;

/// Dither ids accepted by `quantize_rgba` (the JS wrapper maps names to these).
pub const DITHER_NONE: u8 = 0;
/// 2x2 ordered (Bayer) dither — compresses better than Floyd–Steinberg.
pub const DITHER_ORDERED: u8 = 1;
/// Floyd–Steinberg error diffusion.
pub const DITHER_FLOYD_STEINBERG: u8 = 2;

/// Header of the packed result: one little-endian `u32` palette count.
pub const PACKED_HEADER_LEN: usize = 4;

/// Default palette size (`colors: 256`).
pub const DEFAULT_COLORS: u32 = 256;
/// Hard PNG limit: a palette can hold at most 256 entries.
pub const MAX_COLORS: u32 = 256;

/// Guard called from JS *before* the pixel buffer crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

/// `0` → default (256); anything else is clamped to `2..=256`.
fn resolve_colors(max_colors: u32) -> usize {
    if max_colors == 0 {
        DEFAULT_COLORS as usize
    } else {
        max_colors.clamp(2, MAX_COLORS) as usize
    }
}

/// Squared channel weights (×256) for the nearest-colour metric:
/// `1.0·R² + 1.44·G² + 0.64·B²` (exoquant's scale) plus a stronger `2.0·A²`
/// so palette entries keep transparency boundaries.
const WR: i32 = 256;
const WG: i32 = 369;
const WB: i32 = 164;
const WA: i32 = 512;

/// Bins used for the opaque histogram (RGB 5:5:5).
const OPAQUE_BINS: usize = 1 << 15;
/// Bins used for the alpha histogram (RGBA 4:4:4:4).
const ALPHA_BINS: usize = 1 << 16;

/// If the image uses at most `colors` distinct RGBA values there is nothing to
/// lose: build the palette directly, without quantization error.
fn exact_palette(rgba: &[u8], colors: usize) -> Option<(Vec<Color>, Vec<u8>)> {
    // 512 slots: at most 256 palette entries → load factor <= 0.5, no resize.
    let mask = 511usize;
    let mut keys = [0u32; 512];
    let mut vals = [0xFFFFu16; 512];
    let mut palette: Vec<Color> = Vec::with_capacity(colors);
    let mut indices = Vec::with_capacity(rgba.len() / 4);
    for px in rgba.chunks_exact(4) {
        let key = u32::from_be_bytes([px[0], px[1], px[2], px[3]]);
        let mut slot = ((key.wrapping_mul(0x9E37_79B1) >> 23) as usize) & mask;
        loop {
            let v = vals[slot];
            if v == 0xFFFF {
                if palette.len() >= colors {
                    return None;
                }
                let idx = palette.len();
                keys[slot] = key;
                vals[slot] = idx as u16;
                palette.push(Color::new(px[0], px[1], px[2], px[3]));
                indices.push(idx as u8);
                break;
            }
            if keys[slot] == key {
                indices.push(v as u8);
                break;
            }
            slot = (slot + 1) & mask;
        }
    }
    Some((palette, indices))
}

/// Count pixels into a fixed colour grid; one weighted mean colour per used
/// bin, in bin order (deterministic).
fn build_histogram(rgba: &[u8], opaque: bool) -> Vec<(Color, usize)> {
    let bins = if opaque { OPAQUE_BINS } else { ALPHA_BINS };
    let mut counts = vec![0u32; bins];
    // u64 channel sums: at 50M pixels a single bin can exceed u32 * 255.
    let nsum = if opaque { 3 } else { 4 };
    let mut sums = vec![0u64; bins * nsum];
    for px in rgba.chunks_exact(4) {
        let (bin, r, g, b, a) = if opaque {
            (
                (((px[0] as usize) >> 3) << 10)
                    | (((px[1] as usize) >> 3) << 5)
                    | ((px[2] as usize) >> 3),
                px[0] as u64,
                px[1] as u64,
                px[2] as u64,
                0u64,
            )
        } else {
            (
                (((px[0] as usize) >> 4) << 12)
                    | (((px[1] as usize) >> 4) << 8)
                    | (((px[2] as usize) >> 4) << 4)
                    | ((px[3] as usize) >> 4),
                px[0] as u64,
                px[1] as u64,
                px[2] as u64,
                px[3] as u64,
            )
        };
        counts[bin] += 1;
        let base = bin * nsum;
        sums[base] += r;
        sums[base + 1] += g;
        sums[base + 2] += b;
        if !opaque {
            sums[base + 3] += a;
        }
    }
    let mut out = Vec::with_capacity(4096);
    for (bin, &c) in counts.iter().enumerate() {
        if c == 0 {
            continue;
        }
        let c64 = c as u64;
        let base = bin * nsum;
        let mean = |s: u64| ((s + c64 / 2) / c64) as u8;
        let (r, g, b, a) = if opaque {
            (
                mean(sums[base]),
                mean(sums[base + 1]),
                mean(sums[base + 2]),
                255,
            )
        } else {
            (
                mean(sums[base]),
                mean(sums[base + 1]),
                mean(sums[base + 2]),
                mean(sums[base + 3]),
            )
        };
        out.push((Color::new(r, g, b, a), c as usize));
    }
    out
}

/// Drop unreferenced palette entries, merge identical RGBA entries and remap
/// the indices. Keeps the palette minimal (smaller `PLTE` / `tRNS`).
fn compact_palette(palette: &[Color], indices: &[u8]) -> (Vec<Color>, Vec<u8>) {
    let mut remap = vec![u16::MAX; palette.len()];
    let mut compact: Vec<Color> = Vec::with_capacity(palette.len());
    let mut out_indices = Vec::with_capacity(indices.len());

    for &idx in indices {
        let i = idx as usize;
        let mut mapped = remap[i];
        if mapped == u16::MAX {
            mapped = match compact.iter().position(|c| *c == palette[i]) {
                Some(existing) => existing as u16,
                None => {
                    compact.push(palette[i]);
                    (compact.len() - 1) as u16
                }
            };
            remap[i] = mapped;
        }
        out_indices.push(mapped as u8);
    }
    (compact, out_indices)
}

// ---------------------------------------------------------------------------
// Nearest-colour lookup tables (integer fixed point, deterministic)
// ---------------------------------------------------------------------------

#[inline]
fn dist4(r: i32, g: i32, b: i32, a: i32, p: &[i32; 4]) -> i32 {
    let dr = r - p[0];
    let dg = g - p[1];
    let db = b - p[2];
    let da = a - p[3];
    WR * dr * dr + WG * dg * dg + WB * db * db + WA * da * da
}

/// Nearest palette entry for every 5:5:5 RGB cell, queried at `query_alpha`
/// (255 for opaque images; the alpha term is still part of the metric so a
/// semi-transparent palette entry can win when there is no close opaque one).
fn build_lut_rgb(pal: &[[i32; 4]], query_alpha: i32) -> Vec<u8> {
    let mut lut = vec![0u8; 1 << 15];
    for b in 0..32 {
        let bv = b * 8 + 4;
        for g in 0..32 {
            let gv = g * 8 + 4;
            for r in 0..32 {
                let rv = r * 8 + 4;
                let mut best = 0usize;
                let mut best_d = i32::MAX;
                for (i, p) in pal.iter().enumerate() {
                    let d = dist4(rv, gv, bv, query_alpha, p);
                    if d < best_d {
                        best_d = d;
                        best = i;
                    }
                }
                lut[((b << 10) | (g << 5) | r) as usize] = best as u8;
            }
        }
    }
    lut
}

/// Nearest palette entry for every 4:4:4:4 RGBA cell.
fn build_lut_rgba(pal: &[[i32; 4]]) -> Vec<u8> {
    let mut lut = vec![0u8; 1 << 16];
    for a in 0..16 {
        let av = a * 16 + 8;
        for b in 0..16 {
            let bv = b * 16 + 8;
            for g in 0..16 {
                let gv = g * 16 + 8;
                for r in 0..16 {
                    let rv = r * 16 + 8;
                    let mut best = 0usize;
                    let mut best_d = i32::MAX;
                    for (i, p) in pal.iter().enumerate() {
                        let d = dist4(rv, gv, bv, av, p);
                        if d < best_d {
                            best_d = d;
                            best = i;
                        }
                    }
                    lut[((a << 12) | (b << 8) | (g << 4) | r) as usize] = best as u8;
                }
            }
        }
    }
    lut
}

#[inline]
fn cell3(r: i32, g: i32, b: i32) -> usize {
    (((b.clamp(0, 255) as usize) >> 3) << 10)
        | (((g.clamp(0, 255) as usize) >> 3) << 5)
        | ((r.clamp(0, 255) as usize) >> 3)
}

#[inline]
fn cell4(r: i32, g: i32, b: i32, a: i32) -> usize {
    (((a.clamp(0, 255) as usize) >> 4) << 12)
        | (((b.clamp(0, 255) as usize) >> 4) << 8)
        | (((g.clamp(0, 255) as usize) >> 4) << 4)
        | ((r.clamp(0, 255) as usize) >> 4)
}

#[inline]
fn to_ch(v: f32) -> i32 {
    (v.clamp(0.0, 255.0) + 0.5) as i32
}

const BAYER: [f32; 4] = [-0.375, 0.125, 0.375, -0.125];

/// Map every pixel to a palette index using the prebuilt nearest-colour table
/// and the requested dither mode.
fn remap_indices(
    rgba: &[u8],
    width: usize,
    height: usize,
    palette: &[Color],
    dither: u8,
    opaque: bool,
) -> Vec<u8> {
    let pal4: Vec<[i32; 4]> = palette
        .iter()
        .map(|c| [c.r as i32, c.g as i32, c.b as i32, c.a as i32])
        .collect();
    let (lut, min_alpha): (Vec<u8>, usize) = if opaque {
        (build_lut_rgb(&pal4, 255), 0)
    } else {
        let min_alpha = palette
            .iter()
            .enumerate()
            .min_by_key(|(i, c)| (c.a, *i))
            .map(|(i, _)| i)
            .unwrap_or(0);
        (build_lut_rgba(&pal4), min_alpha)
    };
    let mut out = vec![0u8; width * height];

    match dither {
        DITHER_ORDERED => {
            // Per-entry gap to the closest other palette colour (channel units).
            let gaps: Vec<f32> = pal4
                .iter()
                .enumerate()
                .map(|(i, p)| {
                    let mut best = i32::MAX;
                    for (j, q) in pal4.iter().enumerate() {
                        if i == j {
                            continue;
                        }
                        let d = dist4(p[0], p[1], p[2], p[3], q);
                        if d < best {
                            best = d;
                        }
                    }
                    if best == i32::MAX {
                        0.0
                    } else {
                        (best as f32 / 256.0).sqrt()
                    }
                })
                .collect();
            let lookup = |r: i32, g: i32, b: i32, a: i32| -> usize {
                if opaque {
                    lut[cell3(r, g, b)] as usize
                } else {
                    lut[cell4(r, g, b, a)] as usize
                }
            };
            for y in 0..height {
                let row = y * width;
                for x in 0..width {
                    let o = (row + x) * 4;
                    let (r, g, b, a) = (
                        rgba[o] as i32,
                        rgba[o + 1] as i32,
                        rgba[o + 2] as i32,
                        rgba[o + 3] as i32,
                    );
                    if !opaque && a == 0 {
                        out[row + x] = min_alpha as u8;
                        continue;
                    }
                    let k0 = lookup(r, g, b, a);
                    let off = gaps[k0] * BAYER[(x & 1) | ((y & 1) << 1)] * 0.75;
                    let idx = lookup(
                        (r as f32 + off) as i32,
                        (g as f32 + off) as i32,
                        (b as f32 + off) as i32,
                        a,
                    );
                    out[row + x] = idx as u8;
                }
            }
            out
        }
        DITHER_NONE => {
            for y in 0..height {
                let row = y * width;
                for x in 0..width {
                    let o = (row + x) * 4;
                    if opaque {
                        out[row + x] =
                            lut[cell3(rgba[o] as i32, rgba[o + 1] as i32, rgba[o + 2] as i32)];
                    } else {
                        let a = rgba[o + 3] as i32;
                        out[row + x] = if a == 0 {
                            min_alpha as u8
                        } else {
                            lut[cell4(rgba[o] as i32, rgba[o + 1] as i32, rgba[o + 2] as i32, a)]
                        };
                    }
                }
            }
            out
        }
        _ => {
            // Floyd–Steinberg error diffusion on f32 RGB; alpha is looked up
            // per pixel (never diffused) and transparent pixels emit no error.
            let pal_f: Vec<[f32; 3]> = palette
                .iter()
                .map(|c| [c.r as f32, c.g as f32, c.b as f32])
                .collect();
            let mut cur = vec![[0f32; 3]; width];
            let mut next = vec![[0f32; 3]; width];
            let lookup = |r: i32, g: i32, b: i32, a: i32| -> usize {
                if opaque {
                    lut[cell3(r, g, b)] as usize
                } else {
                    lut[cell4(r, g, b, a)] as usize
                }
            };
            const W0: f32 = 7.0 / 16.0;
            const W1: f32 = 3.0 / 16.0;
            const W2: f32 = 5.0 / 16.0;
            const W3: f32 = 1.0 / 16.0;
            for y in 0..height {
                let row = y * width;
                for x in 0..width {
                    let o = (row + x) * 4;
                    let a = if opaque { 255 } else { rgba[o + 3] as i32 };
                    if !opaque && a == 0 {
                        out[row + x] = min_alpha as u8;
                        continue;
                    }
                    let cf = [
                        (rgba[o] as f32 + cur[x][0]).clamp(0.0, 255.0),
                        (rgba[o + 1] as f32 + cur[x][1]).clamp(0.0, 255.0),
                        (rgba[o + 2] as f32 + cur[x][2]).clamp(0.0, 255.0),
                    ];
                    let r = to_ch(cf[0]);
                    let g = to_ch(cf[1]);
                    let b = to_ch(cf[2]);
                    let idx = lookup(r, g, b, a);
                    out[row + x] = idx as u8;
                    let p = pal_f[idx];
                    let e = [cf[0] - p[0], cf[1] - p[1], cf[2] - p[2]];
                    if x + 1 < width {
                        let nx = cur[x + 1];
                        cur[x + 1] = [nx[0] + e[0] * W0, nx[1] + e[1] * W0, nx[2] + e[2] * W0];
                    }
                    if x > 0 {
                        let q = next[x - 1];
                        next[x - 1] = [q[0] + e[0] * W1, q[1] + e[1] * W1, q[2] + e[2] * W1];
                    }
                    let q = next[x];
                    next[x] = [q[0] + e[0] * W2, q[1] + e[1] * W2, q[2] + e[2] * W2];
                    if x + 1 < width {
                        let q = next[x + 1];
                        next[x + 1] = [q[0] + e[0] * W3, q[1] + e[1] * W3, q[2] + e[2] * W3];
                    }
                }
                core::mem::swap(&mut cur, &mut next);
                next.fill([0.0f32; 3]);
            }
            out
        }
    }
}

/// Quantize RGBA8 pixels to a palette of at most `max_colors` entries.
///
/// * `max_colors` — `0` = 256, otherwise clamped to `2..=256`
/// * `dither` — `0` none, `1` ordered, `2` (or anything else) Floyd–Steinberg
/// * `max_pixels` — `0` means the default guard of 50_000_000 pixels
pub fn quantize_rgba_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_colors: u32,
    dither: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;

    let colors = resolve_colors(max_colors);
    let opaque = rgba.chunks_exact(4).all(|px| px[3] == 255);
    let (mut palette, indices) = match exact_palette(rgba, colors) {
        // already a palette image — lossless, no quantization needed
        Some((palette, indices)) => (palette, indices),
        None => {
            let items = build_histogram(rgba, opaque);
            let mut hist = Histogram::new();
            for &(color, count) in &items {
                hist.insert_count(color, count);
            }
            let cs = SimpleColorSpace::default();
            let target = colors.min(items.len()).max(1);
            let mut palette = generate_palette(&hist, &cs, &optimizer::KMeans, target);
            if palette.is_empty() {
                palette = vec![items[0].0];
            }
            let palette = optimizer::KMeans.optimize_palette(&cs, &palette, &hist, 8);
            let indices = remap_indices(
                rgba,
                width as usize,
                height as usize,
                &palette,
                dither,
                opaque,
            );
            let (mut palette, indices) = compact_palette(&palette, &indices);
            for color in &mut palette {
                if opaque || color.a >= 254 {
                    color.a = 255;
                } else if color.a <= 1 {
                    color.a = 0;
                }
            }
            (palette, indices)
        }
    };
    // Exact-palette path on an opaque image already has a = 255 everywhere.
    if opaque && !palette.iter().all(|c| c.a == 255) {
        for color in &mut palette {
            color.a = 255;
        }
    }
    let count = palette.len();
    if count == 0
        || count > MAX_COLORS as usize
        || indices.len() != (width as usize) * (height as usize)
    {
        return Err(format!(
            "{}: quantizer produced an invalid palette/indices pair ({} entries, {} indices)",
            CodecError::EncodeFailed.code(),
            count,
            indices.len()
        ));
    }

    let mut out = Vec::with_capacity(PACKED_HEADER_LEN + indices.len() + count * 4);
    out.extend_from_slice(&(count as u32).to_le_bytes());
    out.extend_from_slice(&indices);
    for c in &palette {
        out.extend_from_slice(&[c.r, c.g, c.b, c.a]);
    }
    Ok(out)
}

/// WASM entry point. Errors are `"CODE: message"` strings; success is the
/// packed buffer documented at the top of this file.
#[wasm_bindgen]
pub fn quantize_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_colors: u32,
    dither: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, JsValue> {
    quantize_rgba_native(rgba, width, height, max_colors, dither, max_pixels)
        .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::DEFAULT_MAX_PIXELS;

    fn parse(packed: &[u8], width: u32, height: u32) -> (Vec<[u8; 4]>, Vec<u8>) {
        let pixels = (width * height) as usize;
        assert!(packed.len() >= PACKED_HEADER_LEN);
        let count = u32::from_le_bytes(packed[..4].try_into().unwrap()) as usize;
        assert!(count >= 1 && count <= 256, "palette count {count}");
        assert_eq!(
            packed.len(),
            PACKED_HEADER_LEN + pixels + count * 4,
            "packed length"
        );
        let indices = packed[PACKED_HEADER_LEN..PACKED_HEADER_LEN + pixels].to_vec();
        let palette_bytes = &packed[PACKED_HEADER_LEN + pixels..];
        let palette: Vec<[u8; 4]> = palette_bytes
            .chunks_exact(4)
            .map(|c| [c[0], c[1], c[2], c[3]])
            .collect();
        for &i in &indices {
            assert!((i as usize) < count, "index {i} >= palette count {count}");
        }
        (palette, indices)
    }

    /// Expand packed output back to RGBA8 (what the indexed PNG decode path does).
    fn decode(packed: &[u8], width: u32, height: u32) -> Vec<u8> {
        let (palette, indices) = parse(packed, width, height);
        let mut rgba = Vec::with_capacity(indices.len() * 4);
        for &i in &indices {
            rgba.extend_from_slice(&palette[i as usize]);
        }
        rgba
    }

    fn smooth(width: u32, height: u32) -> Vec<u8> {
        let mut buf = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                buf.extend_from_slice(&[
                    (x * 255 / (width - 1)) as u8,
                    (y * 255 / (height - 1)) as u8,
                    (((x + y) * 255 / (width + height - 2)) as u8),
                    255,
                ]);
            }
        }
        buf
    }

    fn mean_abs_error(a: &[u8], b: &[u8]) -> f64 {
        let mut sum = 0u64;
        let mut n = 0u64;
        for (pa, pb) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
            for c in 0..4 {
                sum += (pa[c] as i64 - pb[c] as i64).unsigned_abs();
                n += 1;
            }
        }
        sum as f64 / n as f64
    }

    #[test]
    fn produces_valid_palette_and_indices() {
        let (w, h) = (32, 24);
        let rgba = smooth(w, h);
        let packed =
            quantize_rgba_native(&rgba, w, h, 64, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap();
        let (palette, indices) = parse(&packed, w, h);
        assert_eq!(indices.len(), (w * h) as usize);
        assert!(
            palette.len() <= 64,
            "palette {} > max_colors 64",
            palette.len()
        );
        // Compacted: no duplicate palette entries, every entry is referenced.
        for (i, a) in palette.iter().enumerate() {
            for b in &palette[i + 1..] {
                assert_ne!(a, b, "duplicate palette entry");
            }
        }
        for color in &palette {
            assert_eq!(color[3], 255, "opaque input must stay opaque");
        }
    }

    #[test]
    fn quality_improves_with_more_colors() {
        let (w, h) = (64, 64);
        let rgba = smooth(w, h);
        let decoded_4 = decode(
            &quantize_rgba_native(&rgba, w, h, 4, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap(),
            w,
            h,
        );
        let decoded_16 = decode(
            &quantize_rgba_native(&rgba, w, h, 16, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap(),
            w,
            h,
        );
        let decoded_256 = decode(
            &quantize_rgba_native(&rgba, w, h, 256, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap(),
            w,
            h,
        );
        let e4 = mean_abs_error(&rgba, &decoded_4);
        let e16 = mean_abs_error(&rgba, &decoded_16);
        let e256 = mean_abs_error(&rgba, &decoded_256);
        println!("MAE 4={e4:.2} 16={e16:.2} 256={e256:.2}");
        assert!(e256 < 4.0, "256 colors MAE {e256}");
        assert!(e16 < 14.0, "16 colors MAE {e16}");
        assert!(e16 < e4, "16 colors must beat 4 ({e16} vs {e4})");
        assert!(e256 < e16, "256 colors must beat 16 ({e256} vs {e16})");
    }

    #[test]
    fn palette_sized_images_are_quantized_losslessly() {
        // 12 distinct colours, max_colors 16 → exact palette, no K-Means error.
        let (w, h) = (24, 16);
        let palette: Vec<[u8; 4]> = (0..12u8)
            .map(|i| {
                [
                    i * 20,
                    255 - i * 18,
                    i * 7 + 3,
                    if i % 3 == 0 { 128 } else { 255 },
                ]
            })
            .collect();
        let mut rgba = Vec::new();
        for i in 0..w * h {
            rgba.extend_from_slice(&palette[(i * 5 % 12) as usize]);
        }
        for dither in [DITHER_NONE, DITHER_ORDERED, DITHER_FLOYD_STEINBERG] {
            let packed = quantize_rgba_native(&rgba, w, h, 16, dither, DEFAULT_MAX_PIXELS).unwrap();
            let (got_palette, got_indices) = parse(&packed, w, h);
            assert_eq!(got_palette.len(), 12);
            assert!(got_indices.iter().all(|&i| (i as usize) < 12));
            assert_eq!(decode(&packed, w, h), rgba, "exact palette must round-trip");
        }
    }

    #[test]
    fn keeps_transparency() {
        // Left half: fully transparent with noisy RGB; right half: opaque gradient.
        let (w, h) = (32, 32);
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                if x < w / 2 {
                    rgba.extend_from_slice(&[(x * 37 % 256) as u8, (y * 53 % 256) as u8, 200, 0]);
                } else {
                    rgba.extend_from_slice(&[(x * 8) as u8, (y * 8) as u8, 120, 255]);
                }
            }
        }
        let packed =
            quantize_rgba_native(&rgba, w, h, 32, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap();
        let (palette, indices) = parse(&packed, w, h);
        assert!(
            palette.iter().any(|c| c[3] == 0),
            "palette must contain a fully transparent entry"
        );
        for y in 0..h {
            for x in 0..w / 2 {
                let idx = indices[(y * w + x) as usize] as usize;
                assert_eq!(
                    palette[idx][3], 0,
                    "transparent pixel ({x},{y}) lost its alpha"
                );
            }
            for x in w / 2..w {
                let idx = indices[(y * w + x) as usize] as usize;
                assert_eq!(
                    palette[idx][3], 255,
                    "opaque pixel ({x},{y}) became transparent"
                );
            }
        }
    }

    #[test]
    fn quantizes_semi_transparent_alpha() {
        // Alpha ramp + colour ramp: palette should hold intermediate alphas.
        let (w, h) = (64, 8);
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                rgba.extend_from_slice(&[(x * 4) as u8, 80, (y * 30) as u8, (x * 4) as u8]);
            }
        }
        let packed =
            quantize_rgba_native(&rgba, w, h, 64, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap();
        let (palette, _) = parse(&packed, w, h);
        assert!(
            palette.iter().any(|c| c[3] > 0 && c[3] < 255),
            "expected semi-transparent palette entries"
        );
    }

    #[test]
    fn clamps_colors_to_2_256_and_handles_0() {
        let rgba = smooth(16, 16);
        for (requested, limit) in [(0u32, 256usize), (1, 2), (300, 256)] {
            let packed =
                quantize_rgba_native(&rgba, 16, 16, requested, DITHER_NONE, DEFAULT_MAX_PIXELS)
                    .unwrap();
            let (palette, _) = parse(&packed, 16, 16);
            assert!(
                palette.len() <= limit,
                "max_colors {requested} → {} entries (limit {limit})",
                palette.len()
            );
        }
    }

    #[test]
    fn supports_every_dither_mode() {
        let rgba = smooth(32, 32);
        for dither in [DITHER_NONE, DITHER_ORDERED, DITHER_FLOYD_STEINBERG, 99] {
            let packed = quantize_rgba_native(&rgba, 32, 32, 16, dither, DEFAULT_MAX_PIXELS)
                .expect("dither mode");
            let decoded = decode(&packed, 32, 32);
            assert_eq!(decoded.len(), rgba.len());
            // Dithering must keep the average brightness in the right ballpark.
            let mae = mean_abs_error(&rgba, &decoded);
            assert!(mae < 16.0, "dither {dither} MAE {mae}");
        }
    }

    #[test]
    fn rejects_bad_inputs() {
        let rgba = smooth(8, 8);
        let short = &rgba[..rgba.len() - 4];
        let err =
            quantize_rgba_native(short, 8, 8, 16, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");

        let err = quantize_rgba_native(&[], 0, 8, 16, DITHER_NONE, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");

        let err = quantize_rgba_native(&rgba, 8, 8, 16, DITHER_NONE, 63).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");

        // u32::MAX * u32::MAX must not wrap around to a small pixel count.
        let err =
            quantize_rgba_native(&[], u32::MAX, u32::MAX, 16, DITHER_NONE, DEFAULT_MAX_PIXELS)
                .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    #[test]
    fn is_deterministic() {
        let rgba = smooth(64, 48);
        let first = quantize_rgba_native(
            &rgba,
            64,
            48,
            64,
            DITHER_FLOYD_STEINBERG,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap();
        for _ in 0..20 {
            let again = quantize_rgba_native(
                &rgba,
                64,
                48,
                64,
                DITHER_FLOYD_STEINBERG,
                DEFAULT_MAX_PIXELS,
            )
            .unwrap();
            assert_eq!(first, again, "quantizer must be deterministic");
        }
    }

    #[test]
    fn single_color_image_compacts_to_one_entry() {
        let rgba = vec![42u8, 43, 44, 255].repeat(16 * 16);
        let packed = quantize_rgba_native(
            &rgba,
            16,
            16,
            256,
            DITHER_FLOYD_STEINBERG,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap();
        let (palette, indices) = parse(&packed, 16, 16);
        assert_eq!(palette, vec![[42, 43, 44, 255]]);
        assert!(indices.iter().all(|&i| i == 0));
    }

    #[test]
    fn lookup_table_paths_are_deterministic() {
        // Binned-histogram path (more than 64 distinct colours forces K-Means),
        // both the opaque 32³ table and the RGBA 16⁴ table, every dither mode.
        let mut opaque = smooth(48, 32);
        let a =
            quantize_rgba_native(&opaque, 48, 32, 64, DITHER_ORDERED, DEFAULT_MAX_PIXELS).unwrap();
        let b =
            quantize_rgba_native(&opaque, 48, 32, 64, DITHER_ORDERED, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(a, b, "opaque ordered dither must be deterministic");
        // add a soft alpha ramp so the opaque fast path is not taken
        for (i, px) in opaque.chunks_exact_mut(4).enumerate() {
            px[3] = ((i * 7) % 256) as u8;
        }
        for dither in [DITHER_NONE, DITHER_ORDERED, DITHER_FLOYD_STEINBERG] {
            let a = quantize_rgba_native(&opaque, 48, 32, 64, dither, DEFAULT_MAX_PIXELS).unwrap();
            let b = quantize_rgba_native(&opaque, 48, 32, 64, dither, DEFAULT_MAX_PIXELS).unwrap();
            assert_eq!(a, b, "alpha table dither {dither} must be deterministic");
            let (palette, indices) = parse(&a, 48, 32);
            for &i in &indices {
                assert!((i as usize) < palette.len());
            }
        }
    }
}
