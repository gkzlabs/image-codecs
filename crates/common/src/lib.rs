//! Shared validation for the `@gkzlabs/image-codecs` WASM crates.

/// Default upper bound on the number of pixels a single operation may touch.
pub const DEFAULT_MAX_PIXELS: u32 = 50_000_000;
/// Default upper bound on width or height (pixels per side).
pub const DEFAULT_MAX_DIMENSION: u32 = 65_535;
/// Default peak WASM linear-memory budget per operation (256 MiB).
pub const DEFAULT_MAX_MEMORY_BYTES: u32 = 256 * 1024 * 1024;
/// One mebibyte in bytes (used by the peak-memory estimates below).
pub const MIB: u64 = 1024 * 1024;

/// Errors shared by every codec. Mapped to JS `CodecError.code` in TypeScript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodecError {
    /// Width or height is zero.
    InvalidDimensions,
    /// `width * height` exceeds `max_pixels`.
    TooManyPixels,
    /// `rgba.len()` does not equal `width * height * 4`.
    BufferLengthMismatch,
    /// The requested operation or option combination is not supported.
    UnsupportedOption,
    /// The underlying encoder failed.
    EncodeFailed,
    /// The input could not be decoded (e.g. malformed SVG / ICC profile).
    DecodeFailed,
    /// Estimated peak WASM memory exceeds `maxMemoryBytes`.
    MemoryBudgetExceeded,
}

impl CodecError {
    /// Stable machine-readable code (mirrors `CodecErrorCode` in `src/types.ts`).
    pub fn code(self) -> &'static str {
        match self {
            CodecError::InvalidDimensions => "INVALID_DIMENSIONS",
            CodecError::TooManyPixels => "TOO_MANY_PIXELS",
            CodecError::BufferLengthMismatch => "BUFFER_LENGTH_MISMATCH",
            CodecError::UnsupportedOption => "UNSUPPORTED_OPTION",
            CodecError::EncodeFailed => "ENCODE_FAILED",
            CodecError::DecodeFailed => "DECODE_FAILED",
            CodecError::MemoryBudgetExceeded => "MEMORY_BUDGET_EXCEEDED",
        }
    }

    /// Human readable message used when surfaced to JavaScript.
    pub fn message(self, width: u32, height: u32, max_pixels: u32) -> String {
        match self {
            CodecError::InvalidDimensions => {
                format!("width and height must be greater than zero (got {width}x{height})")
            }
            CodecError::TooManyPixels => {
                format!("{width}x{height} exceeds maxPixels of {max_pixels} pixels")
            }
            CodecError::BufferLengthMismatch => {
                format!(
                    "rgba length must equal width * height * 4 ({width}x{height} = {} bytes)",
                    (width as u64) * (height as u64) * 4
                )
            }
            CodecError::UnsupportedOption => "unsupported option value".to_string(),
            CodecError::EncodeFailed => "encoder failed".to_string(),
            CodecError::DecodeFailed => "decoder failed".to_string(),
            CodecError::MemoryBudgetExceeded => {
                "estimated peak WASM memory exceeds maxMemoryBytes".to_string()
            }
        }
    }

    /// `"CODE: message"` — parsed back into a `CodecError` by the JS wrapper.
    pub fn to_wire(self, width: u32, height: u32, max_pixels: u32) -> String {
        format!(
            "{}: {}",
            self.code(),
            self.message(width, height, max_pixels)
        )
    }
}

/// Validate dimensions only. Cheap, allocation-free; call before copying pixels
/// into WASM memory so an oversized image never costs a single byte of heap.
pub fn validate_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), CodecError> {
    if width == 0 || height == 0 {
        return Err(CodecError::InvalidDimensions);
    }
    let max = if max_pixels == 0 {
        DEFAULT_MAX_PIXELS
    } else {
        max_pixels
    };
    let pixels = (width as u64) * (height as u64);
    if pixels > max as u64 {
        return Err(CodecError::TooManyPixels);
    }
    Ok(())
}

/// Validate an RGBA8 buffer against its declared dimensions.
pub fn validate_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_pixels: u32,
) -> Result<(), CodecError> {
    validate_dimensions(width, height, max_pixels)?;
    let expected = (width as u64) * (height as u64) * 4;
    if rgba.len() as u64 != expected {
        return Err(CodecError::BufferLengthMismatch);
    }
    Ok(())
}

/// `0` means the default (matches the Rust `validate_*` convention).
pub fn resolved_max_pixels(max_pixels: u32) -> u64 {
    if max_pixels == 0 {
        DEFAULT_MAX_PIXELS as u64
    } else {
        max_pixels as u64
    }
}

/// `0` means [`DEFAULT_MAX_MEMORY_BYTES`].
pub fn resolved_max_memory_bytes(max_memory_bytes: u32) -> u64 {
    if max_memory_bytes == 0 {
        DEFAULT_MAX_MEMORY_BYTES as u64
    } else {
        max_memory_bytes as u64
    }
}

