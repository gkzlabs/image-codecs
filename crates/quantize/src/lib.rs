//! RGBA8 → indexed palette quantization (`exoquant` 0.2, MIT).
//!
//! `quantize_rgba_native` builds a palette (RGBA entries, at most `max_colors`)
//! and one palette index per pixel. Quantization happens in a 4-channel colour
//! space, so alpha is quantized too: fully transparent pixels land on a palette
//! entry with `a == 0`, and semi-transparent colours get entries with
//! intermediate alpha values (written as `tRNS` by the indexed PNG encoder).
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

use exoquant::ditherer::{self, Ditherer};
use exoquant::optimizer;
use exoquant::{convert_to_indexed, Color};
use image_codecs_common::{validate_rgba, CodecError};
use wasm_bindgen::prelude::*;

/// Dither ids accepted by `quantize_rgba` (the JS wrapper maps names to these).
pub const DITHER_NONE: u8 = 0;
/// 2x2 ordered (Bayer) dither — compresses better than Floyd–Steinberg.
pub const DITHER_ORDERED: u8 = 1;
/// Floyd–Steinberg error diffusion (exoquant's reduced-bleeding variant).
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

fn run_quantizer<D: Ditherer>(
    pixels: &[Color],
    width: usize,
    colors: usize,
    ditherer: &D,
) -> (Vec<Color>, Vec<u8>) {
    convert_to_indexed(pixels, width, colors, &optimizer::KMeans, ditherer)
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

/// If the image already uses at most `colors` distinct RGBA values there is
/// nothing to lose: build the palette directly, without quantization error.
/// (Flat graphics, screenshots and pixel art stay pixel-exact.)
fn exact_palette(rgba: &[u8], colors: usize) -> Option<(Vec<Color>, Vec<u8>)> {
    use std::collections::HashMap;
    let mut map: HashMap<u32, u8> = HashMap::with_capacity(colors.min(256) + 1);
    let mut palette: Vec<Color> = Vec::new();
    let mut indices = Vec::with_capacity(rgba.len() / 4);
    for px in rgba.chunks_exact(4) {
        let key = u32::from_be_bytes([px[0], px[1], px[2], px[3]]);
        let idx = match map.get(&key) {
            Some(&i) => i,
            None => {
                if palette.len() >= colors {
                    return None;
                }
                let i = palette.len() as u8;
                map.insert(key, i);
                palette.push(Color::new(px[0], px[1], px[2], px[3]));
                i
            }
        };
        indices.push(idx);
    }
    Some((palette, indices))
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
    let (mut palette, indices) = match exact_palette(rgba, colors) {
        // already a palette image — lossless, no K-Means needed
        Some((palette, indices)) => (palette, indices),
        None => {
            let pixels: Vec<Color> = rgba
                .chunks_exact(4)
                .map(|px| Color::new(px[0], px[1], px[2], px[3]))
                .collect();

            let (palette, indices) = match dither {
                DITHER_NONE => run_quantizer(&pixels, width as usize, colors, &ditherer::None),
                DITHER_ORDERED => {
                    run_quantizer(&pixels, width as usize, colors, &ditherer::Ordered)
                }
                _ => run_quantizer(
                    &pixels,
                    width as usize,
                    colors,
                    &ditherer::FloydSteinberg::new(),
                ),
            };
            compact_palette(&palette, &indices)
        }
    };
    // K-Means centroids of a fully opaque image can land one step below 255 in
    // the alpha axis (the colours are gamma-converted to float and back). Snap
    // them so an opaque image never gets a stray tRNS chunk.
    if !rgba.chunks_exact(4).any(|px| px[3] != 255) {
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
}
