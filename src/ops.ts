/**
 * `@gkzlabs/image-codecs/ops` — pixel operations (Pure Rust, WASM):
 * crop, trim, rotate, flip, composite, blur, sharpen, grayscale and ICC → sRGB
 * colour management (moxcms).
 *
 * Every function validates its options in JS and again in Rust; the Rust side
 * runs behind the same `maxPixels` guard as the codecs. Outputs are straight
 * (non-premultiplied) RGBA8, deterministic, and size-validated.
 */

import {
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  type BlurOptions,
  type CommonOptions,
  type CompositeGravity,
  type CompositeOptions,
  type CropOptions,
  type FlipOptions,
  type IccOptions,
  type OpsDescriptorOptions,
  type OpsOperation,
  type RotateOptions,
  type RgbaImageInput,
  type SharpenOptions,
  type TrimOptions,
  type TrimResult,
  type Uint8RgbaImage,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
  type WasmSource,
} from './types.js';
import {
  clampFloat,
  clampInt,
  estimateOpsBlur,
  estimateOpsComposite,
  estimateOpsIcc,
  estimateOpsSimple,
  guardDimensions,
  guardOpLimits,
  loadWasmModule,
  normalizeRgba,
  resolveMaxDimension,
  resolveMaxMemoryBytes,
  resolveMaxPixels,
  toCodecError,
  toUint8Array,
  type WasmGlue,
} from './utils.js';

/** Ops produce raw RGBA, never an encoded file. */
export const OPS_MIME_TYPE = null;

/** Largest Gaussian sigma (px) accepted — radius ≤ 192 px keeps blur bounded. */
export const OPS_MAX_SIGMA = 64;
/** Largest unsharp-mask sigma. */
export const OPS_MAX_SHARPEN_SIGMA = 10;
/** Largest unsharp-mask amount. */
export const OPS_MAX_SHARPEN_AMOUNT = 10;
/** Largest ICC profile accepted (bytes). */
export const OPS_MAX_ICC_BYTES = 4 * 1024 * 1024;

export const OPS_DEFAULTS = {
  blurSigma: 0,
  sharpenSigma: 1,
  sharpenAmount: 1,
  opacity: 1,
  tolerance: 0,
  gravity: 'center' as CompositeGravity,
  maxPixels: 50_000_000,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxMemoryBytes: DEFAULT_MAX_MEMORY_BYTES,
} as const;

