/**
 * `@gkzlabs/image-codecs/resize` — high-quality RGBA resize (fast_image_resize,
 * SIMD128 on wasm32).
 *
 * Lanczos3 / Mitchell / Bilinear convolution with alpha premultiplication, plus
 * an optional gamma-correct (linear light) pipeline.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type Uint8RgbaImage,
  type ResizeEncoder,
  type ResizeFilter,
  type ResizeOptions,
  type RgbaImageInput,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampInt,
  estimateResize,
  estimateResizeTapBytes,
  guardDimensions,
  guardMemoryBudget,
  loadWasmModule,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  type WasmGlue,
} from './utils.js';

export const RESIZE_MIME_TYPE = null;

/** Defaults applied when an option is omitted. */
export const RESIZE_DEFAULTS = {
  filter: 'lanczos3',
  linearLight: false,
  maxPixels: DEFAULT_MAX_PIXELS,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const;

/** Numeric filter ids understood by the Rust export. */
export const RESIZE_FILTER_IDS: Record<ResizeFilter, number> = {
  lanczos3: 0,
  mitchell: 1,
  bilinear: 2,
};

/** Positional argument layout of the `resize_rgba` WASM export. */
export const RESIZE_SIGNATURE = [
  'rgba',
  'srcWidth',
  'srcHeight',
  'dstWidth',
  'dstHeight',
  'filter',
  'linearLight',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

const RESIZE_GLUE_URL = new URL('./wasm/resize/resize.js', import.meta.url);
const RESIZE_WASM_URL = new URL('./wasm/resize/resize_bg.wasm', import.meta.url);

interface ResizeWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  resize_rgba(
    rgba: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    dstWidth: number,
    dstHeight: number,
    filter: number,
    linearLight: boolean,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadResize(options: WasmLoadOptions = {}): Promise<ResizeWasm> {
  return loadWasmModule(
    options.glueUrl ?? RESIZE_GLUE_URL,
    options.wasm ?? RESIZE_WASM_URL,
  ) as Promise<ResizeWasm>;
}

export type ResizeCallOptions = ResizeOptions & WasmLoadOptions;

function filterId(filter: ResizeFilter | undefined): number {
  const name = filter ?? RESIZE_DEFAULTS.filter;
  const id = RESIZE_FILTER_IDS[name];
  if (id === undefined) {
    throw new CodecError(
      'INVALID_OPTION',
      `filter must be one of ${Object.keys(RESIZE_FILTER_IDS).join(', ')}, got ${String(filter)}`,
    );
  }
  return id;
}

/**
 * Resolve destination dimensions. Either both are given, or one is derived from
 * the source aspect ratio. Non-positive / non-integer values are rejected before
 * anything reaches WASM.
 */
function resolveTargetSize(
  srcWidth: number,
  srcHeight: number,
  options: ResizeOptions,
): { width: number; height: number } {
  const hasW = options.width !== undefined;
  const hasH = options.height !== undefined;
  if (!hasW && !hasH) {
    throw new CodecError('INVALID_OPTION', 'resize requires width and/or height');
  }
  for (const [name, value] of [
    ['width', options.width],
    ['height', options.height],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
      throw new CodecError(
        'INVALID_DIMENSIONS',
        `${name} must be a positive integer <= 4294967295, got ${String(value)}`,
      );
    }
  }
  if (hasW && hasH) return { width: options.width as number, height: options.height as number };
  if (!srcWidth || !srcHeight) {
    throw new CodecError('INVALID_DIMENSIONS', 'cannot derive one dimension without a valid source size');
  }
  if (hasW) {
    const width = options.width as number;
    return { width, height: Math.max(1, Math.round((width * srcHeight) / srcWidth)) };
  }
  const height = options.height as number;
  return { width: Math.max(1, Math.round((height * srcWidth) / srcHeight)), height };
}

/**
 * Resize RGBA8 pixels.
 *
 * ```ts
 * const { rgba, width, height } = await resizeRgba(imageData, { width: 1280, filter: 'lanczos3' });
 * ```
 */
/**
 * Instantiate the resize WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(RESIZE_GLUE_URL, source ?? RESIZE_WASM_URL);
}

export async function resizeRgba(
  image: RgbaImageInput,
  options: ResizeCallOptions,
): Promise<Uint8RgbaImage> {
  const { rgba, width: srcWidth, height: srcHeight } = normalizeRgba(image);
  if (options === null || typeof options !== 'object') {
    throw new CodecError('INVALID_OPTION', 'resize options object is required');
  }
  const target = resolveTargetSize(srcWidth, srcHeight, options);
  const dstWidth = clampInt(target.width, 1, 0xffff_ffff, 'width');
  const dstHeight = clampInt(target.height, 1, 0xffff_ffff, 'height');
  const filter = filterId(options.filter);
  const linearLight = options.linearLight ?? RESIZE_DEFAULTS.linearLight;
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardDimensions(srcWidth, srcHeight, maxPixels, maxDimension);
  guardDimensions(dstWidth, dstHeight, maxPixels, maxDimension);
  const support = filter === 0 ? 3 : filter === 1 ? 2 : 1;
  const tapBytes = linearLight
    ? estimateResizeTapBytes(srcWidth, srcHeight, dstWidth, dstHeight, support)
    : 0;
  guardMemoryBudget(
    estimateResize(srcWidth * srcHeight, dstWidth * dstHeight, linearLight, tapBytes),
    maxMemoryBytes,
  );

  const wasm = await loadResize(options);
  try {
    // Source guard — the destination guard runs inside `resize_rgba`.
    wasm.check_dimensions(srcWidth, srcHeight, maxPixels);
    const out = wasm.resize_rgba(
      rgba,
      srcWidth,
      srcHeight,
      dstWidth,
      dstHeight,
      filter,
      linearLight,
      maxPixels,
      maxDimension,
      maxMemoryBytes,
    );
    return { rgba: out, width: dstWidth, height: dstHeight };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Standalone resize encoder. `encode()` returns raw RGBA bytes, `resize()` adds dimensions. */
export function createResizeEncoder(defaults: ResizeCallOptions = {}): ResizeEncoder {
  return {
    format: 'rgba',
    mimeType: RESIZE_MIME_TYPE,
    async encode(image, options = {}) {
      return (await resizeRgba(image, { ...defaults, ...options })).rgba;
    },
    resize(image, options) {
      return resizeRgba(image, { ...defaults, ...options });
    },
  };
}

/**
 * Worker codec descriptor for `@gkzlabs/image-compression` v2.1+.
 * `options` carries the non-geometry defaults (filter / linearLight / maxPixels);
 * `dstWidth` / `dstHeight` are supplied per job.
 */
export function lanczos3Codec(
  options: ResizeCallOptions = {},
): WorkerCodecDescriptor<ResizeOptions> {
  return {
    kind: 'worker-wasm',
    format: 'rgba',
    mimeType: RESIZE_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? RESIZE_GLUE_URL),
    wasm: options.wasm ?? String(RESIZE_WASM_URL),
    entry: 'resize_rgba',
    guard: 'check_dimensions',
    signature: [...RESIZE_SIGNATURE],
    options: {
      filter: options.filter ?? 'lanczos3',
      linearLight: options.linearLight ?? RESIZE_DEFAULTS.linearLight,
      maxPixels: resolveMaxPixels(options.maxPixels),
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
