//! JPEG encoder — `jpeg-encoder` (MIT/Apache-2.0) on top of `image-codecs-common`.

use image_codecs_common::{
    estimate_jpeg, guard_dimensions, guard_memory_budget, validate_rgba, CodecError,
};
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use wasm_bindgen::prelude::*;

/// Guard called from JS *before* the pixel buffer crosses into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    image_codecs_common::validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

/// Pre-flight limits: per-side cap + estimated peak WASM memory
/// (`px * 16 + 4 MiB`). Runs before any allocation.
fn guard_encode_limits(
    width: u32,
    height: u32,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<(), String> {
    guard_dimensions(width, height, max_pixels, max_dimension)?;
    let px = (width as u64) * (height as u64);
    guard_memory_budget(estimate_jpeg(px), max_memory_bytes)
}

/// Encode RGBA8 pixels to JPEG.
///
/// * `quality` — 1..=100 (clamped)
/// * `progressive` — progressive scan
/// * `chroma_444` — `true` keeps full 4:4:4 chroma, `false` uses 4:2:0
/// * `max_pixels` — `0` means the default guard of 50_000_000 pixels
pub fn encode_jpeg_native(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    progressive: bool,
    chroma_444: bool,
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    validate_rgba(rgba, width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;

    if width > u16::MAX as u32 || height > u16::MAX as u32 {
        return Err(format!(
            "{}: JPEG dimensions must fit in u16 (max 65535), got {width}x{height}",
            CodecError::UnsupportedOption.code()
        ));
    }

    let quality = quality.clamp(1, 100);
    let mut out: Vec<u8> = Vec::new();
    let mut encoder = Encoder::new(&mut out, quality);
    encoder.set_progressive(progressive);
    encoder.set_sampling_factor(if chroma_444 {
        SamplingFactor::R_4_4_4
    } else {
        SamplingFactor::R_4_2_0
    });
    encoder.set_optimized_huffman_tables(true);

    encoder
        .encode(rgba, width as u16, height as u16, ColorType::Rgba)
        .map_err(|e| format!("{}: {e}", CodecError::EncodeFailed.code()))?;

    Ok(out)
}

/// WASM entry point. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn encode_jpeg(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    progressive: bool,
    chroma_444: bool,
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    guard_encode_limits(width, height, max_pixels, max_dimension, max_memory_bytes)
        .map_err(|e| JsValue::from_str(&e))?;
    encode_jpeg_native(
        rgba,
        width,
        height,
        quality,
        progressive,
        chroma_444,
        max_pixels,
    )
    .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::DEFAULT_MAX_PIXELS;

    fn sample(width: u32, height: u32) -> Vec<u8> {
        let mut buf = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                buf.extend_from_slice(&[(x * 7) as u8, (y * 5) as u8, ((x + y) * 3) as u8, 255]);
            }
        }
        buf
    }

    #[test]
    fn encodes_baseline_jpeg() {
        let rgba = sample(24, 16);
        let out = encode_jpeg_native(&rgba, 24, 16, 80, false, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(&out[..3], &[0xFF, 0xD8, 0xFF], "missing SOI/SOF marker");
        assert_eq!(&out[out.len() - 2..], &[0xFF, 0xD9], "missing EOI");
    }

    #[test]
    fn encodes_progressive_444() {
        let rgba = sample(24, 16);
        let out = encode_jpeg_native(&rgba, 24, 16, 90, true, true, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(&out[..3], &[0xFF, 0xD8, 0xFF]);
        // progressive frame marker SOF2 (0xFFC2)
        assert!(
            out.windows(2).any(|w| w == [0xFF, 0xC2]),
            "expected SOF2 progressive marker"
        );
    }

    #[test]
    fn rejects_bad_buffer_length() {
        let err = encode_jpeg_native(&vec![0u8; 12], 4, 4, 80, false, false, DEFAULT_MAX_PIXELS)
            .unwrap_err();
        assert!(err.starts_with("BUFFER_LENGTH_MISMATCH"), "{err}");
    }

    #[test]
    fn rejects_too_many_pixels() {
        let err = encode_jpeg_native(&[], 10_000, 10_000, 80, false, false, DEFAULT_MAX_PIXELS)
            .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        let err = encode_jpeg_native(&[], 0, 10, 80, false, false, DEFAULT_MAX_PIXELS).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS"), "{err}");
        // u32::MAX * u32::MAX must not wrap around to a small pixel count
        let err = encode_jpeg_native(
            &[],
            u32::MAX,
            u32::MAX,
            80,
            false,
            false,
            DEFAULT_MAX_PIXELS,
        )
        .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    #[test]
    fn clamps_quality() {
        let rgba = sample(8, 8);
        let out = encode_jpeg_native(&rgba, 8, 8, 0, false, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(&out[..2], &[0xFF, 0xD8]);
        let out = encode_jpeg_native(&rgba, 8, 8, 255, false, false, DEFAULT_MAX_PIXELS).unwrap();
        assert_eq!(&out[..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn guard_rejects_dimension_cap_and_memory_budget() {
        let dim = guard_encode_limits(70_000, 1, DEFAULT_MAX_PIXELS, 0, 0).unwrap_err();
        assert!(dim.starts_with("INVALID_DIMENSIONS: "), "{dim}");
        let mem = guard_encode_limits(6000, 6000, 50_000_000, 0, 16 * 1024 * 1024).unwrap_err();
        assert!(mem.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{mem}");
        assert!(guard_encode_limits(1920, 1080, 50_000_000, 0, 0).is_ok());
    }
}