/** Positional argument layout of each WASM export. */
export const OPS_SIGNATURES = {
  crop: ['rgba', 'width', 'height', 'x', 'y', 'outWidth', 'outHeight', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  trim: ['rgba', 'width', 'height', 'tolerance', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  rotate: ['rgba', 'width', 'height', 'degrees', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  flip: ['rgba', 'width', 'height', 'vertical', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  composite: ['base', 'baseWidth', 'baseHeight', 'overlay', 'overlayWidth', 'overlayHeight', 'x', 'y', 'opacity', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  blur: ['rgba', 'width', 'height', 'sigma', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  sharpen: ['rgba', 'width', 'height', 'sigma', 'amount', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  grayscale: ['rgba', 'width', 'height', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
  icc: ['rgba', 'width', 'height', 'icc', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
} as const satisfies Record<OpsOperation, readonly string[]>;

/** wasm-bindgen export name for each operation. */
export const OPS_ENTRIES = {
  crop: 'crop_rgba',
  trim: 'trim_rgba',
  rotate: 'rotate_rgba',
  flip: 'flip_rgba',
  composite: 'composite_rgba',
  blur: 'blur_rgba',
  sharpen: 'sharpen_rgba',
  grayscale: 'grayscale_rgba',
  icc: 'convert_icc_to_srgb',
} as const satisfies Record<OpsOperation, string>;

const OPS_GLUE_URL = new URL('./wasm/ops/ops.js', import.meta.url);
const OPS_WASM_URL = new URL('./wasm/ops/ops_bg.wasm', import.meta.url);

interface OpsWasm extends WasmGlue {
  check_dimensions(width: number, height: number, maxPixels: number): void;
  crop_rgba(rgba: Uint8Array, width: number, height: number, x: number, y: number, outWidth: number, outHeight: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  trim_rgba(rgba: Uint8Array, width: number, height: number, tolerance: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  rotate_rgba(rgba: Uint8Array, width: number, height: number, degrees: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  flip_rgba(rgba: Uint8Array, width: number, height: number, vertical: boolean, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  composite_rgba(base: Uint8Array, baseWidth: number, baseHeight: number, overlay: Uint8Array, overlayWidth: number, overlayHeight: number, x: number, y: number, opacity: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  blur_rgba(rgba: Uint8Array, width: number, height: number, sigma: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  sharpen_rgba(rgba: Uint8Array, width: number, height: number, sigma: number, amount: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  grayscale_rgba(rgba: Uint8Array, width: number, height: number, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
  convert_icc_to_srgb(rgba: Uint8Array, width: number, height: number, icc: Uint8Array, maxPixels: number, maxDimension: number, maxMemoryBytes: number): Uint8Array;
}

function loadOps(options: WasmLoadOptions = {}): Promise<OpsWasm> {
  return loadWasmModule(options.glueUrl ?? OPS_GLUE_URL, options.wasm ?? OPS_WASM_URL) as Promise<OpsWasm>;
}

export type OpsCallOptions = WasmLoadOptions;
/** Load options plus the shared `maxPixels` guard. */
export type OpsLoadOptions = CommonOptions & WasmLoadOptions;

function requireInt(value: number, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 0xffff_ffff) {
    throw new CodecError(
      'INVALID_OPTION',
      `${name} must be an integer between ${min} and 4294967295, got ${String(value)}`,
    );
  }
  return value;
}

function resolveAxis(options: FlipOptions): 'horizontal' | 'vertical' {
  const axis = options.axis ?? 'horizontal';
  if (axis !== 'horizontal' && axis !== 'vertical') {
    throw new CodecError('INVALID_OPTION', `flip axis must be 'horizontal' or 'vertical', got ${String(axis)}`);
  }
  return axis;
}

const GRAVITY_X: Record<string, 'left' | 'center' | 'right'> = {
  'top-left': 'left', top: 'center', 'top-right': 'right',
  left: 'left', center: 'center', right: 'right',
  'bottom-left': 'left', bottom: 'center', 'bottom-right': 'right',
};
const GRAVITY_Y: Record<string, 'top' | 'middle' | 'bottom'> = {
  'top-left': 'top', top: 'top', 'top-right': 'top',
  left: 'middle', center: 'middle', right: 'middle',
  'bottom-left': 'bottom', bottom: 'bottom', 'bottom-right': 'bottom',
};

/** Resolve `gravity` + optional `x`/`y` offsets into an integer offset. */
export function resolveGravity(
  baseW: number,
  baseH: number,
  overlayW: number,
  overlayH: number,
  options: CompositeOptions,
): { x: number; y: number } {
  const gravity = options.gravity;
  const dx = options.x ?? 0;
  const dy = options.y ?? 0;
  if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy)) {
    throw new CodecError('INVALID_OPTION', `composite x/y must be finite numbers, got ${String(dx)}, ${String(dy)}`);
  }
  if (gravity === undefined) {
    return { x: Math.round(dx), y: Math.round(dy) };
  }
  const gx = GRAVITY_X[gravity];
  const gy = GRAVITY_Y[gravity];
  if (!gx || !gy) {
    throw new CodecError('INVALID_OPTION', `unknown composite gravity ${String(gravity)}`);
  }
  const baseX = gx === 'left' ? 0 : gx === 'center' ? Math.trunc((baseW - overlayW) / 2) : baseW - overlayW;
  const baseY = gy === 'top' ? 0 : gy === 'middle' ? Math.trunc((baseH - overlayH) / 2) : baseH - overlayH;
  return { x: Math.round(baseX + dx), y: Math.round(baseY + dy) };
}

/**
 * Copy a rectangle out of an RGBA image.
 *
 * ```ts
 * const { rgba, width, height } = await cropRgba(imageData, { x: 10, y: 10, width: 200, height: 100 });
 * ```
 */
/**
 * Instantiate the ops WASM module ahead of time (optional).
 *
 * Accepts a pre-compiled `WebAssembly.Module` (compile once, share across
 * workers), a URL / `Response` / `BufferSource`, or nothing for the bundled
 * binary. Idempotent and concurrency-safe — the first call starts loading and
 * every later call (sequential or concurrent) reuses that promise/instance.
 */
export async function init(source?: WasmSource): Promise<void> {
  await loadWasmModule(OPS_GLUE_URL, source ?? OPS_WASM_URL);
}

export async function cropRgba(
  image: RgbaImageInput,
  options: CropOptions & WasmLoadOptions,
): Promise<Uint8RgbaImage> {
  if (options === null || typeof options !== 'object') {
    throw new CodecError('INVALID_OPTION', 'crop requires { x, y, width, height }');
  }
  const { rgba, width, height } = normalizeRgba(image);
  const x = requireInt(options.x, 'x', 0);
  const y = requireInt(options.y, 'y', 0);
  const outW = requireInt(options.width, 'width', 1);
  const outH = requireInt(options.height, 'height', 1);
  if (x + outW > width || y + outH > height) {
    throw new CodecError(
      'INVALID_OPTION',
      `crop rectangle ${outW}x${outH} at (${x}, ${y}) exceeds the ${width}x${height} image`,
    );
  }
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsSimple(width * height), maxPixels, maxDimension, maxMemoryBytes);
  guardDimensions(outW, outH, maxPixels, maxDimension);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    const out = wasm.crop_rgba(
      rgba, width, height, x, y, outW, outH, maxPixels, maxDimension, maxMemoryBytes,
    );
    return { rgba: out, width: outW, height: outH };
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Auto-trim the border matching the top-left pixel (or fully transparent
 * pixels). Returns the trimmed pixels plus their offset in the original.
 */
export async function trimRgba(
  image: RgbaImageInput,
  options: TrimOptions & WasmLoadOptions = {},
): Promise<TrimResult> {
  const { rgba, width, height } = normalizeRgba(image);
  const tolerance = clampInt(options.tolerance ?? OPS_DEFAULTS.tolerance, 0, 255, 'tolerance');
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsSimple(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    const packed = wasm.trim_rgba(
      rgba, width, height, tolerance, maxPixels, maxDimension, maxMemoryBytes,
    );
    if (packed.length < 16) {
      throw new CodecError('ENCODE_FAILED', `trim returned a ${packed.length}-byte buffer`);
    }
    const view = new DataView(packed.buffer, packed.byteOffset, 16);
    const x = view.getUint32(0, true);
    const y = view.getUint32(4, true);
    const w = view.getUint32(8, true);
    const h = view.getUint32(12, true);
    return { rgba: packed.subarray(16), width: w, height: h, x, y };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Rotate 90, 180 or 270 degrees clockwise (90/270 swap width and height). */
export async function rotateRgba(
  image: RgbaImageInput,
  options: RotateOptions & WasmLoadOptions,
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const degrees = options?.degrees;
  if (degrees !== 90 && degrees !== 180 && degrees !== 270) {
    throw new CodecError('INVALID_OPTION', `rotate degrees must be 90, 180 or 270, got ${String(degrees)}`);
  }
  const swap = degrees !== 180;
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsSimple(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    const out = wasm.rotate_rgba(
      rgba, width, height, degrees, maxPixels, maxDimension, maxMemoryBytes,
    );
    return { rgba: out, width: swap ? height : width, height: swap ? width : height };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Mirror horizontally (default) or vertically. */
export async function flipRgba(
  image: RgbaImageInput,
  options: FlipOptions & WasmLoadOptions = {},
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const vertical = resolveAxis(options) === 'vertical';
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsSimple(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return {
      rgba: wasm.flip_rgba(
        rgba, width, height, vertical, maxPixels, maxDimension, maxMemoryBytes,
      ),
      width,
      height,
    };
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Composite `overlay` onto `base` (source-over, straight alpha).
 *
 * `gravity` positions the overlay (`'center'` default when gravity is given);
 * `x`/`y` act as offsets from that position, or as the absolute top-left when
 * no gravity is set. `opacity` (0..1, default 1) multiplies overlay alpha.
 *
 * ```ts
 * const watermarked = await compositeRgba(photo, logo, { gravity: 'bottom-right', x: -16, y: -16, opacity: 0.8 });
 * ```
 */
export async function compositeRgba(
  base: RgbaImageInput,
  overlay: RgbaImageInput,
  options: CompositeOptions & WasmLoadOptions = {},
): Promise<Uint8RgbaImage> {
  const b = normalizeRgba(base);
  const o = normalizeRgba(overlay);
  const { x, y } = resolveGravity(b.width, b.height, o.width, o.height, options);
  const opacity = clampFloat(options.opacity ?? OPS_DEFAULTS.opacity, 0, 1, 'opacity');
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(
    b.width,
    b.height,
    estimateOpsComposite(b.width * b.height, o.width * o.height),
    maxPixels,
    maxDimension,
    maxMemoryBytes,
  );
  guardDimensions(o.width, o.height, maxPixels, maxDimension);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(b.width, b.height, maxPixels);
    wasm.check_dimensions(o.width, o.height, maxPixels);
    const out = wasm.composite_rgba(
      b.rgba, b.width, b.height, o.rgba, o.width, o.height, x, y, opacity, maxPixels,
      maxDimension, maxMemoryBytes,
    );
    return { rgba: out, width: b.width, height: b.height };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Separable Gaussian blur on premultiplied alpha (`sigma` 0..=64, 0 = copy). */
export async function blurRgba(
  image: RgbaImageInput,
  options: BlurOptions & WasmLoadOptions,
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const sigma = clampFloat(options?.sigma as number, 0, OPS_MAX_SIGMA, 'sigma');
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsBlur(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return {
      rgba: wasm.blur_rgba(
        rgba, width, height, sigma, maxPixels, maxDimension, maxMemoryBytes,
      ),
      width,
      height,
    };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Unsharp mask: `sigma` 0.1..=10 (default 1), `amount` 0..=10 (default 1). */
export async function sharpenRgba(
  image: RgbaImageInput,
  options: SharpenOptions & WasmLoadOptions = {},
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const sigma = clampFloat(options.sigma ?? OPS_DEFAULTS.sharpenSigma, 0.1, OPS_MAX_SHARPEN_SIGMA, 'sigma');
  const amount = clampFloat(options.amount ?? OPS_DEFAULTS.sharpenAmount, 0, OPS_MAX_SHARPEN_AMOUNT, 'amount');
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsBlur(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return {
      rgba: wasm.sharpen_rgba(
        rgba, width, height, sigma, amount, maxPixels, maxDimension, maxMemoryBytes,
      ),
      width,
      height,
    };
  } catch (error) {
    throw toCodecError(error);
  }
}

/** Rec. 709 luma grayscale, alpha preserved. */
export async function grayscaleRgba(
  image: RgbaImageInput,
  options: OpsLoadOptions = {},
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsSimple(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    return {
      rgba: wasm.grayscale_rgba(
        rgba, width, height, maxPixels, maxDimension, maxMemoryBytes,
      ),
      width,
      height,
    };
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Convert an RGBA image carrying an ICC profile to sRGB (moxcms).
 * `icc` is the raw profile bytes (1 byte .. 4 MiB); alpha passes through.
 */
export async function convertIccToSrgb(
  image: RgbaImageInput,
  icc: IccOptions['icc'],
  options: OpsLoadOptions = {},
): Promise<Uint8RgbaImage> {
  const { rgba, width, height } = normalizeRgba(image);
  if (!ArrayBuffer.isView(icc)) {
    throw new CodecError('INVALID_OPTION', 'icc must be a Uint8Array of ICC profile bytes');
  }
  const bytes = toUint8Array(icc as Uint8Array);
  if (bytes.length === 0 || bytes.length > OPS_MAX_ICC_BYTES) {
    throw new CodecError(
      'INVALID_OPTION',
      `ICC profile must be 1..=${OPS_MAX_ICC_BYTES} bytes, got ${bytes.length}`,
    );
  }
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  guardOpLimits(width, height, estimateOpsIcc(width * height), maxPixels, maxDimension, maxMemoryBytes);
  const wasm = await loadOps(options);
  try {
    wasm.check_dimensions(width, height, maxPixels);
    const out = wasm.convert_icc_to_srgb(
      rgba, width, height, bytes, maxPixels, maxDimension, maxMemoryBytes,
    );
    return { rgba: out, width, height };
  } catch (error) {
    throw toCodecError(error);
  }
}

/**
 * Worker codec descriptor for one operation (`opsCodec('blur', { sigma: 2 })`).
 * The `signature` lists the positional arguments of the WASM export;
 * `options` carries the non-buffer defaults merged with `maxPixels`.
 */
export function opsCodec(
  operation: OpsOperation,
  options: OpsDescriptorInput = {},
): WorkerCodecDescriptor<OpsDescriptorOptions> {
  const signature = OPS_SIGNATURES[operation];
  const entry = OPS_ENTRIES[operation];
  if (!signature || !entry) {
    throw new CodecError(
      'INVALID_OPTION',
      `unknown ops operation ${String(operation)} (expected ${Object.keys(OPS_SIGNATURES).join(', ')})`,
    );
  }
  const maxPixels = resolveMaxPixels(options.maxPixels);
  const maxDimension = resolveMaxDimension(options.maxDimension);
  const maxMemoryBytes = resolveMaxMemoryBytes(options.maxMemoryBytes);
  let resolved: Omit<OpsDescriptorOptions, 'maxDimension' | 'maxMemoryBytes'>;
  switch (operation) {
    case 'crop':
      resolved = { x: options.x ?? 0, y: options.y ?? 0, outWidth: 0, outHeight: 0, maxPixels };
      break;
    case 'trim':
      resolved = { tolerance: clampInt(options.tolerance ?? 0, 0, 255, 'tolerance'), maxPixels };
      break;
    case 'rotate':
      if (options.degrees !== 90 && options.degrees !== 180 && options.degrees !== 270) {
        throw new CodecError('INVALID_OPTION', `rotate degrees must be 90, 180 or 270, got ${String(options.degrees)}`);
      }
      resolved = { degrees: options.degrees, maxPixels };
      break;
    case 'flip':
      resolved = { vertical: resolveAxis(options) === 'vertical', maxPixels };
      break;
    case 'composite':
      resolved = {
        x: Math.round(options.x ?? 0),
        y: Math.round(options.y ?? 0),
        opacity: clampFloat(options.opacity ?? OPS_DEFAULTS.opacity, 0, 1, 'opacity'),
        maxPixels,
      };
      break;
    case 'blur':
      resolved = {
        sigma: clampFloat(options.sigma as number, 0, OPS_MAX_SIGMA, 'sigma'),
        maxPixels,
      };
      break;
    case 'sharpen':
      resolved = {
        sigma: clampFloat(options.sigma ?? OPS_DEFAULTS.sharpenSigma, 0.1, OPS_MAX_SHARPEN_SIGMA, 'sigma'),
        amount: clampFloat(options.amount ?? OPS_DEFAULTS.sharpenAmount, 0, OPS_MAX_SHARPEN_AMOUNT, 'amount'),
        maxPixels,
      };
      break;
    default:
      resolved = { maxPixels };
  }
  const fullOptions: OpsDescriptorOptions = { ...resolved, maxDimension, maxMemoryBytes };
  return {
    kind: 'worker-wasm',
    format: 'rgba',
    mimeType: OPS_MIME_TYPE,
    glueUrl: String(options.glueUrl ?? OPS_GLUE_URL),
    wasm: options.wasm ?? String(OPS_WASM_URL),
    entry,
    guard: 'check_dimensions',
    signature: [...signature],
    options: fullOptions,
  };
}

/** Options accepted by `opsCodec()` — the per-operation defaults plus load options. */
export interface OpsDescriptorInput extends CommonOptions, WasmLoadOptions {
  sigma?: number;
  amount?: number;
  degrees?: 90 | 180 | 270;
  axis?: 'horizontal' | 'vertical';
  x?: number;
  y?: number;
  opacity?: number;
  tolerance?: number;
}

export { CodecError };
