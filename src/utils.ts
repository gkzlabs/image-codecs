import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  type CodecErrorCode,
  type ImageDataLike,
  type IndexedPngImage,
  type RawRgbaImage,
  type RgbaData,
  type RgbaImageInput,
  type WasmSource,
} from './types.js';

/** Runtime view of a wasm-bindgen `web` glue module. */
export interface WasmGlue {
  default: (moduleOrPath?: unknown) => Promise<unknown>;
  initSync?: (module: unknown) => unknown;
  [exportName: string]: unknown;
}

const ERROR_CODES = new Set<CodecErrorCode>([
  'INVALID_DIMENSIONS',
  'TOO_MANY_PIXELS',
  'BUFFER_LENGTH_MISMATCH',
  'UNSUPPORTED_OPTION',
  'INVALID_OPTION',
  'ENCODE_FAILED',
  'DECODE_FAILED',
  'WASM_LOAD_FAILED',
  'MEMORY_BUDGET_EXCEEDED',
]);

/**
 * Zero-copy view over an RGBA buffer.
 *
 * `Uint8Array` is returned as-is (wasm-bindgen copies it into WASM memory once);
 * `Uint8ClampedArray` is re-viewed over the same backing store — no copy, no
 * value clamping (the bytes are already 0..255).
 */
export function toUint8Array(data: RgbaData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  throw new CodecError('INVALID_OPTION', 'expected a Uint8Array or Uint8ClampedArray');
}

/** Reject non-integer / negative / out-of-range dimensions in JS before they reach WASM. */
function assertDimension(value: number, name: string): void {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xffff_ffff
  ) {
    throw new CodecError(
      'INVALID_DIMENSIONS',
      `${name} must be a non-negative integer <= 4294967295, got ${String(value)}`,
    );
  }
}

/** Accept either `{ rgba, width, height }` or a browser `ImageData` (`{ data, width, height }`). */
export function normalizeRgba(input: RgbaImageInput): {
  rgba: Uint8Array;
  width: number;
  height: number;
} {
  if (input === null || typeof input !== 'object') {
    throw new CodecError('INVALID_OPTION', 'image must be an object with rgba (or data), width and height');
  }
  const source: RgbaData | undefined =
    'rgba' in input ? input.rgba : (input as ImageDataLike).data;
  if (!ArrayBuffer.isView(source)) {
    throw new CodecError('INVALID_OPTION', 'image.rgba must be a Uint8Array or Uint8ClampedArray');
  }
  assertDimension(input.width, 'width');
  assertDimension(input.height, 'height');
  return { rgba: toUint8Array(source), width: input.width, height: input.height };
}

/** Does `input` look like an indexed image (`{ indices, palette, width, height }`)? */
export function isIndexedImage(input: unknown): input is IndexedPngImage {
  return (
    input !== null &&
    typeof input === 'object' &&
    'indices' in input &&
    'palette' in input
  );
}

/** Validate an indexed image (`{ indices, palette, width, height }`) before it reaches WASM. */
export function normalizeIndexed(input: IndexedPngImage): {
  indices: Uint8Array;
  palette: Uint8Array;
  width: number;
  height: number;
} {
  if (input === null || typeof input !== 'object') {
    throw new CodecError(
      'INVALID_OPTION',
      'indexed image must be an object with indices, palette, width and height',
    );
  }
  if (!ArrayBuffer.isView(input.indices)) {
    throw new CodecError('INVALID_OPTION', 'indexed.indices must be a Uint8Array or Uint8ClampedArray');
  }
  if (!ArrayBuffer.isView(input.palette)) {
    throw new CodecError('INVALID_OPTION', 'indexed.palette must be a Uint8Array or Uint8ClampedArray');
  }
  assertDimension(input.width, 'width');
  assertDimension(input.height, 'height');
  return {
    indices: toUint8Array(input.indices),
    palette: toUint8Array(input.palette),
    width: input.width,
    height: input.height,
  };
}

