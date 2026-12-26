//! Pure Rust PNG encoder.
//!
//! Pipeline (all in Rust, no C, no Emscripten):
//! 1. validate RGBA input (+ `max_pixels` guard)
//! 2. lossless color-type reduction (RGBA → RGB / Gray+Alpha / Gray when the
//!    alpha channel is fully opaque or every pixel is neutral gray)
//! 3. adaptive per-row filtering (None / Sub / Up / Avg / Paeth, min-abs heuristic)
//! 4. DEFLATE: `miniz_oxide` for level 0..=1, `zopfli` for level 2..=6
//! 5. assemble PNG: signature + IHDR + sRGB + IDAT + IEND (no ancillary junk is
//!    ever written, which is the `StripChunks::Safe` behaviour of oxipng)

use image_codecs_common::{validate_rgba, CodecError};
use std::num::NonZeroU64;
use wasm_bindgen::prelude::*;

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

fn convert(rgba: &[u8], mode: ColorMode) -> Vec<u8> {
    match mode {
        ColorMode::Rgba => rgba.to_vec(),
        ColorMode::Rgb => {
            let mut out = Vec::with_capacity(rgba.len() / 4 * 3);
            for px in rgba.chunks_exact(4) {
                out.extend_from_slice(&px[..3]);
            }
            out
        }
        ColorMode::Gray => rgba.chunks_exact(4).map(|px| px[0]).collect(),
        ColorMode::GrayAlpha => {
            let mut out = Vec::with_capacity(rgba.len() / 2);
            for px in rgba.chunks_exact(4) {
                out.push(px[0]);
                out.push(px[3]);
            }
            out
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

fn filter_row(kind: u8, cur: &[u8], prev: &[u8], bpp: usize, out: &mut [u8]) {
    for i in 0..cur.len() {
        let x = cur[i] as i32;
        let a = if i >= bpp { cur[i - bpp] as i32 } else { 0 };
        let b = prev[i] as i32;
        let c = if i >= bpp { prev[i - bpp] as i32 } else { 0 };
        let pred = match kind {
            FILTER_SUB => a,
            FILTER_UP => b,
            FILTER_AVG => (a + b) / 2,
            FILTER_PAETH => paeth(a, b, c),
            _ => 0,
        };
        out[i] = (x - pred) as u8;
    }
}

fn score(row: &[u8]) -> u64 {
    row.iter().map(|&b| (b as i8).unsigned_abs() as u64).sum()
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
        let mut best_kind = FILTER_NONE;
        let mut best_score = u64::MAX;
        for kind in [FILTER_NONE, FILTER_SUB, FILTER_UP, FILTER_AVG, FILTER_PAETH] {
            filter_row(kind, cur, &prev, bpp, &mut scratch);
            let s = score(&scratch);
            if s < best_score {
                best_score = s;
                best_kind = kind;
                best.copy_from_slice(&scratch);
            }
        }
        out.push(best_kind);
        out.extend_from_slice(&best);
        prev.copy_from_slice(cur);
    }
    out
}

fn deflate(raw: &[u8], level: u8) -> Result<Vec<u8>, String> {
    match level {
        0 => Ok(miniz_oxide::deflate::compress_to_vec_zlib(raw, 6)),
        1 => Ok(miniz_oxide::deflate::compress_to_vec_zlib(raw, 10)),
        // zopfli iterations ramp: 3, 5, 8, 12, 15
        2 => zopfli_compress(raw, 3),
        3 => zopfli_compress(raw, 5),
        4 => zopfli_compress(raw, 8),
        5 => zopfli_compress(raw, 12),
        _ => zopfli_compress(raw, 15),
    }
}

fn zopfli_compress(raw: &[u8], iterations: u64) -> Result<Vec<u8>, String> {
    let mut opts = zopfli::Options::default();
    opts.iteration_count = NonZeroU64::new(iterations.max(1)).unwrap();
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

/// Encode RGBA8 pixels to PNG.
///
/// * `level` — 0..=6 (clamped). 0..=1 = fast `miniz_oxide`, 2..=6 = `zopfli`
///   with increasing iterations (2 → 3, 6 → 15).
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
    let bpp = mode.channels();
    let raw = build_scanlines(&pixels, width as usize, height as usize, bpp);
    let idat = deflate(&raw, level)?;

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
pub fn encode_png(
    rgba: &[u8],
    width: u32,
    height: u32,
    level: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, JsValue> {
    encode_png_native(rgba, width, height, level, max_pixels).map_err(|e| JsValue::from_str(&e))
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
        let decoder = png::Decoder::new(std::io::Cursor::new(data));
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
}
