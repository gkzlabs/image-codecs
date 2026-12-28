/**
 * Adapter for `@gkzlabs/image-compression` (v2.1+ codec contract).
 *
 * Exports neutral factories that turn this package's AVIF/PNG/JPEG encoders and
 * optional HEIC decoders (`heic2any` / `libheif-js`) into codec objects accepted
 * by `CompressionOptions.codecs` and `ImageCompressionConfig.codecs`.
 *
 * This module is standalone: it has no runtime dependency on
 * `@gkzlabs/image-compression`. Optional HEIC peers are loaded only through the
 * app-supplied `loader` (or the dedicated loader subpaths).
 */
import type { AvifCallOptions } from './avif.js';
import type { JpegCallOptions } from './jpeg.js';
import type { PngCallOptions } from './png.js';
import type { WebGpuAcceleratorOptions } from './webgpu.js';

export type CodecExecution = 'worker' | 'main';

/** Options passed to an encoder codec on every encode. */
export interface ImageCodecEncodeOptions {
  quality: number;
  effort?: number;
  lossless?: boolean;
  [key: string]: unknown;
}

/** Raw RGBA8 pixels returned by a main-thread decoder codec. */
export interface ImageCodecDecodedRgba {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type ImageCodecDecodeResult = ImageBitmap | ImageCodecDecodedRgba;

/** Data-only worker descriptor shape accepted by `@gkzlabs/image-compression`. */
export interface WorkerCodecDescriptorLike {
  readonly id: string;
  readonly kind: 'encoder' | 'decoder';
  readonly mimeTypes: readonly string[];
  readonly glueUrl: string;
  readonly entryExport: string;
  readonly wasmModule?: WebAssembly.Module;
  readonly wasmUrl?: string;
  readonly defaultOptions?: Record<string, unknown>;
  readonly format?: string;
  readonly mimeType?: string | null;
  readonly entry?: string;
  readonly guard?: string;
  readonly signature?: readonly string[];
  readonly options?: Record<string, unknown>;
  readonly wasm?:
    | string
    | URL
    | Response
    | ArrayBuffer
    | ArrayBufferView
    | WebAssembly.Module;
}

export interface ImageEncoderCodecLike {
  id: string;
  mimeType: string;
  execution?: CodecExecution;
  encode(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    options: ImageCodecEncodeOptions,
  ): Promise<Uint8Array>;
  workerDescriptor?: WorkerCodecDescriptorLike;
}

export interface ImageDecoderCodecLike {
  id: string;
  mimeTypes: readonly string[];
  execution?: CodecExecution;
  decode(input: Uint8Array, mimeType: string): Promise<ImageCodecDecodeResult>;
  workerDescriptor?: WorkerCodecDescriptorLike;
}

export type ImageCodecLike = ImageEncoderCodecLike | ImageDecoderCodecLike;

/** Structural WebGPU accelerator contract accepted by the core. */
export interface WebGpuAcceleratorLike {
  readonly available: boolean;
  readonly limits?: { maxDimension: number; maxBufferSize: number } | null;
  dispose(): void;
  __runSteps?: (
    image: { rgba: Uint8Array; width: number; height: number },
    steps: readonly unknown[],
  ) => Promise<unknown>;
}

export type HeicDecoderEngine = 'libheif' | 'heic2any';

export interface HeicDecoderOptions {
  engine: HeicDecoderEngine;
  /** App-supplied loader so the app bundler resolves the optional peer. */
  loader: () => Promise<unknown>;
  /** Use the adapter even when the browser decodes HEIC natively. Default false. */
  force?: boolean;
}

/**
 * Encoder tuning preset, applied to every enabled encoder unless overridden
 * per format. Quality remains controlled by the caller at encode time.
 *
 * - `fast` — fastest encode, ignores output size (AVIF speed 10, PNG level 0,
 *   baseline 4:2:0 JPEG). Expect larger files than `small`.
 * - `balanced` — codec defaults (AVIF speed 6, PNG level 1, progressive JPEG).
 * - `small` — smallest output, ignores encode time (AVIF speed 1, PNG zopfli
 *   level 6, baseline 4:2:0 JPEG). Expect seconds, especially PNG.
 */
export type CompressionPreset = 'fast' | 'balanced' | 'small';

export const COMPRESSION_PRESET_DEFAULTS = {
  fast: {
    avif: { speed: 10 },
    jpeg: { progressive: false, chromaSubsampling: '4:2:0' },
    png: { level: 0 },
  },
  balanced: {
    avif: {},
    jpeg: {},
    png: {},
  },
  small: {
    avif: { speed: 1 },
    jpeg: { progressive: false, chromaSubsampling: '4:2:0' },
    png: { level: 6 },
  },
} as const satisfies Record<
  CompressionPreset,
  {
    avif: Partial<AvifCallOptions>;
    jpeg: Partial<JpegCallOptions>;
    png: Partial<PngCallOptions>;
  }
>;

export interface CompressionCodecsOptions {
  /** Speed/size tuning applied to enabled encoders. Default `'balanced'`. */
  preset?: CompressionPreset;
  /**
   * Compile enabled encoder WASM modules during creation (in parallel) so the
   * first encode avoids compile latency on the main thread. Default false;
   * failures fall back to the normal lazy compile path.
   */
  precompile?: boolean;
  avif?: boolean | AvifCallOptions;
  png?: boolean | PngCallOptions;
  jpeg?: boolean | JpegCallOptions;
  webgpu?: boolean | WebGpuAcceleratorOptions;
  heic?: false | HeicDecoderOptions;
}

const disposeSymbol: symbol =
  (Symbol as { dispose?: symbol }).dispose ?? Symbol.for('Symbol.dispose');

export interface CompressionCodecsBundle {
  codecs: ImageCodecLike[];
  accelerator?: WebGpuAcceleratorLike;
  dispose(): void;
}

interface RawDescriptor {
  glueUrl: string | URL;
  wasm: string | URL | WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response;
  entry: string;
  guard: string;
  signature: readonly string[];
  options: unknown;
  format?: string;
  mimeType?: string | null;
}

function resolveCodecUrl(value: string | URL): string {
  const base =
    typeof document !== 'undefined' && document.baseURI ? document.baseURI : import.meta.url;
  const href = new URL(String(value), base).href;
  if (/^(blob|data):/i.test(href)) {
    throw new Error(`Codec URL must be same-origin (blob:/data: rejected): ${href}`);
  }
  if (typeof location !== 'undefined' && /^https?:/i.test(href)) {
    if (new URL(href).origin !== location.origin) {
      throw new Error(`Codec URL must be same-origin: ${href}`);
    }
  }
  return href;
}

const compiledWasmByUrl = new Map<string, Promise<WebAssembly.Module>>();

async function compileCodecWasm(url: string): Promise<WebAssembly.Module> {
  let pending = compiledWasmByUrl.get(url);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to fetch codec wasm: ${url} (${response.status})`);
      if (
        typeof WebAssembly.compileStreaming === 'function' &&
        /wasm/i.test(response.headers.get('content-type') || '')
      ) {
        try {
          return await WebAssembly.compileStreaming(response);
        } catch {
          // Body may be consumed — refetch and compile from bytes below.
        }
      }
      const fresh = response.bodyUsed ? await fetch(url) : response;
      if (!fresh.ok) throw new Error(`Failed to fetch codec wasm: ${url} (${fresh.status})`);
      return WebAssembly.compile(await fresh.arrayBuffer());
    })();
    compiledWasmByUrl.set(url, pending);
    pending.catch(() => {
      if (compiledWasmByUrl.get(url) === pending) compiledWasmByUrl.delete(url);
    });
  }
  return pending;
}

async function precompileEncoders(codecs: ImageCodecLike[]): Promise<void> {
  await Promise.all(
    codecs.map(async (codec) => {
      if (!('mimeType' in codec)) return;
      const descriptor = codec.workerDescriptor;
      if (!descriptor?.wasmUrl || descriptor.wasmModule) return;
      try {
        const wasmModule = await compileCodecWasm(descriptor.wasmUrl);
        codec.workerDescriptor = { ...descriptor, wasmModule };
      } catch {
        // Best-effort only: the core will compile lazily when the codec runs.
      }
    }),
  );
}

/** Convert an image-codecs descriptor into the data-only core contract. */
function toCoreDescriptor(
  raw: RawDescriptor,
  id: string,
  mimeTypes: string[],
): WorkerCodecDescriptorLike {
  const wasm = raw.wasm;
  const wasmUrl =
    typeof wasm === 'string' || (typeof URL !== 'undefined' && wasm instanceof URL)
      ? resolveCodecUrl(wasm)
      : undefined;
  const options = (raw.options ?? {}) as Record<string, unknown>;
  return {
    id,
    kind: 'encoder',
    mimeTypes,
    glueUrl: resolveCodecUrl(raw.glueUrl),
    entryExport: raw.entry,
    ...(wasmUrl ? { wasmUrl } : {}),
    ...(typeof WebAssembly !== 'undefined' && wasm instanceof WebAssembly.Module
      ? { wasmModule: wasm }
      : {}),
    defaultOptions: options,
    format: raw.format,
    mimeType: raw.mimeType,
    entry: raw.entry,
    guard: raw.guard,
    signature: raw.signature,
    options,
  };
}

function encodeOptions(
  format: 'avif' | 'png' | 'jpeg',
  base: Record<string, unknown>,
  runtime: ImageCodecEncodeOptions,
): Record<string, unknown> {
  const { quality, effort, lossless, ...rest } = runtime;
  const options: Record<string, unknown> = { ...base, ...rest };
  if (format === 'avif' || format === 'jpeg') {
    if (typeof quality === 'number') {
      options['quality'] = Math.min(100, Math.max(1, Math.round(quality * 100)));
    }
    if (format === 'avif' && typeof effort === 'number') {
      options['speed'] = Math.min(10, Math.max(1, Math.round(effort)));
    }
  }
  if (format === 'png' && lossless === false && options['colors'] === undefined) {
    options['colors'] = 256;
  }
  return options;
}

function presetOptions<T extends object>(
  preset: CompressionPreset,
  format: 'avif' | 'jpeg' | 'png',
  value: boolean | T | undefined,
): T | null {
  if (value === false || value === undefined) return null;
  const override = typeof value === 'object' ? value : {};
  return { ...COMPRESSION_PRESET_DEFAULTS[preset][format], ...override } as T;
}

async function supportsNativeHeic(): Promise<boolean> {
  const decoder = (
    globalThis as {
      ImageDecoder?: { isTypeSupported?: (type: string) => Promise<boolean> };
    }
  ).ImageDecoder;
  if (!decoder || typeof decoder.isTypeSupported !== 'function') return false;
  try {
    return await decoder.isTypeSupported('image/heic');
  } catch {
    return false;
  }
}

async function loadPeer(
  loader: () => Promise<unknown>,
  packageName: string,
  loaderHint: string,
): Promise<unknown> {
  try {
    return await loader();
  } catch (cause) {
    throw new Error(
      `Cannot load ${packageName}. Install the optional peer and pass ${loaderHint} ` +
        `(from @gkzlabs/image-codecs) or a literal loader function.`,
      { cause },
    );
  }
}

function resolveHeic2AnyFactory(module: unknown): (opts: {
  blob: Blob;
  toType: string;
}) => Promise<Blob | Blob[]> {
  const mod = module as { default?: unknown };
  const candidate = typeof mod?.default === 'function' ? mod.default : module;
  if (typeof candidate !== 'function') {
    throw new Error('heic2any module does not export a callable default function');
  }
  return candidate as (opts: { blob: Blob; toType: string }) => Promise<Blob | Blob[]>;
}

async function decodeWithHeic2Any(
  input: Uint8Array,
  mimeType: string,
  loader: () => Promise<unknown>,
): Promise<ImageCodecDecodeResult> {
  const module = await loadPeer(loader, 'heic2any', 'loadHeic2Any from @gkzlabs/image-codecs/heic-heic2any');
  const heic2any = resolveHeic2AnyFactory(module);
  const blob = new Blob([input as BlobPart], { type: mimeType || 'image/heic' });
  const converted = await heic2any({ blob, toType: 'image/png' });
  const outBlob = Array.isArray(converted) ? converted[0] : converted;
  if (!(outBlob instanceof Blob) || outBlob.size === 0) {
    throw new Error('heic2any returned an empty result');
  }
  return createImageBitmap(outBlob);
}

interface LibheifFrame {
  get_width(): number;
  get_height(): number;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, cb: (data: unknown) => void): void;
  free?: () => void;
}

interface LibheifModule {
  HeifDecoder: new () => { decode(input: Uint8Array): LibheifFrame[] };
}

function resolveLibheifModule(module: unknown): LibheifModule {
  const mod = module as { default?: unknown };
  const factoryOrModule = mod?.default ?? module;
  const candidate =
    typeof factoryOrModule === 'function' ? (factoryOrModule as () => unknown)() : factoryOrModule;
  const decoder = candidate as { HeifDecoder?: unknown };
  if (typeof decoder?.HeifDecoder !== 'function') {
    throw new Error('libheif-js module does not expose HeifDecoder');
  }
  return candidate as LibheifModule;
}

async function decodeWithLibheif(
  input: Uint8Array,
  loader: () => Promise<unknown>,
): Promise<ImageCodecDecodeResult> {
  const module = await loadPeer(loader, 'libheif-js', 'loadLibheif from @gkzlabs/image-codecs/heic-libheif');
  const { HeifDecoder } = resolveLibheifModule(module);
  const decoder = new HeifDecoder();
  const images = decoder.decode(input);
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('Failed to decode HEIC image: no frames found');
  }
  const image = images[0];
  try {
    const width = image.get_width();
    const height = image.get_height();
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => {
      image.display({ data, width, height }, (displayData: unknown) => {
        if (!displayData) {
          reject(new Error('libheif-js failed to render RGBA frame'));
          return;
        }
        resolve();
      });
    });
    return { data, width, height };
  } finally {
    for (const frame of images) frame.free?.();
  }
}

/**
 * Create a pure HEIC decoder codec. Callers registering this manually must gate
 * on native support themselves; `createCompressionCodecs({ heic })` does that
 * automatically unless `force: true`.
 */
export function createHeicDecoder(options: HeicDecoderOptions): ImageDecoderCodecLike {
  return {
    id: options.engine === 'libheif' ? 'libheif' : 'heic2any',
    mimeTypes: ['image/heic', 'image/heif'],
    execution: 'main',
    async decode(input, mimeType) {
      if (options.engine === 'libheif') {
        return decodeWithLibheif(input, options.loader);
      }
      return decodeWithHeic2Any(input, mimeType, options.loader);
    },
  };
}

/**
 * Build codec objects compatible with `@gkzlabs/image-compression`.
 *
 * Encoders are created for the enabled formats. The optional HEIC decoder is
 * registered only when native HEIC decode is unavailable (or `heic.force` is
 * true), so Safari with native support never downloads or compiles the adapter.
 */
export async function createCompressionCodecs(
  options: CompressionCodecsOptions = {},
): Promise<CompressionCodecsBundle> {
  const codecs: ImageCodecLike[] = [];
  const preset = options.preset ?? 'balanced';
  if (!(preset in COMPRESSION_PRESET_DEFAULTS)) {
    throw new Error(`Unknown compression preset: ${String(preset)}`);
  }

  const avif = presetOptions<AvifCallOptions>(preset, 'avif', options.avif);
  const jpeg = presetOptions<JpegCallOptions>(preset, 'jpeg', options.jpeg);
  const png = presetOptions<PngCallOptions>(preset, 'png', options.png);

  // Load enabled encoder modules (and probe native HEIC) in parallel so enabling
  // multiple codecs does not serialize dynamic-import round trips.
  const heicNativePending =
    options.heic && options.heic.force !== true ? supportsNativeHeic() : Promise.resolve(false);
  const [avifMod, jpegMod, pngMod] = await Promise.all([
    avif ? import('./avif.js') : null,
    jpeg ? import('./jpeg.js') : null,
    png ? import('./png.js') : null,
  ]);

  if (avif && avifMod) {
    const { avifCodec, encodeAvif } = avifMod;
    const descriptor = toCoreDescriptor(
      avifCodec(avif) as unknown as RawDescriptor,
      'image-codecs:avif',
      ['image/avif'],
    );
    const base = avif as unknown as Record<string, unknown>;
    codecs.push({
      id: 'image-codecs-avif',
      mimeType: 'image/avif',
      execution: 'worker',
      workerDescriptor: descriptor,
      encode: (rgba, width, height, runtime) =>
        encodeAvif({ rgba, width, height }, encodeOptions('avif', base, runtime) as AvifCallOptions),
    });
  }

  if (jpeg && jpegMod) {
    const { jpegCodec, encodeJpeg } = jpegMod;
    const raw = jpegCodec(jpeg) as unknown as RawDescriptor;
    const rawOptions = (raw.options ?? {}) as Record<string, unknown>;
    const descriptor = toCoreDescriptor(
      { ...raw, options: { ...rawOptions, chroma444: rawOptions['chromaSubsampling'] === '4:4:4' } },
      'image-codecs:jpeg',
      ['image/jpeg'],
    );
    const base = jpeg as unknown as Record<string, unknown>;
    codecs.push({
      id: 'image-codecs-jpeg',
      mimeType: 'image/jpeg',
      execution: 'worker',
      workerDescriptor: descriptor,
      encode: (rgba, width, height, runtime) =>
        encodeJpeg({ rgba, width, height }, encodeOptions('jpeg', base, runtime) as JpegCallOptions),
    });
  }

  if (png && pngMod) {
    const { pngCodec, encodePng } = pngMod;
    const descriptor = toCoreDescriptor(
      pngCodec(png) as unknown as RawDescriptor,
      'image-codecs:png',
      ['image/png'],
    );
    const base = png as unknown as Record<string, unknown>;
    codecs.push({
      id: 'image-codecs-png',
      mimeType: 'image/png',
      execution: 'worker',
      workerDescriptor: descriptor,
      encode: (rgba, width, height, runtime) =>
        encodePng({ rgba, width, height }, encodeOptions('png', base, runtime) as PngCallOptions),
    });
  }

  if (options.precompile) {
    await precompileEncoders(codecs);
  }

  if (options.heic) {
    const native = await heicNativePending;
    if (options.heic.force === true || !native) {
      codecs.push(createHeicDecoder(options.heic));
    }
  }

  let accelerator: WebGpuAcceleratorLike | undefined;
  if (options.webgpu) {
    const gpuOptions: WebGpuAcceleratorOptions =
      typeof options.webgpu === 'object' ? { ...options.webgpu } : {};
    const rejectFallbackAdapter = gpuOptions.rejectFallbackAdapter ?? true;
    try {
      const { createWebGpuAccelerator, probeWebGpu } = await import('./webgpu.js');
      const probe = await probeWebGpu({ rejectFallbackAdapter });
      if (probe.supported) {
        accelerator = (await createWebGpuAccelerator({
          ...gpuOptions,
          rejectFallbackAdapter,
        })) as unknown as WebGpuAcceleratorLike;
      }
    } catch {
      // WebGPU probe/creation is best-effort — codecs still run via WASM.
    }
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    accelerator?.dispose();
  };
  const result: CompressionCodecsBundle = {
    codecs,
    ...(accelerator ? { accelerator } : {}),
    dispose,
  };
  Object.defineProperty(result, disposeSymbol, {
    value: dispose,
    configurable: true,
    writable: true,
  });
  return result;
}

