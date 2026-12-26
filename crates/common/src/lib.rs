//! Shared validation for the `@gkzlabs/image-codecs` WASM crates.

/// Default upper bound on the number of pixels a single operation may touch.
pub const DEFAULT_MAX_PIXELS: u32 = 50_000_000;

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
    fn wire_format_starts_with_code() {
        let w = CodecError::TooManyPixels.to_wire(10_000, 10_000, DEFAULT_MAX_PIXELS);
        assert!(w.starts_with("TOO_MANY_PIXELS: "), "{w}");
    }
}
