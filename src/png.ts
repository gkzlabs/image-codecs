/**
 * `@gkzlabs/image-codecs/png` — pure Rust PNG encoder.
 *
 * Lossless path: color-type reduction (RGBA → RGB / Gray+Alpha / Gray),
 * adaptive row filtering, `sirocco` (level 0..1) or `zopfli` (level 2..6)
 * deflate, and only IHDR/sRGB/IDAT/IEND are written (oxipng `StripChunks::Safe`
 * equivalent).
 *
 * Lossy palette path (TinyPNG-style): `encodePng(rgba, { colors })` quantizes
 * with the `/quantize` module and writes an indexed PNG (color type 3, PLTE +
 * tRNS); `encodePngIndexed()` writes an indexed PNG from an existing palette.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type IndexedPngImage,
  type PngCallOptions,
  type PngCodecOptions,
  type PngEncoder,
  type PngInput,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampInt,
  estimatePng,
  estimatePngIndexed,
  guardOpLimits,
  isIndexedImage,
  loadWasmModule,
  normalizeIndexed,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

export type { IndexedPngImage, PngCallOptions, PngCodecOptions, PngInput };

export const PNG_MIME_TYPE = 'image/png';

/** Defaults applied when an option is omitted. */
export const PNG_DEFAULTS = {
  // Level 1 = adaptive filter streamed row-by-row into flate2 + zlib-rs level 3
  // (fast, ~150 ms for 1080p) and within ~7% of zopfli. Levels 2..6 opt into
  // zopfli (seconds to ~12 s for 1080p).
  level: 1,
  maxPixels: DEFAULT_MAX_PIXELS,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const satisfies { level: number; maxPixels: number; maxDimension: number; maxMemoryBytes: number };

/** Positional argument layout of the `encode_png` WASM export. */
export const PNG_SIGNATURE = [
  'rgba',
  'width',
  'height',
  'level',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

/** Positional argument layout of the `encode_png_indexed` WASM export. */
export const PNG_INDEXED_SIGNATURE = [
  'indices',
  'palette',
  'width',
  'height',
  'level',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

/** Palette-mode default: 256 colours when `colors` is omitted (0 also means 256). */
export const PNG_PALETTE_DEFAULT_COLORS = 256;

const PNG_GLUE_URL = new URL('./wasm/png/png.js', import.meta.url);
const PNG_WASM_URL = new URL('./wasm/png/png_bg.wasm', import.meta.url);

interface PngWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  encode_png(
    rgba: Uint8Array,
    width: number,
    height: number,
    level: number,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
  encode_png_indexed(
    indices: Uint8Array,
    palette: Uint8Array,
    width: number,
    height: number,
    level: number,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadPng(options: WasmLoadOptions = {}): Promise<PngWasm> {
  return loadWasmModule(
    options.glueUrl ?? PNG_GLUE_URL,
    options.wasm ?? PNG_WASM_URL,
  ) as Promise<PngWasm>;
}

function resolveLevel(level: number | undefined): number {
  return clampInt(level ?? PNG_DEFAULTS.level, 0, 6, 'level');
}

/**
 * Encode RGBA8 pixels to PNG, or write an indexed PNG.
 *
 * - RGBA input → lossless PNG (or lossy palette PNG when `colors` is set).
 * - Indexed input (`{ indices, palette, width, height }`) → indexed PNG.
 *
 * ```ts
 * const lossless = await encodePng(imageData);
 * const tiny = await encodePng(imageData, { colors: 256 });      // lossy 8-bit palette
 * const tiny2 = await encodePng({ ...await quantizeRgba(imageData), level: 1 });
 * ```
 */
/**
 * Instantiate the PNG WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(PNG_GLUE_URL, source ?? PNG_WASM_URL);
}

export async function encodePng(
  image: PngInput,
  options: PngCallOptions = {},
): Promise<Uint8Array> {
  if (isIndexedImage(image)) {
    return encodePngIndexed(image, options);
  }
  if (options.colors !== undefined && options.colors !== 0) {
    // Lossy palette mode: quantize with `/quantize` (loaded on demand) and
    // write the indexed PNG — a single RGBA buffer, no intermediate file.
    const { quantizeRgba } = await import('./quantize.js');
    const quantized = await quantizeRgba(image, {
      colors: options.colors,
      dither: options.dither,
      maxPixels: options.maxPixels,
      maxDimension: options.maxDimension,
      maxMemoryBytes: options.maxMemoryBytes,
      wasm: options.quantizeWasm,
      glueUrl: options.quantizeGlueUrl,
    });
    return encodePngIndexed(quantized, {
      level: options.level,
      maxPixels: options.maxPixels,
      maxDimension: options.maxDimension,
      maxMemoryBytes: options.maxMemoryBytes,
      wasm: options.wasm,
      glueUrl: options.glueUrl,
    });
  }

  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  const level = resolveLevel(options.level);
  guardOpLimits(
    width, height, estimatePng(width * height, level), maxPixels, maxDimension, maxMemoryBytes,
  );

  const wasm = await loadPng(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return wasm.encode_png(rgba, width, height, level, maxPixels, maxDimension, maxMemoryBytes);
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Write an indexed-colour PNG (color type 3) from palette indices.
 *
 * Bit depth is picked from the palette size (1/2/4/8 bits), `PLTE` holds RGB
 * entries and `tRNS` is written only when the palette has alpha < 255.
 *
 * ```ts
 * const { palette, indices } = await quantizeRgba(imageData, { colors: 256 });
 * const png = await encodePngIndexed({ palette, indices, width, height });
 * ```
 */
export async function encodePngIndexed(
  image: IndexedPngImage,
  options: PngCallOptions = {},
): Promise<Uint8Array> {
  const { indices, palette, width, height } = normalizeIndexed(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  const level = resolveLevel(options.level);
  guardOpLimits(
    width, height, estimatePngIndexed(width * height), maxPixels, maxDimension, maxMemoryBytes,
  );

  const wasm = await loadPng(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return wasm.encode_png_indexed(
      indices, palette, width, height, level, maxPixels, maxDimension, maxMemoryBytes,
    );
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Standalone encoder bound to default options. Does not load WASM until `encode()`. */
export function createPngEncoder(defaults: PngCallOptions = {}): PngEncoder {
  return {
    format: 'png',
    mimeType: PNG_MIME_TYPE,
    encode: (image, options = {}) => encodePng(image, { ...defaults, ...options }),
  };
}

/**
 * Worker codec descriptor for `@gkzlabs/image-compression` v2.1+.
 *
 * `pngCodec()` targets `encode_png` (RGBA → PNG). `pngCodec({ indexed: true })`
 * targets `encode_png_indexed` (`indices, palette, width, height, level,
 * maxPixels`) — feed it the output of `quantizeCodec()`.
 */
export function pngCodec(
  options: PngCodecOptions = {},
): WorkerCodecDescriptor<{
  level: number;
  maxPixels: number;
  maxDimension: number;
  maxMemoryBytes: number;
}> {
  const level = resolveLevel(options.level);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  return {
    kind: 'worker-wasm',
    format: 'png',
    mimeType: PNG_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? PNG_GLUE_URL),
    wasm: options.wasm ?? String(PNG_WASM_URL),
    entry: options.indexed ? 'encode_png_indexed' : 'encode_png',
    guard: 'check_dimensions',
    signature: [...(options.indexed ? PNG_INDEXED_SIGNATURE : PNG_SIGNATURE)],
    options: {
      level,
      maxPixels,
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