/** `undefined` → default guard; anything else must be a finite positive integer.
 *  Sub-1 values (e.g. `0.5`, `0`) are rejected instead of flooring to `0`, which
 *  the Rust side would interpret as "use the default 50M guard". */
export function resolveMaxPixels(value?: number): number {
  if (value === undefined) return DEFAULT_MAX_PIXELS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new CodecError('INVALID_OPTION', `maxPixels must be a positive integer, got ${String(value)}`);
  }
  return Math.min(value, 0xffff_ffff);
}

/** `undefined` → default per-side cap; anything else must be a finite integer >= 1. */
export function resolveMaxDimension(value?: number): number {
  if (value === undefined) return DEFAULT_MAX_DIMENSION;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new CodecError('INVALID_OPTION', `maxDimension must be a positive integer, got ${String(value)}`);
  }
  return Math.min(value, 0xffff_ffff);
}

/** `undefined` → default 256 MiB; anything else must be a finite integer >= 1. */
export function resolveMaxMemoryBytes(value?: number): number {
  if (value === undefined) return DEFAULT_MAX_MEMORY_BYTES;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new CodecError('INVALID_OPTION', `maxMemoryBytes must be a positive integer, got ${String(value)}`);
  }
  return Math.min(value, 0xffff_ffff);
}

const MIB = 1024 * 1024;

/**
 * Pure-JS replica of the Rust pre-flight guard (`crates/common::guard_dimensions`):
 * same order (zero dims / pixel cap first, then per-side maxDimension) and same
 * error codes, so rejected inputs never get copied into WASM memory. Call it
 * before loading / invoking a codec module.
 */
export function guardDimensions(
  width: number,
  height: number,
  maxPixels: number,
  maxDimension: number,
): void {
  if (width === 0 || height === 0) {
    throw new CodecError(
      'INVALID_DIMENSIONS',
      `width and height must be greater than zero (got ${width}x${height})`,
    );
  }
  const pixels = width * height;
  if (pixels > maxPixels) {
    throw new CodecError(
      'TOO_MANY_PIXELS',
      `${width}x${height} exceeds maxPixels of ${maxPixels} pixels`,
    );
  }
  if (width > maxDimension) {
    throw new CodecError(
      'INVALID_DIMENSIONS',
      `width ${width} exceeds maxDimension of ${maxDimension} pixels`,
    );
  }
  if (height > maxDimension) {
    throw new CodecError(
      'INVALID_DIMENSIONS',
      `height ${height} exceeds maxDimension of ${maxDimension} pixels`,
    );
  }
}

/** Pure-JS replica of `crates/common::guard_memory_budget`. */
export function guardMemoryBudget(estimatedBytes: number, maxMemoryBytes: number): void {
  if (estimatedBytes > maxMemoryBytes) {
    throw new CodecError(
      'MEMORY_BUDGET_EXCEEDED',
      `estimated peak WASM memory of ${estimatedBytes} bytes exceeds maxMemoryBytes of ${maxMemoryBytes} bytes`,
    );
  }
}

/** Combined pre-flight: dimensions + estimated peak WASM memory. */
export function guardOpLimits(
  width: number,
  height: number,
  estimatedBytes: number,
  maxPixels: number,
  maxDimension: number,
  maxMemoryBytes: number,
): void {
  guardDimensions(width, height, maxPixels, maxDimension);
  guardMemoryBudget(estimatedBytes, maxMemoryBytes);
}

// --- Peak WASM memory estimates (identical formulas to `crates/common`) -----

