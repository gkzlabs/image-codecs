//! SVG → RGBA8 rasterizer for `@gkzlabs/image-codecs/svg`.
//!
//! `resvg` 0.51 (`usvg` parser + `tiny-skia` raster) with default features off:
//! paths, basic shapes, gradients, patterns, clip paths, masks and filters are
//! rendered; text and embedded raster images are ignored (no font database /
//! image decoders are compiled in).
//!
//! # Output layout
//!
//! `u32 LE output_width | u32 LE output_height | RGBA8 pixels` (straight
//! alpha, row-major). Fit modes:
//!
//! * `0` original — the SVG's own size (rounded), requested dims ignored
//! * `1` contain — scale to fit inside `width × height`, centred, letterboxed
//! * `2` stretch — exact `width × height`, non-uniform scale
//! * `3` cover — scale to cover `width × height`, centred, cropped
//!
//! A requested dimension of `0` means "unspecified": contain/stretch/cover then
//! derive the missing side from the SVG aspect ratio (both 0 → original size).
//! `background` is empty (transparent) or 4 RGBA bytes painted under the SVG.

use image_codecs_common::{
    estimate_svg, guard_dimensions, guard_memory_budget, validate_dimensions, CodecError,
    DEFAULT_MAX_DIMENSION, DEFAULT_MAX_MEMORY_BYTES,
};
use resvg::{tiny_skia, usvg};
use wasm_bindgen::prelude::*;

pub const FIT_ORIGINAL: u8 = 0;
pub const FIT_CONTAIN: u8 = 1;
pub const FIT_STRETCH: u8 = 2;
pub const FIT_COVER: u8 = 3;

/// Guard called from JS *before* the SVG bytes cross into WASM memory.
#[wasm_bindgen]
pub fn check_dimensions(width: u32, height: u32, max_pixels: u32) -> Result<(), JsValue> {
    validate_dimensions(width, height, max_pixels)
        .map_err(|e: CodecError| JsValue::from_str(&e.to_wire(width, height, max_pixels)))
}

fn wire(code: CodecError, msg: impl AsRef<str>) -> String {
    format!("{}: {}", code.code(), msg.as_ref())
}

/// Float pixels → at least 1 (saturating for huge / non-finite values so the
/// `maxPixels` guard rejects them instead of wrapping).
fn round_px(v: f32) -> u32 {
    if !v.is_finite() || v <= 1.0 {
        return 1;
    }
    (v.round().min(u32::MAX as f32)) as u32
}

struct Placement {
    out_w: u32,
    out_h: u32,
    scale_x: f32,
    scale_y: f32,
    tx: f32,
    ty: f32,
}

fn resolve_placement(iw: f32, ih: f32, req_w: u32, req_h: u32, fit: u8) -> Placement {
    let uniform = |s: f32, cw: u32, ch: u32| Placement {
        out_w: cw,
        out_h: ch,
        scale_x: s,
        scale_y: s,
        tx: (cw as f32 - iw * s) * 0.5,
        ty: (ch as f32 - ih * s) * 0.5,
    };
    match fit {
        FIT_ORIGINAL => Placement {
            out_w: round_px(iw),
            out_h: round_px(ih),
            scale_x: 1.0,
            scale_y: 1.0,
            tx: 0.0,
            ty: 0.0,
        },
        FIT_STRETCH if req_w > 0 && req_h > 0 => Placement {
            out_w: req_w,
            out_h: req_h,
            scale_x: req_w as f32 / iw,
            scale_y: req_h as f32 / ih,
            tx: 0.0,
            ty: 0.0,
        },
        FIT_COVER if req_w > 0 && req_h > 0 => {
            let s = (req_w as f32 / iw).max(req_h as f32 / ih);
            uniform(s, req_w, req_h)
        }
        // contain — and stretch/cover without both dimensions
        _ => match (req_w > 0, req_h > 0) {
            (true, true) => {
                let s = (req_w as f32 / iw).min(req_h as f32 / ih);
                uniform(s, req_w, req_h)
            }
            (true, false) => {
                let s = req_w as f32 / iw;
                uniform(s, req_w, round_px(ih * s))
            }
            (false, true) => {
                let s = req_h as f32 / ih;
                uniform(s, round_px(iw * s), req_h)
            }
            (false, false) => Placement {
                out_w: round_px(iw),
                out_h: round_px(ih),
                scale_x: 1.0,
                scale_y: 1.0,
                tx: 0.0,
                ty: 0.0,
            },
        },
    }
}

