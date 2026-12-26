/**
 * `@gkzlabs/image-codecs/quantize` — RGBA8 → indexed palette quantization
 * (`exoquant`, MIT).
 *
 * The quantizer works in a 4-channel colour space, so alpha is part of the
 * palette: fully transparent pixels land on an entry with `a == 0`, and
 * semi-transparent colours keep per-entry alpha (written as PNG `tRNS` by
 * `encodePngIndexed()`).
 *
 * Images that already use at most `colors` distinct RGBA values are mapped
 * directly to a palette (lossless, no K-Means), so flat graphics and pixel art
 * stay pixel-exact.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type QuantizeDither,
  type QuantizeEncodeOptions,
  type QuantizedImage,
  type RgbaImageInput,
  type Uint8RgbaImage,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampInt,
  estimateQuantize,
  guardOpLimits,
  loadWasmModule,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

/** Quantization produces an intermediate (palette + indices), not an encoded file. */
export const QUANTIZE_MIME_TYPE = null;

/** Numeric dither ids understood by the Rust export (`dither` argument). */
export const QUANTIZE_DITHER_IDS: Record<QuantizeDither, 0 | 1 | 2> = {
  none: 0,
  ordered: 1,
  'floyd-steinberg': 2,
};

/** Defaults applied when an option is omitted. */
export const QUANTIZE_DEFAULTS = {
  colors: 256,
  dither: 'floyd-steinberg',
  maxPixels: DEFAULT_MAX_PIXELS,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const;

/** Positional argument layout of the `quantize_rgba` WASM export. */
export const QUANTIZE_SIGNATURE = [
  'rgba',
  'width',
  'height',
  'maxColors',
  'dither',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

const QUANTIZE_GLUE_URL = new URL('./wasm/quantize/quantize.js', import.meta.url);
const QUANTIZE_WASM_URL = new URL('./wasm/quantize/quantize_bg.wasm', import.meta.url);

/** Options for the descriptor / worker contract — dither is the numeric id. */
export interface QuantizeDescriptorOptions {
  colors: number;
  dither: number;
  maxPixels: number;
  maxDimension: number;
  maxMemoryBytes: number;
}

interface QuantizeWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  quantize_rgba(
    rgba: Uint8Array,
    width: number,
    height: number,
    maxColors: number,
    dither: number,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadQuantize(options: WasmLoadOptions = {}): Promise<QuantizeWasm> {
  return loadWasmModule(
    options.glueUrl ?? QUANTIZE_GLUE_URL,
    options.wasm ?? QUANTIZE_WASM_URL,
  ) as Promise<QuantizeWasm>;
}

export type QuantizeCallOptions = QuantizeEncodeOptions & WasmLoadOptions;

/** Validate + clamp `colors` (0 / undefined = 256, otherwise 2..=256). */
export function resolveColors(colors: number | undefined): number {
  if (colors === undefined || colors === 0) return QUANTIZE_DEFAULTS.colors;
  return clampInt(colors, 2, 256, 'colors');
}

/**
 * Map any accepted dither spelling to the Rust id:
 * `'none' | 'ordered' | 'floyd-steinberg' | false | true | 0 | 1 | 2`.
 */
export function resolveDither(
  dither: QuantizeEncodeOptions['dither'] | undefined,
): 0 | 1 | 2 {
  if (dither === undefined) return QUANTIZE_DITHER_IDS[QUANTIZE_DEFAULTS.dither];
  if (dither === false || dither === 'none' || dither === 0) return 0;
  if (dither === 'ordered' || dither === 1) return 1;
  if (dither === true || dither === 'floyd-steinberg' || dither === 2) return 2;
  throw new CodecError(
    'INVALID_OPTION',
    `dither must be 'none', 'ordered', 'floyd-steinberg', a boolean, or 0/1/2 — got ${String(dither)}`,
  );
}

/**
 * Parse the packed buffer returned by the Rust quantizer:
 * `u32 LE palette_count | indices[width*height] | palette[RGBA * count]`.
 *
 * `indices` and `palette` are zero-copy views over `packed`.
 */
export function unpackQuantized(
  packed: Uint8Array,
  width: number,
  height: number,
): QuantizedImage {
  const pixels = width * height;
  if (packed.length < 4) {
    throw new CodecError('ENCODE_FAILED', `quantized buffer too short (${packed.length} bytes)`);
  }
  const view = new DataView(packed.buffer, packed.byteOffset, 4);
  const colors = view.getUint32(0, true);
  const expected = 4 + pixels + colors * 4;
  if (colors < 1 || colors > 256 || packed.length !== expected) {
    throw new CodecError(
      'ENCODE_FAILED',
      `malformed quantized buffer: ${colors} colors, ${packed.length} bytes (expected ${expected})`,
    );
  }
  const indices = packed.subarray(4, 4 + pixels);
  const palette = packed.subarray(4 + pixels);
  let hasAlpha = false;
  for (let i = 3; i < palette.length; i += 4) {
    if (palette[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }
  return { palette, indices, colors, width, height, hasAlpha };
}

/** Expand a quantized image back to RGBA8 (`palette[index]` per pixel, pure TS). */
export function dequantizeRgba(image: QuantizedImage): Uint8RgbaImage {
  const { palette, indices, width, height } = image;
  if (palette.length % 4 !== 0 || palette.length === 0) {
    throw new CodecError('INVALID_OPTION', 'quantized.palette must be a non-empty RGBA buffer');
  }
  if (indices.length !== width * height) {
    throw new CodecError(
      'INVALID_OPTION',
      `quantized.indices length ${indices.length} does not equal width * height (${width * height})`,
    );
  }
  const rgba = new Uint8Array(indices.length * 4);
  const colors = palette.length / 4;
  for (let i = 0; i < indices.length; i++) {
    const index = indices[i];
    if (index >= colors) {
      throw new CodecError(
        'INVALID_OPTION',
        `quantized index ${index} at pixel ${i} is out of range for ${colors} palette entries`,
      );
    }
    const p = index * 4;
    const o = i * 4;
    rgba[o] = palette[p];
    rgba[o + 1] = palette[p + 1];
    rgba[o + 2] = palette[p + 2];
    rgba[o + 3] = palette[p + 3];
  }
  return { rgba, width, height };
}

/**
 * Quantize RGBA8 pixels to a palette of at most `colors` entries.
 *
 * ```ts
 * const { palette, indices } = await quantizeRgba(imageData, { colors: 256 });
 * const png = await encodePngIndexed({ palette, indices, width, height });
 * ```
 */
/**
 * Instantiate the quantize WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(QUANTIZE_GLUE_URL, source ?? QUANTIZE_WASM_URL);
}

export async function quantizeRgba(
  image: RgbaImageInput,
  options: QuantizeCallOptions = {},
): Promise<QuantizedImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  const colors = resolveColors(options.colors);
  const dither = resolveDither(options.dither);
  guardOpLimits(width, height, estimateQuantize(width * height), maxPixels, maxDimension, maxMemoryBytes);

  const wasm = await loadQuantize(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    const packed = wasm.quantize_rgba(
      rgba, width, height, colors, dither, maxPixels, maxDimension, maxMemoryBytes,
    );
    return unpackQuantized(packed, width, height);
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Worker codec descriptor for `@gkzlabs/image-compression` v2.1+. */
export function quantizeCodec(
  options: QuantizeCallOptions = {},
): WorkerCodecDescriptor<QuantizeDescriptorOptions> {
  return {
    kind: 'worker-wasm',
    format: 'quantize',
    mimeType: QUANTIZE_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? QUANTIZE_GLUE_URL),
    wasm: options.wasm ?? String(QUANTIZE_WASM_URL),
    entry: 'quantize_rgba',
    guard: 'check_dimensions',
    signature: [...QUANTIZE_SIGNATURE],
    options: {
      colors: resolveColors(options.colors),
      dither: resolveDither(options.dither),
      maxPixels: resolveMaxPixels(options.maxPixels),
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