export function estimateAvif(px: number): number {
  return px * 40 + 16 * MIB;
}
export function estimatePng(px: number, level: number): number {
  return level >= 2 ? px * 76 + 16 * MIB : px * 16 + 4 * MIB;
}
export function estimatePngIndexed(px: number): number {
  return px * 16 + 4 * MIB;
}
export function estimateResize(
  srcPx: number,
  dstPx: number,
  linearLight: boolean,
  tapBytes: number,
): number {
  return (srcPx + dstPx) * (linearLight ? 16 : 8) + tapBytes + 4 * MIB;
}
/** Upper bound of the CSR tap-table bytes (matches `linear::tap_bytes_bound`). */
export function estimateResizeTapBytes(
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  kernelSupport: number,
): number {
  const axis = (src: number, dst: number): number => {
    const scale = dst / src;
    const dstScale = scale < 1 ? 1 / scale : 1;
    const radius = kernelSupport * dstScale;
    const maxTaps = Math.max(1, Math.min(src, Math.ceil(2 * radius) + 3));
    return dst * 4 + (dst + 1) * 4 + dst * maxTaps * 4;
  };
  return axis(sw, dw) + axis(sh, dh);
}
export function estimateOpsBlur(px: number): number {
  return px * 28 + 4 * MIB;
}
export function estimateOpsSimple(px: number): number {
  return px * 16 + 4 * MIB;
}
export function estimateOpsComposite(basePx: number, overlayPx: number): number {
  return (basePx + overlayPx) * 16 + 4 * MIB;
}
export function estimateOpsIcc(px: number): number {
  return px * 20 + 4 * MIB;
}
export function estimateQuantize(px: number): number {
  return px * 10 + 4 * MIB;
}
export function estimateJpeg(px: number): number {
  return px * 16 + 4 * MIB;
}
export function estimateSvg(dstPx: number): number {
  return dstPx * 10 + 4 * MIB;
}

export function clampInt(value: number, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CodecError('INVALID_OPTION', `${name} must be a finite number, got ${String(value)}`);
  }
  return Math.min(Math.max(Math.round(value), min), max);
}

/** Clamp a finite float option to `min..=max`; non-numbers throw `INVALID_OPTION`. */
export function clampFloat(value: number, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CodecError('INVALID_OPTION', `${name} must be a finite number, got ${String(value)}`);
  }
  return Math.min(Math.max(value, min), max);
}

/** Map a WASM/glue failure to a typed `CodecError`. */
export function toCodecError(error: unknown): CodecError {
  if (error instanceof CodecError) return error;
  const raw =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : String(error);
  const match = /^([A-Z_]+):\s*([\s\S]*)$/.exec(raw);
  if (match && ERROR_CODES.has(match[1] as CodecErrorCode)) {
    return new CodecError(match[1] as CodecErrorCode, match[2]);
  }
  return new CodecError('ENCODE_FAILED', raw, { cause: error });
}

const GLUE_CACHE = new Map<string, Promise<WasmGlue>>();

/**
 * Universal WASM entry point.
 *
 * * browser / Web Worker / Cloudflare Workers — dynamic `import(glueUrl)` + `fetch(wasmUrl)`
 * * Node ≥ 18 (ESM) — `import(file://…)` + `fs.readFile`, or `BufferSource` handed in
 * * Deno / Bun — same as Node
 * * WorkerPool — pass a `WebAssembly.Module` to skip re-compilation
 *
 * The instantiated glue is cached per `glueUrl`; the first source that loads
 * wins. `WebAssembly.Module` inputs are instantiated directly (no recompile).
 */
export function loadWasmModule(
  glueUrl: string | URL,
  source: WasmSource,
  loadOptions?: WasmLoadOptionsExtra,
): Promise<WasmGlue> {
  const key = String(glueUrl);
  const cached = GLUE_CACHE.get(key);
  if (cached) return cached;

  const pending = instantiate(key, source, loadOptions);
  GLUE_CACHE.set(key, pending);
  pending.catch(() => {
    if (GLUE_CACHE.get(key) === pending) GLUE_CACHE.delete(key);
  });
  return pending;
}

interface WasmLoadOptionsExtra {
  /** Skip dynamic import when the caller already holds the glue module. */
  glue?: WasmGlue;
}