/// Rasterize SVG bytes to straight RGBA8.
///
/// Returns the packed `out_w | out_h | pixels` buffer described above.
pub fn rasterize_svg_native(
    svg: &[u8],
    req_w: u32,
    req_h: u32,
    fit: u8,
    background: &[u8],
    max_pixels: u32,
) -> Result<Vec<u8>, String> {
    rasterize_svg_impl(
        svg,
        req_w,
        req_h,
        fit,
        background,
        max_pixels,
        DEFAULT_MAX_DIMENSION,
        DEFAULT_MAX_MEMORY_BYTES,
    )
}

#[allow(clippy::too_many_arguments)]
fn rasterize_svg_impl(
    svg: &[u8],
    req_w: u32,
    req_h: u32,
    fit: u8,
    background: &[u8],
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, String> {
    if svg.is_empty() {
        return Err(wire(CodecError::DecodeFailed, "SVG input is empty"));
    }
    if fit > FIT_COVER {
        return Err(wire(
            CodecError::UnsupportedOption,
            format!("fit mode id must be 0..=3, got {fit}"),
        ));
    }
    if !background.is_empty() && background.len() != 4 {
        return Err(wire(
            CodecError::UnsupportedOption,
            format!(
                "background must be 0 or 4 bytes (RGBA), got {}",
                background.len()
            ),
        ));
    }

    let opt = usvg::Options::default();
    let resolvers = usvg::Resolvers::default();
    let tree = usvg::Tree::from_data(svg, &opt, &resolvers)
        .map_err(|e| wire(CodecError::DecodeFailed, format!("invalid SVG: {e}")))?;

    let size = tree.size();
    let (iw, ih) = (size.width(), size.height());
    if !iw.is_finite() || !ih.is_finite() || iw <= 0.0 || ih <= 0.0 {
        return Err(wire(
            CodecError::DecodeFailed,
            format!("SVG has no usable intrinsic size ({iw}×{ih})"),
        ));
    }

    let p = resolve_placement(iw, ih, req_w, req_h, fit);
    guard_dimensions(p.out_w, p.out_h, max_pixels, max_dimension)?;
    guard_memory_budget(
        estimate_svg((p.out_w as u64) * (p.out_h as u64)),
        max_memory_bytes,
    )?;

    let (out_w, out_h) = (p.out_w, p.out_h);
    let bytes = (out_w as u64) * (out_h as u64) * 4;
    let mut pixmap = tiny_skia::Pixmap::new(out_w, out_h).ok_or_else(|| {
        wire(
            CodecError::EncodeFailed,
            format!("cannot allocate {out_w}×{out_h} pixmap"),
        )
    })?;

    if background.len() == 4 {
        let color = tiny_skia::Color::from_rgba8(
            background[0],
            background[1],
            background[2],
            background[3],
        );
        pixmap.fill(color);
    }

    let transform = tiny_skia::Transform::from_row(p.scale_x, 0.0, 0.0, p.scale_y, p.tx, p.ty);
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    let mut out = Vec::with_capacity(8 + bytes as usize);
    out.extend_from_slice(&out_w.to_le_bytes());
    out.extend_from_slice(&out_h.to_le_bytes());
    for px in pixmap.pixels() {
        let c = px.demultiply();
        out.extend_from_slice(&[c.red(), c.green(), c.blue(), c.alpha()]);
    }
    Ok(out)
}

/// WASM entry point. Errors are `"CODE: message"` strings.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn rasterize_svg(
    svg: &[u8],
    width: u32,
    height: u32,
    fit: u8,
    background: &[u8],
    max_pixels: u32,
    max_dimension: u32,
    max_memory_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    rasterize_svg_impl(
        svg,
        width,
        height,
        fit,
        background,
        max_pixels,
        max_dimension,
        max_memory_bytes,
    )
    .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image_codecs_common::{DEFAULT_MAX_PIXELS, DEFAULT_MAX_PIXELS as MAX};

    fn parse(packed: &[u8]) -> (u32, u32, &[u8]) {
        let w = u32::from_le_bytes(packed[0..4].try_into().unwrap());
        let h = u32::from_le_bytes(packed[4..8].try_into().unwrap());
        let px = &packed[8..];
        assert_eq!(px.len(), (w as usize) * (h as usize) * 4);
        (w, h, px)
    }

    fn pixel(px: &[u8], w: u32, x: u32, y: u32) -> [u8; 4] {
        let o = ((y * w + x) * 4) as usize;
        [px[o], px[o + 1], px[o + 2], px[o + 3]]
    }

    const RED_RECT: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" viewBox="0 0 20 10"><rect width="20" height="10" fill="#ff0000"/></svg>"##;

    #[test]
    fn renders_original_size() {
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (20, 10));
        for y in 0..h {
            for x in 0..w {
                assert_eq!(pixel(px, w, x, y), [255, 0, 0, 255]);
            }
        }
    }

    #[test]
    fn contain_letterboxes_and_centres() {
        // 20x10 content into a 10x10 box → 10x5 centred: rows 2..7, transparent elsewhere
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 10, 10, FIT_CONTAIN, &[], MAX).unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (10, 10));
        assert_eq!(
            pixel(px, w, 5, 0),
            [0, 0, 0, 0],
            "letterbox top is transparent"
        );
        assert_eq!(
            pixel(px, w, 5, 9),
            [0, 0, 0, 0],
            "letterbox bottom is transparent"
        );
        assert_eq!(pixel(px, w, 5, 5), [255, 0, 0, 255], "centre is the rect");
        assert_eq!(pixel(px, w, 0, 5), [255, 0, 0, 255]);
        assert_eq!(pixel(px, w, 9, 5), [255, 0, 0, 255]);
    }

    #[test]
    fn stretch_fills_and_cover_crops() {
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 10, 10, FIT_STRETCH, &[], MAX).unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (10, 10));
        assert_eq!(pixel(px, w, 0, 0), [255, 0, 0, 255]);
        assert_eq!(pixel(px, w, 9, 9), [255, 0, 0, 255]);

        // cover: scale = max(10/20, 10/10) = 1 → 20x10 content cropped to the middle 10x10
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 10, 10, FIT_COVER, &[], MAX).unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (10, 10));
        assert_eq!(pixel(px, w, 0, 0), [255, 0, 0, 255]);
        assert_eq!(pixel(px, w, 9, 9), [255, 0, 0, 255]);
    }

    #[test]
    fn one_sided_request_derives_the_other_side() {
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 10, 0, FIT_CONTAIN, &[], MAX).unwrap();
        let (w, h, _) = parse(&packed);
        assert_eq!((w, h), (10, 5)); // 20x10 → 10x5
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 0, 4, FIT_CONTAIN, &[], MAX).unwrap();
        let (w, h, _) = parse(&packed);
        assert_eq!((w, h), (8, 4)); // 20x10 scaled to height 4 → 8x4
                                    // with no dimensions contain falls back to original
        let packed =
            rasterize_svg_native(RED_RECT.as_bytes(), 0, 0, FIT_CONTAIN, &[], MAX).unwrap();
        let (w, h, _) = parse(&packed);
        assert_eq!((w, h), (20, 10));
    }

    #[test]
    fn background_fills_transparent_areas_and_alpha_stays_straight() {
        let transparent: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect x="0" y="0" width="2" height="4" fill="rgba(255,0,0,0.5)"/></svg>"##;
        let packed = rasterize_svg_native(
            transparent.as_bytes(),
            0,
            0,
            FIT_ORIGINAL,
            &[0, 0, 255, 255],
            MAX,
        )
        .unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (4, 4));
        assert_eq!(
            pixel(px, w, 3, 1),
            [0, 0, 255, 255],
            "background where the rect is absent"
        );
        // Semi-transparent red over the opaque blue background → opaque purple.
        assert_eq!(
            pixel(px, w, 1, 1),
            [128, 0, 127, 255],
            "composited over the background"
        );

        // Without a background the alpha stays straight (255,0,0,128 — not premultiplied).
        let packed =
            rasterize_svg_native(transparent.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap();
        let (w, _, px) = parse(&packed);
        assert_eq!(pixel(px, w, 3, 1), [0, 0, 0, 0]);
        let c = pixel(px, w, 1, 1);
        assert_eq!(
            c,
            [255, 0, 0, 128],
            "straight alpha, straight colour (got {c:?})"
        );
    }

    #[test]
    fn renders_curves_and_gradients() {
        let svg: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><defs><linearGradient id="g"><stop offset="0" stop-color="#00ff00"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs><circle cx="16" cy="16" r="14" fill="url(#g)"/></svg>"##;
        let packed = rasterize_svg_native(svg.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap();
        let (w, _, px) = parse(&packed);
        assert_eq!(w, 32);
        let centre = pixel(px, w, 16, 16);
        assert_eq!(centre[3], 255, "centre opaque");
        assert_eq!(
            pixel(px, w, 0, 0)[3],
            0,
            "corner outside the circle is transparent"
        );
    }

    #[test]
    fn rejects_bad_input_and_guards() {
        let err = rasterize_svg_native(b"<svg", 0, 0, FIT_ORIGINAL, &[], MAX).unwrap_err();
        assert!(err.starts_with("DECODE_FAILED"), "{err}");
        let err = rasterize_svg_native(b"", 0, 0, FIT_ORIGINAL, &[], MAX).unwrap_err();
        assert!(err.starts_with("DECODE_FAILED"), "{err}");
        let err = rasterize_svg_native(RED_RECT.as_bytes(), 0, 0, 9, &[], MAX).unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");
        let err = rasterize_svg_native(RED_RECT.as_bytes(), 0, 0, FIT_ORIGINAL, &[1, 2, 3], MAX)
            .unwrap_err();
        assert!(err.starts_with("UNSUPPORTED_OPTION"), "{err}");

        // maxPixels guard on the requested canvas
        let err =
            rasterize_svg_native(RED_RECT.as_bytes(), 100, 100, FIT_CONTAIN, &[], 999).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
        // u32::MAX canvas must not overflow or allocate
        let err = rasterize_svg_native(
            RED_RECT.as_bytes(),
            u32::MAX,
            u32::MAX,
            FIT_CONTAIN,
            &[],
            MAX,
        )
        .unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");

        // intrinsic size itself guarded in original mode
        let huge: &str =
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"></svg>"##;
        let err = rasterize_svg_native(huge.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap_err();
        assert!(err.starts_with("TOO_MANY_PIXELS"), "{err}");
    }

    #[test]
    fn viewbox_size_and_percentage_default_size() {
        // viewBox only → intrinsic size comes from the viewBox
        let svg: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/></svg>"##;
        let packed = rasterize_svg_native(svg.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap();
        let (w, h, px) = parse(&packed);
        assert_eq!((w, h), (10, 10));
        assert_eq!(pixel(px, w, 5, 5), [0, 0, 0, 255]);

        // percentages resolve against the viewBox (50% of 10 → 5)
        let pct: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="50%" height="50%" viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/></svg>"##;
        let packed = rasterize_svg_native(pct.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).unwrap();
        let (w, h, _) = parse(&packed);
        assert_eq!((w, h), (5, 5));
    }

    #[test]
    fn is_deterministic() {
        let svg: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect x="2" y="2" width="10" height="6" fill="#123456"/><circle cx="16" cy="10" r="5" fill="#abcdef" fill-opacity="0.6"/></svg>"##;
        let a = rasterize_svg_native(
            svg.as_bytes(),
            48,
            32,
            FIT_CONTAIN,
            &[1, 2, 3, 255],
            DEFAULT_MAX_PIXELS,
        )
        .unwrap();
        let b = rasterize_svg_native(
            svg.as_bytes(),
            48,
            32,
            FIT_CONTAIN,
            &[1, 2, 3, 255],
            DEFAULT_MAX_PIXELS,
        )
        .unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn guard_rejects_dimension_cap_and_memory_budget() {
        // 100x100 px at a tiny 1 MiB cap: estimate = 10*10_000 + 4 MiB > 1 MiB
        let mem = rasterize_svg_impl(
            RED_RECT.as_bytes(),
            100,
            100,
            FIT_STRETCH,
            &[],
            DEFAULT_MAX_PIXELS,
            0,
            1 * 1024 * 1024,
        )
        .unwrap_err();
        assert!(mem.starts_with("MEMORY_BUDGET_EXCEEDED: "), "{mem}");
        let dim = rasterize_svg_impl(
            RED_RECT.as_bytes(),
            100,
            100,
            FIT_STRETCH,
            &[],
            DEFAULT_MAX_PIXELS,
            50,
            0,
        )
        .unwrap_err();
        assert!(dim.starts_with("INVALID_DIMENSIONS: "), "{dim}");
        assert!(rasterize_svg_native(RED_RECT.as_bytes(), 0, 0, FIT_ORIGINAL, &[], MAX).is_ok());
    }
}
