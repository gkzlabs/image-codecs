/**
 * Shared types for `@gkzlabs/image-codecs`.
 *
 * Everything here is type-only except `CodecError` and the tiny constants, so
 * importing a subpath (e.g. `@gkzlabs/image-codecs/jpeg`) never pulls in another
 * codec's WASM module.
 */

/** Default `maxPixels` guard (mirrors `DEFAULT_MAX_PIXELS` in `crates/common`). */
export const DEFAULT_MAX_PIXELS = 50_000_000;

/**
 * Anything the WASM loader can turn into an instantiated module.
 *
 * - `string | URL` — fetched in browsers/Edge runtimes, read from disk in Node/Bun/Deno
 * - `Response` — already-started fetch
 * - `ArrayBuffer | ArrayBufferView` — raw bytes (e.g. `fs.readFile`)
 * - `WebAssembly.Module` — pre-compiled module (share one across a WorkerPool)
 */
export type WasmSource =
  | string
  | URL
  | Response
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Module;

/** Pixel buffer accepted on input: `Uint8Array` or `Uint8ClampedArray` (zero-copy view). */
export type RgbaData = Uint8Array | Uint8ClampedArray;

/**
 * Raw RGBA8 image — 4 bytes per pixel, row-major, no padding.
 *
 * `rgba.length` must be exactly `width * height * 4`.
 */
export interface RawRgbaImage {
  rgba: RgbaData;
  width: number;
  height: number;
}

/**
 * Structural `ImageData` (browser `Canvas` / `OffscreenCanvas` / `createImageBitmap`
 * pipelines). Accepted anywhere a `RawRgbaImage` is accepted.
 */
export interface ImageDataLike {
  data: RgbaData;
  width: number;
  height: number;
}

export type RgbaImageInput = RawRgbaImage | ImageDataLike;

/** RGBA8 output image (always a plain `Uint8Array`). */
export interface Uint8RgbaImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export type CodecFormat = 'avif' | 'png' | 'jpeg' | 'rgba' | 'quantize';

export type ResizeFilter = 'lanczos3' | 'mitchell' | 'bilinear';

/** Dithering mode for palette quantization (default `'floyd-steinberg'`). */
export type QuantizeDither = 'none' | 'ordered' | 'floyd-steinberg';

export type CodecErrorCode =
  | 'INVALID_DIMENSIONS'
  | 'TOO_MANY_PIXELS'
  | 'BUFFER_LENGTH_MISMATCH'
  | 'UNSUPPORTED_OPTION'
  | 'INVALID_OPTION'
  | 'ENCODE_FAILED'
  | 'WASM_LOAD_FAILED';

/** Error thrown by every codec. `code` is stable and machine readable. */
export class CodecError extends Error {
  readonly code: CodecErrorCode;

  constructor(code: CodecErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CodecError';
    this.code = code;
  }
}

/** Options shared by every codec. */
export interface CommonOptions {
  /**
   * Upper bound on `width * height` (source and, for resize, destination).
   * Checked in Rust *before* pixel data is copied into WASM memory.
   * `0` / `undefined` = 50_000_000.
   */
  maxPixels?: number;
}

/** Where to load the WASM binary / glue from. Omit to use the bundled defaults. */
export interface WasmLoadOptions {
  /** wasm-bindgen ES glue module (defaults to the copy shipped in this package). */
  glueUrl?: string | URL;
  /** WASM binary — bytes, URL, Response or a pre-compiled `WebAssembly.Module`. */
  wasm?: WasmSource;
}

export interface AvifEncodeOptions extends CommonOptions {
  /** 1..=100 (default 50). */
  quality?: number;
  /** 1 (slowest, smallest) ..= 10 (fastest) — default 6. */
  speed?: number;
}

export interface PngEncodeOptions extends CommonOptions {
  /** 0..=6 — 0..1 fast `miniz_oxide`, 2..=6 `zopfli` (default 1). */
  level?: number;
}

/** Options accepted by `encodePng()` / `createPngEncoder()` / `pngCodec()` / `encodePngIndexed()`. */
export interface PngCallOptions extends PngEncodeOptions, WasmLoadOptions {
  /**
   * Lossy palette PNG: quantize the RGBA input to at most `colors` entries
   * (2..=256) with the `/quantize` module and write an indexed PNG (color
   * type 3, 1/2/4/8-bit, `PLTE` + `tRNS`). Omit for lossless RGBA PNG.
   */
  colors?: number;
  /** Dithering for palette mode — default `'floyd-steinberg'`. */
  dither?: QuantizeDither | boolean | 0 | 1 | 2;
  /** Optional WASM overrides for the `/quantize` module used by palette mode. */
  quantizeWasm?: WasmSource;
  quantizeGlueUrl?: string | URL;
}

/** Options for `pngCodec()` — `indexed: true` targets `encode_png_indexed`. */
export interface PngCodecOptions extends PngCallOptions {
  indexed?: boolean;
}