/// Validate width/height against the per-side cap, then the pixel cap.
/// Returns a `"CODE: message"` wire string on failure (checked before any
/// allocation, so an over-limit frame never touches the allocator).
pub fn guard_dimensions(
    width: u32,
    height: u32,
    max_pixels: u32,
    max_dimension: u32,
) -> Result<(), String> {
    // Pixel-count guard first (preserves TOO_MANY_PIXELS for huge areas), then
    // the per-side cap so extreme aspect strips cannot reach allocations.
    validate_dimensions(width, height, max_pixels)
        .map_err(|e| e.to_wire(width, height, max_pixels))?;
    let max_dim = if max_dimension == 0 {
        DEFAULT_MAX_DIMENSION
    } else {
        max_dimension
    };
    let code = CodecError::InvalidDimensions.code();
    if width > max_dim {
        return Err(format!(
            "{code}: width {width} exceeds maxDimension of {max_dim} pixels"
        ));
    }
    if height > max_dim {
        return Err(format!(
            "{code}: height {height} exceeds maxDimension of {max_dim} pixels"
        ));
    }
    Ok(())
}

/// Validate an RGBA8 buffer with both dimension and pixel limits (wire error).
pub fn guard_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_pixels: u32,
    max_dimension: u32,
) -> Result<(), String> {
    guard_dimensions(width, height, max_pixels, max_dimension)?;
    let expected = (width as u64) * (height as u64) * 4;
    if rgba.len() as u64 != expected {
        return Err(CodecError::BufferLengthMismatch.to_wire(width, height, max_pixels));
    }
    Ok(())
}

/// Compare an estimated peak-WASM-memory figure against `maxMemoryBytes`
/// (`0` = default 256 MiB). Returns `MEMORY_BUDGET_EXCEEDED: ...` on overrun.
pub fn guard_memory_budget(estimated_bytes: u64, max_memory_bytes: u32) -> Result<(), String> {
    let limit = resolved_max_memory_bytes(max_memory_bytes);
    if estimated_bytes > limit {
        return Err(format!(
            "{}: estimated peak WASM memory of {estimated_bytes} bytes exceeds maxMemoryBytes of {limit} bytes",
            CodecError::MemoryBudgetExceeded.code()
        ));
    }
    Ok(())
}

// --- Peak WASM memory estimates (calibrated against BENCHMARKS.md @1080p) ---

/// AVIF (`rav1e`): `px * 40 + 16 MiB`.
pub fn estimate_avif(px: u64) -> u64 {
    px.saturating_mul(40).saturating_add(16 * MIB)
}

/// PNG: `px * 16 + 4 MiB` for streaming levels 0..=1, `px * 76 + 16 MiB` for
/// zopfli levels 2..=6 (both filters + deflate state).
pub fn estimate_png(px: u64, zopfli: bool) -> u64 {
    if zopfli {
        px.saturating_mul(76).saturating_add(16 * MIB)
    } else {
        px.saturating_mul(16).saturating_add(4 * MIB)
    }
}

/// PNG indexed / palette output: `px * 16 + 4 MiB`.
pub fn estimate_png_indexed(px: u64) -> u64 {
    px.saturating_mul(16).saturating_add(4 * MIB)
}

/// Resize: `(src_px + dst_px) * 8 + 4 MiB` (sRGB) or `* 16 + tap_bytes + 4 MiB`
/// (linear light, where `tap_bytes` is the CSR tap-table estimate).
pub fn estimate_resize(src_px: u64, dst_px: u64, linear_light: bool, tap_bytes: u64) -> u64 {
    let per = if linear_light { 16 } else { 8 };
    src_px
        .saturating_add(dst_px)
        .saturating_mul(per)
        .saturating_add(tap_bytes)
        .saturating_add(4 * MIB)
}

/// Ops: Gaussian blur / sharpen plane: `px * 28 + 4 MiB`.
pub fn estimate_ops_blur(px: u64) -> u64 {
    px.saturating_mul(28).saturating_add(4 * MIB)
}

/// Ops: simple pixel copies (crop / trim / rotate / flip / grayscale):
/// `px * 16 + 4 MiB`.
pub fn estimate_ops_simple(px: u64) -> u64 {
    px.saturating_mul(16).saturating_add(4 * MIB)
}

/// Ops: composite (base + overlay copies): `(base_px + overlay_px) * 16 + 4 MiB`.
pub fn estimate_ops_composite(base_px: u64, overlay_px: u64) -> u64 {
    base_px
        .saturating_add(overlay_px)
        .saturating_mul(16)
        .saturating_add(4 * MIB)
}

/// Ops: ICC conversion: `px * 20 + 4 MiB` (includes transform LUT scratch).
pub fn estimate_ops_icc(px: u64) -> u64 {
    px.saturating_mul(20).saturating_add(4 * MIB)
}

/// Quantize: `px * 10 + 4 MiB`.
pub fn estimate_quantize(px: u64) -> u64 {
    px.saturating_mul(10).saturating_add(4 * MIB)
}

/// JPEG: `px * 16 + 4 MiB`.
pub fn estimate_jpeg(px: u64) -> u64 {
    px.saturating_mul(16).saturating_add(4 * MIB)
}

