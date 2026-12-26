/**
 * `@gkzlabs/image-codecs` — pure Rust + WASM SIMD128 image codecs (AVIF, PNG,
 * JPEG) and a high-quality resizer. Zero runtime dependencies, tree-shakeable
 * subpath exports, CSP-safe (`'wasm-unsafe-eval'` only).
 *
 * Prefer the subpath imports (`@gkzlabs/image-codecs/avif`, …) when you need a
 * single codec: each subpath only links its own WASM module. This barrel is for
 * apps that want everything in one place.
 */

export {
  CodecError,
  DEFAULT_MAX_PIXELS,
  type AvifEncodeOptions,
  type CodecEncoder,
  type CodecEntry,
  type CodecErrorCode,
  type CodecFormat,
  type CommonOptions,
  type EncodedImage,
  type ImageDataLike,
  type JpegEncodeOptions,
  type PngEncodeOptions,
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
  PNG_MIME_TYPE,
  PNG_SIGNATURE,
  createPngEncoder,
  encodePng,
  pngCodec,
  type PngCallOptions,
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

import { createAvifEncoder, type AvifCallOptions } from './avif.js';
import { createJpegEncoder, type JpegCallOptions } from './jpeg.js';
import { createPngEncoder, type PngCallOptions } from './png.js';
import { createResizeEncoder } from './resize.js';
import type { CodecEncoder, ResizeEncoder, Uint8RgbaImage } from './types.js';

/** All codecs behind one lazy registry. */
export interface Codecs {
  readonly avif: CodecEncoder<AvifCallOptions>;
  readonly png: CodecEncoder<PngCallOptions>;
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

  const wrap = <TOptions>(
    encoder: CodecEncoder<TOptions>,
  ): CodecEncoder<TOptions> => ({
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
