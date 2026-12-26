/**
 * `@gkzlabs/image-codecs/avif` — AVIF encoder (ravif / rav1e, pure Rust → WASM SIMD128).
 *
 * Standalone: `encodeAvif(image, { quality, speed })`
 * Factory: `createAvifEncoder()`
 * Worker descriptor: `avifCodec({ quality, speed })` → plug into `@gkzlabs/image-compression` v2.1+
 *
 * The WASM module is imported on the first encode call only.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type AvifEncodeOptions,
  type CodecEncoder,
  type RgbaImageInput,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampInt,
  estimateAvif,
  guardOpLimits,
  loadWasmModule,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

export const AVIF_MIME_TYPE = 'image/avif';

/** Defaults applied when an option is omitted. */
export const AVIF_DEFAULTS = {
  quality: 50,
  speed: 6,
  maxPixels: DEFAULT_MAX_PIXELS,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const satisfies Required<AvifEncodeOptions>;

/** Positional argument layout of the `encode_avif` WASM export. */
export const AVIF_SIGNATURE = [
  'rgba',
  'width',
  'height',
  'quality',
  'speed',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

const AVIF_GLUE_URL = new URL('./wasm/avif/avif.js', import.meta.url);
const AVIF_WASM_URL = new URL('./wasm/avif/avif_bg.wasm', import.meta.url);

interface AvifWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  encode_avif(
    rgba: Uint8Array,
    width: number,
    height: number,
    quality: number,
    speed: number,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadAvif(options: WasmLoadOptions = {}): Promise<AvifWasm> {
  return loadWasmModule(
    options.glueUrl ?? AVIF_GLUE_URL,
    options.wasm ?? AVIF_WASM_URL,
  ) as Promise<AvifWasm>;
}

/** Encode options + optional WASM source overrides. */
export type AvifCallOptions = AvifEncodeOptions & WasmLoadOptions;

/**
 * Encode RGBA8 pixels to AVIF.
 *
 * ```ts
 * const avif = await encodeAvif({ rgba, width, height }, { quality: 50, speed: 4 });
 * ```
 */
/**
 * Instantiate the AVIF WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(AVIF_GLUE_URL, source ?? AVIF_WASM_URL);
}

export async function encodeAvif(
  image: RgbaImageInput,
  options: AvifCallOptions = {},
): Promise<Uint8Array> {
  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  const quality = clampInt(options.quality ?? AVIF_DEFAULTS.quality, 1, 100, 'quality');
  const speed = clampInt(options.speed ?? AVIF_DEFAULTS.speed, 1, 10, 'speed');
  // JS pre-flight (same formulas as Rust): reject before copying pixels / loading WASM.
  guardOpLimits(width, height, estimateAvif(width * height), maxPixels, maxDimension, maxMemoryBytes);

  const wasm = await loadAvif(options);
  try {
    // Rust-side guard: runs before the pixel buffer is copied into WASM memory.
    wasm.check_dimensions(width, height, maxPixels);
    return wasm.encode_avif(rgba, width, height, quality, speed, maxPixels, maxDimension, maxMemoryBytes);
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Standalone encoder bound to default options. Does not load WASM until `encode()`. */
export function createAvifEncoder(defaults: AvifCallOptions = {}): CodecEncoder<AvifCallOptions> {
  return {
    format: 'avif',
    mimeType: AVIF_MIME_TYPE,
    encode: (image, options = {}) => encodeAvif(image, { ...defaults, ...options }),
  };
}

/**
 * Worker codec descriptor for `@gkzlabs/image-compression` v2.1+.
 * The pool compiles `wasm` to a `WebAssembly.Module` once and shares it.
 */
export function avifCodec(
  options: AvifCallOptions = {},
): WorkerCodecDescriptor<Required<AvifEncodeOptions>> {
  return {
    kind: 'worker-wasm',
    format: 'avif',
    mimeType: AVIF_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? AVIF_GLUE_URL),
    wasm: options.wasm ?? String(AVIF_WASM_URL),
    entry: 'encode_avif',
    guard: 'check_dimensions',
    signature: [...AVIF_SIGNATURE],
    options: {
      quality: clampInt(options.quality ?? AVIF_DEFAULTS.quality, 1, 100, 'quality'),
      speed: clampInt(options.speed ?? AVIF_DEFAULTS.speed, 1, 10, 'speed'),
      maxPixels: resolveMaxPixels(options.maxPixels),
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
