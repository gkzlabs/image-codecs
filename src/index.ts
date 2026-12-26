/**
 * `@gkzlabs/image-codecs` — pure Rust + WASM SIMD128 image codecs (AVIF, PNG,
 * JPEG), a high-quality resizer and palette quantization (exoquant). Zero
 * runtime dependencies, tree-shakeable subpath exports, CSP-safe
 * (`'wasm-unsafe-eval'` only).
 *
 * Prefer the subpath imports (`@gkzlabs/image-codecs/avif`, …) when you need a
 * single codec: each subpath only links its own WASM module. This barrel is for
 * apps that want everything in one place.
 */

export {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type AvifEncodeOptions,
  type CodecEncoder,
  type CodecEntry,
  type CodecErrorCode,
  type CodecFormat,
  type CommonOptions,
  type GuardOptions,
  type EncodedImage,
  type ImageDataLike,
  type IndexedPngImage,
  type JpegEncodeOptions,
  type PngCallOptions,
  type PngCodecOptions,
  type PngEncoder,
  type PngEncodeOptions,
  type PngInput,
  type QuantizeDither,
  type QuantizeEncodeOptions,
  type QuantizedImage,
  type RawRgbaImage,
  type ResizeEncoder,
  type ResizeFilter,
  type ResizeOptions,
  type RgbaData,
  type RgbaImageInput,
  type Uint8RgbaImage,
  type WasmLoadOptions,
  type WasmSource,
  type WorkerCodecDescriptor,
  type BlurOptions,
  type CompositeGravity,
  type CompositeOptions,
  type CropOptions,
  type FlipAxis,
  type FlipOptions,
  type IccOptions,
  type OpsDescriptorOptions,
  type OpsOperation,
  type RgbaColor,
  type RotateOptions,
  type SharpenOptions,
  type SvgDescriptorOptions,
  type SvgFit,
  type SvgInput,
  type SvgRasterizeOptions,
  type TrimOptions,
  type TrimResult,
} from './types.js';

export {
  AVIF_DEFAULTS,
  AVIF_MIME_TYPE,
  AVIF_SIGNATURE,
  avifCodec,
  createAvifEncoder,
  encodeAvif,
  type AvifCallOptions,
} from './avif.js';

export {
  PNG_DEFAULTS,
  PNG_INDEXED_SIGNATURE,
  PNG_MIME_TYPE,
  PNG_PALETTE_DEFAULT_COLORS,
  PNG_SIGNATURE,
  createPngEncoder,
  encodePng,
  encodePngIndexed,
  pngCodec,
} from './png.js';

export {
  JPEG_DEFAULTS,
  JPEG_MIME_TYPE,
  JPEG_SIGNATURE,
  createJpegEncoder,
  encodeJpeg,
  jpegCodec,
  type JpegCallOptions,
} from './jpeg.js';

export {
  RESIZE_DEFAULTS,
  RESIZE_FILTER_IDS,
  RESIZE_MIME_TYPE,
  RESIZE_SIGNATURE,
  createResizeEncoder,
  lanczos3Codec,
  resizeRgba,
  type ResizeCallOptions,
} from './resize.js';

export {
  QUANTIZE_DEFAULTS,
  QUANTIZE_DITHER_IDS,
  QUANTIZE_MIME_TYPE,
  QUANTIZE_SIGNATURE,
  dequantizeRgba,
  quantizeCodec,
  quantizeRgba,
  unpackQuantized,
  type QuantizeCallOptions,
  type QuantizeDescriptorOptions,
} from './quantize.js';

export {
  fromRgba,
  fromSvg,
  type Pipeline,
  type PipelineBlurOptions,
  type PipelineCompositeOptions,
  type PipelineCropOptions,
  type PipelineEncodeTarget,
  type PipelineFlipOptions,
  type PipelineIccOptions,
  type PipelineImage,
  type PipelineQuantizeOptions,
  type PipelineResizeOptions,
  type PipelineRotateOptions,
  type PipelineSharpenOptions,
  type PipelineStep,
  type PipelineStepName,
  type PipelineTrimOptions,
} from './pipeline.js';

export {
  OPS_DEFAULTS,
  OPS_ENTRIES,
  OPS_MAX_ICC_BYTES,
  OPS_MAX_SHARPEN_AMOUNT,
  OPS_MAX_SHARPEN_SIGMA,
  OPS_MAX_SIGMA,
  OPS_MIME_TYPE,
  OPS_SIGNATURES,
  blurRgba,
  compositeRgba,
  convertIccToSrgb,
  cropRgba,
  flipRgba,
  grayscaleRgba,
  opsCodec,
  resolveGravity,
  rotateRgba,
  sharpenRgba,
  trimRgba,
  type OpsCallOptions,
  type OpsDescriptorInput,
  type OpsLoadOptions,
} from './ops.js';

export {
  SVG_DEFAULTS,
  SVG_FIT_IDS,
  SVG_MIME_TYPE,
  SVG_SIGNATURE,
  rasterizeSvg,
  resolveSvgBackground,
  resolveSvgFit,
  svgCodec,
  type SvgCallOptions,
  type SvgCodecOptions,
} from './svg.js';

import { createAvifEncoder, type AvifCallOptions } from './avif.js';
import { createJpegEncoder, type JpegCallOptions } from './jpeg.js';
import { createPngEncoder } from './png.js';
import { createResizeEncoder } from './resize.js';
import type {
  CodecEncoder,
  PngCallOptions,
  PngInput,
  ResizeEncoder,
  Uint8RgbaImage,
} from './types.js';

/** All codecs behind one lazy registry. */
export interface Codecs {
  readonly avif: CodecEncoder<AvifCallOptions>;
  readonly png: CodecEncoder<PngCallOptions, PngInput>;
  readonly jpeg: CodecEncoder<JpegCallOptions>;
  readonly resize: ResizeEncoder;
  /** Formats whose WASM module has been instantiated so far (`[]` right after creation). */
  loaded(): string[];
}

/**
 * Lazy codec registry.
 *
 * `createCodecs()` is synchronous and loads nothing: each WASM module is
 * imported + instantiated the first time that format's `encode()` (or
 * `resize()`) is called, so an app that only uses JPEG never downloads the
 * AVIF encoder.
 */
export function createCodecs(): Codecs {
  const avif = createAvifEncoder();
  const png = createPngEncoder();
  const jpeg = createJpegEncoder();
  const resize = createResizeEncoder();
  const loaded = new Set<string>();

  const wrap = <TOptions, TImage>(
    encoder: CodecEncoder<TOptions, TImage>,
  ): CodecEncoder<TOptions, TImage> => ({
    format: encoder.format,
    mimeType: encoder.mimeType,
    encode(image, options) {
      loaded.add(encoder.format);
      return encoder.encode(image, options);
    },
  });

  return {
    avif: wrap(avif),
    png: wrap(png),
    jpeg: wrap(jpeg),
    resize: {
      format: 'rgba',
      mimeType: null,
      encode(image, options) {
        loaded.add('rgba');
        return resize.encode(image, options);
      },
      resize(image, options): Promise<Uint8RgbaImage> {
        loaded.add('rgba');
        return resize.resize(image, options);
      },
    },
    loaded: () => [...loaded],
  };
}
