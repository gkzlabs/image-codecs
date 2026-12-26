/**
 * `@gkzlabs/image-codecs/svg` — SVG → RGBA8 rasterizer (resvg, pure Rust).
 *
 * `rasterizeSvg()` parses SVG markup (`string` or UTF-8 bytes) with `usvg` and
 * renders it with `resvg` + `tiny-skia` at the requested size:
 * `fitTo: 'contain' | 'stretch' | 'cover' | 'original'`, optional `background`
 * colour, always behind the `maxPixels` guard.
 *
 * Text and embedded raster images are not rendered — the module is built with
 * resvg's `text`, `system-fonts` and `raster-images` features disabled to stay
 * inside its size budget. Shapes, paths, gradients, patterns, clip paths,
 * masks and filters are supported.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  type RgbaColor,
  type SvgDescriptorOptions,
  type SvgFit,
  type SvgInput,
  type SvgRasterizeOptions,
  type Uint8RgbaImage,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  estimateSvg,
  guardOpLimits,
  loadWasmModule,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  toUint8Array,
  type WasmGlue,
} from './utils.js';

export const SVG_MIME_TYPE = 'image/svg+xml';

/** Numeric fit ids understood by the `rasterize_svg` WASM export. */
export const SVG_FIT_IDS: Record<SvgFit, 0 | 1 | 2 | 3> = {
  original: 0,
  contain: 1,
  stretch: 2,
  cover: 3,
};

/** Positional argument layout of the `rasterize_svg` WASM export. */
export const SVG_SIGNATURE = [
  'svg',
  'width',
  'height',
  'fit',
  'background',
  'maxPixels',
  'maxDimension',
  'maxMemoryBytes',
] as const;

/** Defaults applied when an option is omitted. */
export const SVG_DEFAULTS = {
  fitTo: 'contain' as SvgFit,
  background: null as RgbaColor | null,
  maxPixels: 50_000_000,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const;

/**
 * `fitTo` defaults: `'contain'` when a width or height was requested,
 * `'original'` otherwise.
 */
export function resolveSvgFit(options: SvgRasterizeOptions): SvgFit {
  const fitTo = options.fitTo;
  if (fitTo !== undefined) {
    if (!(fitTo in SVG_FIT_IDS)) {
      throw new CodecError(
        'INVALID_OPTION',
        `fitTo must be one of ${Object.keys(SVG_FIT_IDS).join(', ')}, got ${String(fitTo)}`,
      );
    }
    return fitTo;
  }
  const wantsSize = (options.width ?? 0) > 0 || (options.height ?? 0) > 0;
  return wantsSize ? SVG_DEFAULTS.fitTo : 'original';
}

const SVG_GLUE_URL = new URL('./wasm/svg/svg.js', import.meta.url);
const SVG_WASM_URL = new URL('./wasm/svg/svg_bg.wasm', import.meta.url);

interface SvgWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  rasterize_svg(
    svg: Uint8Array,
    width: number,
    height: number,
    fit: number,
    background: Uint8Array,
    maxPixels: number,
    maxDimension: number,
    maxMemoryBytes: number,
  ): Uint8Array;
}

function loadSvg(options: WasmLoadOptions = {}): Promise<SvgWasm> {
  return loadWasmModule(options.glueUrl ?? SVG_GLUE_URL, options.wasm ?? SVG_WASM_URL) as Promise<SvgWasm>;
}

export type SvgCallOptions = SvgRasterizeOptions & WasmLoadOptions;
export type SvgCodecOptions = SvgCallOptions;

function requestedDimension(value: number | undefined, name: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new CodecError(
      'INVALID_DIMENSIONS',
      `${name} must be a non-negative integer <= 4294967295, got ${String(value)}`,
    );
  }
  return value;
}

/** Resolve the optional background colour to a 0- or 4-byte buffer. */
export function resolveSvgBackground(background: RgbaColor | null | undefined): Uint8Array {
  if (background === null || background === undefined) return new Uint8Array(0);
  if (!Array.isArray(background) || background.length !== 4) {
    throw new CodecError('INVALID_OPTION', 'background must be null or [r, g, b, a] (0..255 each)');
  }
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const v = background[i];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) {
      throw new CodecError('INVALID_OPTION', `background[${i}] must be an integer 0..255, got ${String(v)}`);
    }
    out[i] = v;
  }
  return out;
}

