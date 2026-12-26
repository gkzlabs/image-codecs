/**
 * `@gkzlabs/image-codecs/png` — pure Rust PNG encoder.
 *
 * Lossless color-type reduction (RGBA → RGB / Gray+Alpha / Gray), adaptive row
 * filtering, `miniz_oxide` (level 0..1) or `zopfli` (level 2..6) deflate, and
 * only IHDR/sRGB/IDAT/IEND are written (equivalent to oxipng `StripChunks::Safe`).
 */

import {
  CodecError,
  DEFAULT_MAX_PIXELS,
  type CodecEncoder,
  type PngEncodeOptions,
  type RgbaImageInput,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
} from './types.js';
import {
  clampInt,
  loadWasmModule,
  normalizeRgba,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

export const PNG_MIME_TYPE = 'image/png';

/** Defaults applied when an option is omitted. */
export const PNG_DEFAULTS = {
  // Level 1 = miniz_oxide level 10: fast (hundreds of ms for 1080p) and within
  // ~6% of zopfli. Levels 2..6 opt into zopfli (seconds to ~12 s for 1080p).
  level: 1,
  maxPixels: DEFAULT_MAX_PIXELS,
} as const satisfies Required<PngEncodeOptions>;

/** Positional argument layout of the `encode_png` WASM export. */
export const PNG_SIGNATURE = ['rgba', 'width', 'height', 'level', 'maxPixels'] as const;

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
  ): Uint8Array;
}

function loadPng(options: WasmLoadOptions = {}): Promise<PngWasm> {
  return loadWasmModule(
    options.glueUrl ?? PNG_GLUE_URL,
    options.wasm ?? PNG_WASM_URL,
  ) as Promise<PngWasm>;
}

export type PngCallOptions = PngEncodeOptions & WasmLoadOptions;

/**
 * Encode RGBA8 pixels to PNG.
 *
 * `level`: 0..1 = fast miniz_oxide, 2..6 = zopfli (3/5/8/12/15 iterations).
 */
export async function encodePng(
  image: RgbaImageInput,
  options: PngCallOptions = {},
): Promise<Uint8Array> {
  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const level = clampInt(options.level ?? PNG_DEFAULTS.level, 0, 6, 'level');

  const wasm = await loadPng(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return wasm.encode_png(rgba, width, height, level, maxPixels);
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Standalone encoder bound to default options. Does not load WASM until `encode()`. */
export function createPngEncoder(defaults: PngCallOptions = {}): CodecEncoder<PngCallOptions> {
  return {
    format: 'png',
    mimeType: PNG_MIME_TYPE,
    encode: (image, options = {}) => encodePng(image, { ...defaults, ...options }),
  };
}

/** Worker codec descriptor for `@gkzlabs/image-compression` v2.1+. */
export function pngCodec(
  options: PngCallOptions = {},
): WorkerCodecDescriptor<Required<PngEncodeOptions>> {
  return {
    kind: 'worker-wasm',
    format: 'png',
    mimeType: PNG_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? PNG_GLUE_URL),
    wasm: options.wasm ?? String(PNG_WASM_URL),
    entry: 'encode_png',
    guard: 'check_dimensions',
    signature: [...PNG_SIGNATURE],
    options: {
      level: clampInt(options.level ?? PNG_DEFAULTS.level, 0, 6, 'level'),
      maxPixels: resolveMaxPixels(options.maxPixels),
    },
  };
}

export { CodecError };