/** Indexed PNG input: one palette index per pixel + RGBA palette entries. */
export interface IndexedPngImage {
  /** `width * height` palette indices, row-major. */
  indices: RgbaData;
  /** RGBA8 palette entries (`4 * n` bytes, 1..=256 entries). */
  palette: RgbaData;
  width: number;
  height: number;
}

/** Anything `encodePng()` accepts: RGBA pixels or an already-indexed image. */
export type PngInput = RgbaImageInput | IndexedPngImage;

export interface PngEncoder extends CodecEncoder<PngCallOptions, PngInput> {
  readonly format: 'png';
  readonly mimeType: string;
}

/** Options for `quantizeRgba()` / `quantizeCodec()`. */
export interface QuantizeEncodeOptions extends CommonOptions {
  /** Palette size, 2..=256 (default 256; `0` = default). */
  colors?: number;
  /** Dithering — default `'floyd-steinberg'`; `false`/`'none'`/`0` disables it. */
  dither?: QuantizeDither | boolean | 0 | 1 | 2;
}

/** Result of `quantizeRgba()` — palette + one index per pixel. */
export interface QuantizedImage {
  /** RGBA8 palette entries (`4 * colors` bytes). */
  palette: Uint8Array;
  /** One palette index per pixel (`width * height` bytes). */
  indices: Uint8Array;
  /** Palette entry count (1..=256; unreferenced entries are dropped). */
  colors: number;
  width: number;
  height: number;
  /** `true` when some palette entry has alpha < 255 (the PNG encoder writes `tRNS`). */
  hasAlpha: boolean;
}

export interface JpegEncodeOptions extends CommonOptions {
  /** 1..=100 (default 75). */
  quality?: number;
  /** Progressive scan — default `true`. */
  progressive?: boolean;
  /** '4:4:4' keeps full chroma, '4:2:0' halves it — default '4:4:4'. */
  chromaSubsampling?: '4:4:4' | '4:2:0';
}

export interface ResizeOptions extends CommonOptions {
  /** Destination width. Omit to derive from `height` + aspect ratio. */
  width?: number;
  /** Destination height. Omit to derive from `width` + aspect ratio. */
  height?: number;
  /** Default 'lanczos3'. */
  filter?: ResizeFilter;
  /** Resample in linear light (gamma-correct) — default `false`. */
  linearLight?: boolean;
}

/** Returned image bytes plus what they are. */
export interface EncodedImage {
  data: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
}

/**
 * Standalone encoder — usable directly or handed to another library
 * (`Canvas`, `Fabric.js`, `PixiJS`, `Three.js`).
 */
export interface CodecEncoder<TOptions = unknown, TImage = RgbaImageInput> {
  readonly format: CodecFormat;
  readonly mimeType: string | null;
  encode(image: TImage, options?: TOptions): Promise<Uint8Array>;
}

/** Resize encoder: `encode()` returns raw RGBA bytes, `resize()` adds dimensions. */
export interface ResizeEncoder extends CodecEncoder<ResizeOptions> {
  readonly format: 'rgba';
  readonly mimeType: null;
  resize(image: RgbaImageInput, options: ResizeOptions): Promise<Uint8RgbaImage>;
}

/** wasm-bindgen export names that a worker may call. */
export type CodecEntry =
  | 'encode_avif'
  | 'encode_png'
  | 'encode_png_indexed'
  | 'encode_jpeg'
  | 'resize_rgba'
  | 'quantize_rgba';

/**
 * Descriptor consumed by `@gkzlabs/image-compression` (`v2.1+`) so a
 * `WorkerPool` can compile the `WebAssembly.Module` once and share it across
 * workers (zero-copy structured clone of a `WebAssembly.Module`).
 *
 * Contract for the worker runtime:
 * 1. `const glue = await import(descriptor.glueUrl)`
 * 2. `await glue.default({ module_or_path: wasmBytesOrModule })`
 * 3. `glue.check_dimensions(guardArgs...)` before copying pixels (see `signature`)
 * 4. `glue[entry](...argsInSignatureOrder)` → `Uint8Array`
 */
export interface WorkerCodecDescriptor<TOptions = Record<string, unknown>> {
  readonly kind: 'worker-wasm';
  readonly format: CodecFormat;
  readonly mimeType: string | null;
  /** Importable ES module URL of the wasm-bindgen glue. */
  readonly glueUrl: string;
  /** WASM binary: URL (default) or bytes / `WebAssembly.Module`. */
  readonly wasm: WasmSource;
  /** wasm-bindgen export that does the work. */
  readonly entry: CodecEntry;
  /** Pre-allocation guard export: `(width, height, maxPixels) => void` (throws on violation). */
  readonly guard: 'check_dimensions';
  /** Positional argument names of `entry`, in call order. */
  readonly signature: readonly string[];
  /** Default options merged with the descriptor-level overrides. */
  readonly options: TOptions;
}
