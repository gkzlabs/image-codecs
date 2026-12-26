/**
 * `@gkzlabs/image-codecs/jpeg` — JPEG encoder (jpeg-encoder, pure Rust).
 *
 * Progressive scan + optimized Huffman tables + selectable chroma subsampling
 * (4:4:4 default, 4:2:0 on request).
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type CodecEncoder,
  type JpegEncodeOptions,
  type RgbaImageInput,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampInt,
  estimateJpeg,
  guardOpLimits,
  loadWasmModule,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

export const JPEG_MIME_TYPE = 'image/jpeg';

/** Defaults applied when an option is omitted. */
export const JPEG_DEFAULTS = {
  quality: 75,
  progressive: true,
  chromaSubsampling: '4:4:4',
  maxPixels: DEFAULT_MAX_PIXELS,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const satisfies Required<JpegEncodeOptions>;

/** Positional argument layout of the `encode_jpeg` WASM export. */
export const JPEG_SIGNATURE = [
  'rgba',
  'width',
  'height',
  'quality',
  'progressive',
  'chroma444',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

const JPEG_GLUE_URL = new URL('./wasm/jpeg/jpeg.js', import.meta.url);
const JPEG_WASM_URL = new URL('./wasm/jpeg/jpeg_bg.wasm', import.meta.url);

interface JpegWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  encode_jpeg(
    rgba: Uint8Array,
    width: number,
    height: number,
    quality: number,
    progressive: boolean,
    chroma444: boolean,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadJpeg(options: WasmLoadOptions = {}): Promise<JpegWasm> {
  return loadWasmModule(
    options.glueUrl ?? JPEG_GLUE_URL,
    options.wasm ?? JPEG_WASM_URL,
  ) as Promise<JpegWasm>;
}

export type JpegCallOptions = JpegEncodeOptions & WasmLoadOptions;

/**
 * Encode RGBA8 pixels to JPEG.
 *
 * ```ts
 * const jpeg = await encodeJpeg(imageData, { quality: 78, chromaSubsampling: '4:2:0' });
 * ```
 */
/**
 * Instantiate the JPEG WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(JPEG_GLUE_URL, source ?? JPEG_WASM_URL);
}

export async function encodeJpeg(
  image: RgbaImageInput,
  options: JpegCallOptions = {},
): Promise<Uint8Array> {
  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  const quality = clampInt(options.quality ?? JPEG_DEFAULTS.quality, 1, 100, 'quality');
  const progressive = options.progressive ?? JPEG_DEFAULTS.progressive;
  const subsampling = options.chromaSubsampling ?? JPEG_DEFAULTS.chromaSubsampling;
  if (subsampling !== '4:4:4' && subsampling !== '4:2:0') {
    throw new CodecError(
      'INVALID_OPTION',
      `chromaSubsampling must be '4:4:4' or '4:2:0', got ${String(subsampling)}`,
    );
  }
  const chroma444 = subsampling === '4:4:4';
  guardOpLimits(width, height, estimateJpeg(width * height), maxPixels, maxDimension, maxMemoryBytes);

  const wasm = await loadJpeg(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return wasm.encode_jpeg(
      rgba, width, height, quality, progressive, chroma444, maxPixels, maxDimension, maxMemoryBytes,
    );
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Standalone encoder bound to default options. Does not load WASM until `encode()`. */
export function createJpegEncoder(defaults: JpegCallOptions = {}): CodecEncoder<JpegCallOptions> {
  return {
    format: 'jpeg',
    mimeType: JPEG_MIME_TYPE,
    encode: (image, options = {}) => encodeJpeg(image, { ...defaults, ...options }),
  };
}

/** Worker codec descriptor for `@gkzlabs/image-compression` v2.1+. */
export function jpegCodec(
  options: JpegCallOptions = {},
): WorkerCodecDescriptor<Required<JpegEncodeOptions>> {
  const subsampling = options.chromaSubsampling ?? JPEG_DEFAULTS.chromaSubsampling;
  if (subsampling !== '4:4:4' && subsampling !== '4:2:0') {
    throw new CodecError(
      'INVALID_OPTION',
      `chromaSubsampling must be '4:4:4' or '4:2:0', got ${String(subsampling)}`,
    );
  }
  return {
    kind: 'worker-wasm',
    format: 'jpeg',
    mimeType: JPEG_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? JPEG_GLUE_URL),
    wasm: options.wasm ?? String(JPEG_WASM_URL),
    entry: 'encode_jpeg',
    guard: 'check_dimensions',
    signature: [...JPEG_SIGNATURE],
    options: {
      quality: clampInt(options.quality ?? JPEG_DEFAULTS.quality, 1, 100, 'quality'),
      progressive: options.progressive ?? JPEG_DEFAULTS.progressive,
      chromaSubsampling: subsampling,
      maxPixels: resolveMaxPixels(options.maxPixels),
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