function svgBytes(svg: SvgInput): Uint8Array {
  if (typeof svg === 'string') return new TextEncoder().encode(svg);
  if (ArrayBuffer.isView(svg)) return toUint8Array(svg as Uint8Array);
  throw new CodecError('INVALID_OPTION', 'svg must be a string or a Uint8Array of SVG bytes');
}

/**
 * Rasterize SVG markup to RGBA8.
 *
 * ```ts
 * const { rgba, width, height } = await rasterizeSvg(svgMarkup, { width: 400, fitTo: 'contain', background: [255, 255, 255, 255] });
 * ```
 */
/**
 * Instantiate the SVG WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(SVG_GLUE_URL, source ?? SVG_WASM_URL);
}

export async function rasterizeSvg(
  svg: SvgInput,
  options: SvgCallOptions = {},
): Promise<Uint8RgbaImage> {
  const bytes = svgBytes(svg);
  if (bytes.length === 0) {
    throw new CodecError('INVALID_OPTION', 'SVG input is empty');
  }
  const width = requestedDimension(options.width, 'width');
  const height = requestedDimension(options.height, 'height');
  const fit = SVG_FIT_IDS[resolveSvgFit({ ...options, width, height })];
  const background = resolveSvgBackground(options.background);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  // Pre-flight only when the full canvas is known to JS; otherwise the Rust
  // guard checks the parsed output dimensions before the pixmap is allocated.
  if (width > 0 && height > 0) {
    guardOpLimits(
      width, height, estimateSvg(width * height), maxPixels, maxDimension, maxMemoryBytes,
    );
  }

  const wasm = await loadSvg(options);
  try {
    if (width > 0 && height > 0) wasm.check_dimensions(width, height, maxPixels);
    const packed = wasm.rasterize_svg(
      bytes, width, height, fit, background, maxPixels, maxDimension, maxMemoryBytes,
    );
    if (packed.length < 8) {
      throw new CodecError('ENCODE_FAILED', `rasterize_svg returned a ${packed.length}-byte buffer`);
    }
    const view = new DataView(packed.buffer, packed.byteOffset, 8);
    const outW = view.getUint32(0, true);
    const outH = view.getUint32(4, true);
    const rgba = packed.subarray(8);
    if (rgba.length !== outW * outH * 4) {
      throw new CodecError(
        'ENCODE_FAILED',
        `rasterize_svg returned ${rgba.length} pixel bytes for ${outW}x${outH}`,
      );
    }
    return { rgba, width: outW, height: outH };
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Worker codec descriptor for `rasterize_svg`.
 * `options` carries `{ width, height, fit, background, maxPixels }`; the worker
 * calls `rasterize_svg(svgBytes, width, height, fit, background, maxPixels)` and
 * reads `u32 LE width | u32 LE height | RGBA` from the result.
 */
export function svgCodec(options: SvgCodecOptions = {}): WorkerCodecDescriptor<SvgDescriptorOptions> {
  const width = requestedDimension(options.width, 'width');
  const height = requestedDimension(options.height, 'height');
  const fit = SVG_FIT_IDS[resolveSvgFit({ ...options, width, height })];
  return {
    kind: 'worker-wasm',
    format: 'svg',
    mimeType: SVG_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? SVG_GLUE_URL),
    wasm: options.wasm ?? String(SVG_WASM_URL),
    entry: 'rasterize_svg',
    guard: 'check_dimensions',
    signature: [...SVG_SIGNATURE],
    options: {
      width,
      height,
      fit,
      background: resolveSvgBackground(options.background),
      maxPixels: resolveMaxPixels(options.maxPixels),
      maxDimension: resolveMaxDimension(options.maxDimension),
      maxMemoryBytes: resolveMaxMemoryBytes(options.maxMemoryBytes),
    },
  };
}

export { CodecError };