async function instantiate(
  glueUrl: string,
  source: WasmSource,
  loadOptions?: WasmLoadOptionsExtra,
): Promise<WasmGlue> {
  let glue: WasmGlue;
  try {
    glue = loadOptions?.glue ?? ((await import(/* @vite-ignore */ glueUrl)) as WasmGlue);
  } catch (cause) {
    throw new CodecError('WASM_LOAD_FAILED', `cannot import WASM glue from ${glueUrl}`, { cause });
  }
  if (typeof glue !== 'object' || glue === null || typeof glue.default !== 'function') {
    throw new CodecError('WASM_LOAD_FAILED', `${glueUrl} is not a wasm-bindgen web glue module`);
  }

  try {
    const input = await resolveSource(source);
    // wasm-bindgen's web target accepts `{ module_or_path }` where the value is
    // a URL, Response, BufferSource or a pre-compiled `WebAssembly.Module`.
    await glue.default({ module_or_path: input });
  } catch (cause) {
    if (cause instanceof CodecError) throw cause;
    throw new CodecError('WASM_LOAD_FAILED', `cannot instantiate WASM from ${describeSource(source)}`, { cause });
  }
  return glue;
}

function describeSource(source: WasmSource): string {
  if (typeof source === 'string') return source;
  if (source instanceof URL) return source.href;
  if (source instanceof WebAssembly.Module) return 'WebAssembly.Module';
  if (typeof Response !== 'undefined' && source instanceof Response) return 'Response';
  if (ArrayBuffer.isView(source)) return `ArrayBufferView(${source.byteLength})`;
  return 'ArrayBuffer';
}

/**
 * Normalise a `WasmSource` into something wasm-bindgen (or `WebAssembly.instantiate`)
 * understands: a `WebAssembly.Module`, a `Uint8Array`, or — when nothing else is
 * available — the URL itself (wasm-bindgen then fetches it).
 */
async function resolveSource(source: WasmSource): Promise<WebAssembly.Module | Uint8Array | string | URL> {
  if (source instanceof WebAssembly.Module) return source;
  if (typeof Response !== 'undefined' && source instanceof Response) {
    if (!source.ok) {
      throw new CodecError('WASM_LOAD_FAILED', `fetching WASM failed with HTTP ${source.status}`);
    }
    return new Uint8Array(await source.arrayBuffer());
  }
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer as ArrayBuffer, source.byteOffset, source.byteLength);
  }
  if (source instanceof URL) return resolveUrlLike(source);
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (/^(https?:|data:|blob:)/i.test(trimmed)) return trimmed;
    if (trimmed.startsWith('file:')) return resolveUrlLike(new URL(trimmed));
    // bare filesystem path — Node / Bun / Deno only
    if (isNodeLike()) return readNodeFile(trimmed);
    return trimmed;
  }
  throw new CodecError('WASM_LOAD_FAILED', `unsupported WASM source: ${String(source)}`);
}

async function resolveUrlLike(url: URL): Promise<string | URL | Uint8Array> {
  if (url.protocol === 'file:') {
    if (!isNodeLike()) {
      throw new CodecError('WASM_LOAD_FAILED', `file: URLs are not supported in this runtime (${url.href})`);
    }
    return readNodeFile(url);
  }
  return url;
}

function isNodeLike(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return typeof proc?.versions?.node === 'string';
}

async function readNodeFile(pathOrUrl: string | URL): Promise<Uint8Array> {
  // The specifier lives in a variable so bundlers leave it alone.
  const specifier = 'node:fs/promises';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readFile: (path: string | URL) => Promise<Uint8Array>;
  };
  const file = await fs.readFile(pathOrUrl);
  return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
}

/** Test seam: drop cached glue modules (used by the test-suite only). */
export function __resetWasmCache(): void {
  GLUE_CACHE.clear();
}

export type { RawRgbaImage };