/// SVG rasterize: `dst_px * 10 + 4 MiB`.
pub fn estimate_svg(dst_px: u64) -> u64 {
    dst_px.saturating_mul(10).saturating_add(4 * MIB)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_valid_buffer() {
        let buf = vec![0u8; 4 * 3 * 2];
        assert_eq!(validate_rgba(&buf, 3, 2, DEFAULT_MAX_PIXELS), Ok(()));
    }

    #[test]
    fn rejects_zero_dimensions() {
        assert_eq!(
            validate_rgba(&[], 0, 10, DEFAULT_MAX_PIXELS),
            Err(CodecError::InvalidDimensions)
        );
        assert_eq!(
            validate_rgba(&[], 10, 0, DEFAULT_MAX_PIXELS),
            Err(CodecError::InvalidDimensions)
        );
    }

    #[test]
    fn rejects_short_and_long_buffers() {
        assert_eq!(
            validate_rgba(&vec![0u8; 23], 3, 2, DEFAULT_MAX_PIXELS),
            Err(CodecError::BufferLengthMismatch)
        );
        assert_eq!(
            validate_rgba(&vec![0u8; 25], 3, 2, DEFAULT_MAX_PIXELS),
            Err(CodecError::BufferLengthMismatch)
        );
    }

    #[test]
    fn enforces_max_pixels_before_allocation() {
        // 10000x10000 = 100M pixels > default 50M
        assert_eq!(
            validate_dimensions(10_000, 10_000, 0),
            Err(CodecError::TooManyPixels)
        );
        assert_eq!(
            validate_dimensions(10_000, 10_000, DEFAULT_MAX_PIXELS),
            Err(CodecError::TooManyPixels)
        );
        // 5000x10000 = exactly 50M -> allowed
        assert_eq!(
            validate_dimensions(5000, 10_000, DEFAULT_MAX_PIXELS),
            Ok(())
        );
        // custom lower guard
        assert_eq!(
            validate_dimensions(100, 100, 9_999),
            Err(CodecError::TooManyPixels)
        );
        assert_eq!(validate_dimensions(100, 100, 10_000), Ok(()));
    }

    #[test]
    fn does_not_overflow_on_huge_dimensions() {
        assert_eq!(
            validate_dimensions(u32::MAX, u32::MAX, DEFAULT_MAX_PIXELS),
            Err(CodecError::TooManyPixels)
        );
    }

    #[test]
    fn dimension_cap_rejects_wide_strips_before_pixel_count() {
        let err = guard_dimensions(100_000, 1, DEFAULT_MAX_PIXELS, 0).unwrap_err();
        assert!(err.starts_with("INVALID_DIMENSIONS: "), "{err}");
        assert!(err.contains("exceeds maxDimension of 65535"), "{err}");
        let err = guard_dimensions(1, 70_000, 0, 0).unwrap_err();
        assert!(err.contains("height 70000 exceeds maxDimension"), "{err}");
        assert!(guard_dimensions(65_535, 1, DEFAULT_MAX_PIXELS, 0).is_ok());
        // explicit override allows the same strip
        assert!(guard_dimensions(100_000, 1, DEFAULT_MAX_PIXELS, 200_000).is_ok());
        // pixel count still enforced afterwards
        assert!(guard_dimensions(10_000, 10_000, 0, 0).is_err());
        assert!(guard_dimensions(0, 5, 0, 0).is_err());
    }

    #[test]
    fn memory_budget_guard_boundaries_and_estimates() {
        // 12M px zopfli: 12M * 76 + 16 MiB ≈ 929 MB > 256 MiB default
        let est = estimate_png(12_000_000, true);
        assert!(est > DEFAULT_MAX_MEMORY_BYTES as u64);
        let err = guard_memory_budget(est, 0).unwrap_err();
        assert!(err.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{err}");
        // 1080p stays inside every default estimate
        let px = 1920 * 1080;
        for est in [
            estimate_avif(px),
            estimate_png(px, true),
            estimate_png(px, false),
            estimate_png_indexed(px),
            estimate_resize(px, px / 4, false, 0),
            estimate_resize(px, px / 4, true, 64 * 1024),
            estimate_ops_blur(px),
            estimate_ops_simple(px),
            estimate_ops_composite(px, px),
            estimate_ops_icc(px),
            estimate_quantize(px),
            estimate_jpeg(px),
            estimate_svg(px),
        ] {
            assert!(est <= DEFAULT_MAX_MEMORY_BYTES as u64, "estimate {est}");
            assert!(guard_memory_budget(est, 0).is_ok());
        }
        // explicit low budget trips
        assert!(guard_memory_budget(5_000, 4_096).is_err());
        assert!(guard_memory_budget(4_096, 4_096).is_ok());
        assert_eq!(
            resolved_max_memory_bytes(0),
            DEFAULT_MAX_MEMORY_BYTES as u64
        );
        assert_eq!(resolved_max_pixels(0), DEFAULT_MAX_PIXELS as u64);
    }

    #[test]
    fn wire_format_starts_with_code() {
        let w = CodecError::TooManyPixels.to_wire(10_000, 10_000, DEFAULT_MAX_PIXELS);
        assert!(w.starts_with("TOO_MANY_PIXELS: "), "{w}");
    }
}
