//! AVIF encoder — `ravif` (pure Rust AV1 encoder) on top of `image-codecs-common`.
//!
//! Raw export surface (used through the wasm-bindgen glue from `src/avif.ts`):
//! * `check_dimensions(width, height, max_pixels)` — guard before any pixel copy
//! * `encode_avif(rgba, width, height, quality, speed, max_pixels)` — RGBA8 → AVIF bytes

use image_codecs_common::{validate_rgba, CodecError};
use ravif::{BitDepth, Encoder, Img};
use rgb::FromSlice;
use wasm_bindgen::prelude::*;

/// Guard called from JS *before* the pixel buffer crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

/// Encode RGBA8 pixels to AVIF.
///
/// * `quality` — 1..=100 (clamped)
/// * `speed` — 1 (slowest, smallest) ..= 10 (fastest), clamped
/// * `max_pixels` — `0` means the default guard of 50_000_000 pixels
pub fn encode_avif_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    speed: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;

    let quality = quality.clamp(1, 100) as f32;
    let speed = speed.clamp(1, 10);

    // `Img::new(&[RGBA8], width, height)` — zero copy view over the RGBA buffer.
    let pixels = rgba.as_rgba();
    let img = Img::new(pixels, width as usize, height as usize);

    let encoded = Encoder::new()
        .with_quality(quality)
        .with_speed(speed)
        .with_bit_depth(BitDepth::Eight)
        .encode_rgba(img)
        .map_err(|e| format!("{}: {e}", CodecError::EncodeFailed.code()))?;

    Ok(encoded.avif_file)
}

/// WASM entry point. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
pub fn encode_avif(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    speed: u8,
    max_pixels: u32,
) -> Result<Vec<u8>, JsValue> {
    encode_avif_native(rgba, width, height, quality, speed, max_pixels)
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
                buf.push((x * 255 / width.max(1)) as u8);
                buf.push((y * 255 / height.max(1)) as u8);
                buf.push(((x + y) % 256) as u8);
                buf.push(255);
            }
        }
        buf
    }

    #[test]
    fn encodes_valid_avif() {
        let rgba = gradient(16, 16);
        let out = encode_avif_native(&rgba, 16, 16, 60, 9, DEFAULT_MAX_PIXELS).expect("encode");
        assert!(out.len() > 32, "avif too small: {}", out.len());
        // ftyp box: 4-byte size, "ftyp", major brand "avif"
        assert_eq!(&out[4..8], b"ftyp");
        assert!(out.windows(4).any(|w| w == b"avif"), "missing avif brand");
    }

    #[test]
    fn encodes_alpha() {
        let mut rgba = gradient(16, 16);
        for px in rgba.chunks_exact_mut(4) {
            px[3] = 128;
        }
        let out = encode_avif_native(&rgba, 16, 16, 50, 9, DEFAULT_MAX_PIXELS).expect("encode");
        assert_eq!(&out[4..8], b"ftyp");
    }

    #[test]
    fn rejects_bad_buffer_length() {
        let err = encode_avif_native(&[0u8; 10], 16, 16, 60, 9, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
    }

    #[test]
    fn rejects_too_many_pixels() {
        let err = encode_avif_native(&[], 10_000, 10_000, 60, 9, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        let err = encode_avif_native(&[], 0, 10, 60, 9, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
        // u32::MAX * u32::MAX must not wrap around to a small pixel count
        let err =
            encode_avif_native(&[], u32::MAX, u32::MAX, 60, 9, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    #[test]
    fn clamps_quality_and_speed() {
        let rgba = gradient(8, 8);
        // quality 0 and speed 0 must not panic
        let out = encode_avif_native(&rgba, 8, 8, 0, 0, DEFAULT_MAX_PIXELS).expect("encode");
        assert_eq!(&out[4..8], b"ftyp");
    }
}
