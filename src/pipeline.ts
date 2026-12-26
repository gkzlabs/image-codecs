/**
 * `@gkzlabs/image-codecs/pipeline` — fluent, sharp-style transform pipeline.
 *
 * Pure TypeScript: this module imports **no** WASM and no codec at load time.
 * Each step lazily imports the codec module it needs the first time the
 * pipeline runs, and the image stays as one decoded buffer between steps —
 * there is no intermediate encode/decode.
 *
 * ```ts
 * import { fromRgba, fromSvg } from '@gkzlabs/image-codecs/pipeline';
 *
 * const png = await fromSvg(svgMarkup, { width: 640, fitTo: 'contain' })
 *   .resize({ width: 1280 })
 *   .composite(watermark, { gravity: 'bottom-right', opacity: 0.7 })
 *   .sharpen({ sigma: 1, amount: 0.8 })
 *   .encode('png');
 * ```
 *
 * Steps run in the order they were added. `resize` returns RGBA; `quantize`
 * returns `{ palette, indices }`; an ops step (`crop`, `trim`, `rotate`,
 * `flip`, `composite`, `blur`, `sharpen`, `grayscale`, `convertIcc`) needs RGBA
 * and expands a quantized result first. `encode('png')` on a quantized
 * pipeline writes an indexed PNG; `encode('jpeg' | 'avif')` expands to RGBA
 * first. Every terminal call (`encode`, `toRgba`, `toIndexed`) runs the steps
 * once; a pipeline object can be reused and runs them again.
 */

import {
  CodecError,
  type BlurOptions,
  type CodecEncoder,
  type CompositeOptions,
  type CropOptions,
  type FlipOptions,
  type QuantizedImage,
  type RgbaImageInput,
  type ResizeOptions,
  type RotateOptions,
  type SharpenOptions,
  type SvgInput,
  type SvgRasterizeOptions,
  type TrimOptions,
  type Uint8RgbaImage,
  type WasmLoadOptions,
  type WorkerCodecDescriptor,
} from './types.js';
import { normalizeRgba, toUint8Array } from './utils.js';
import type { PngCallOptions } from './png.js';
import type { JpegCallOptions } from './jpeg.js';
import type { AvifCallOptions } from './avif.js';
import type { QuantizeCallOptions } from './quantize.js';
import type { SvgCallOptions } from './svg.js';
import type { WebGpuAccelerator } from './webgpu.js';

/** Source-level options for `fromRgba` / `fromSvg`. */
export interface PipelineOptions {
  /** Optional WebGPU accelerator (`createWebGpuAccelerator()`); falls back to WASM on its own. */
  accelerator?: WebGpuAccelerator | null;
}

/** Ops that have a WebGPU shader; contiguous runs of them execute GPU-resident. */
const GPU_OPS: ReadonlySet<string> = new Set([
  'resize',
  'crop',
  'rotate',
  'flip',
  'composite',
  'blur',
  'sharpen',
  'grayscale',
]);

/** What flows between steps: RGBA pixels or a palette + indices. */
export type PipelineImage = Uint8RgbaImage | QuantizedImage;

/** Options for the `resize` step (`@gkzlabs/image-codecs/resize`). */
export type PipelineResizeOptions = ResizeOptions & WasmLoadOptions;
/** Options for the `quantize` step (`@gkzlabs/image-codecs/quantize`). */
export type PipelineQuantizeOptions = QuantizeCallOptions;

/** Options for the ops steps. */
export type PipelineCropOptions = CropOptions & WasmLoadOptions;
export type PipelineTrimOptions = TrimOptions & WasmLoadOptions;
export type PipelineRotateOptions = RotateOptions & WasmLoadOptions;
export type PipelineFlipOptions = FlipOptions & WasmLoadOptions;
export type PipelineCompositeOptions = CompositeOptions & WasmLoadOptions;
export type PipelineBlurOptions = BlurOptions & WasmLoadOptions;
export type PipelineSharpenOptions = SharpenOptions & WasmLoadOptions;
export type PipelineIccOptions = WasmLoadOptions & { readonly icc: Uint8Array };

/** One pipeline step: a built-in `{ op, options }` or a custom function. */
export type PipelineStep =
  | { readonly op: 'resize'; readonly options: PipelineResizeOptions }
  | { readonly op: 'quantize'; readonly options: PipelineQuantizeOptions }
  | { readonly op: 'crop'; readonly options: PipelineCropOptions }
  | { readonly op: 'trim'; readonly options: PipelineTrimOptions }
  | { readonly op: 'rotate'; readonly options: PipelineRotateOptions }
  | { readonly op: 'flip'; readonly options: PipelineFlipOptions }
  | { readonly op: 'composite'; readonly options: PipelineCompositeOptions & { readonly overlay: RgbaImageInput } }
  | { readonly op: 'blur'; readonly options: PipelineBlurOptions }
  | { readonly op: 'sharpen'; readonly options: PipelineSharpenOptions }
  | { readonly op: 'grayscale'; readonly options: WasmLoadOptions }
  | { readonly op: 'icc'; readonly options: PipelineIccOptions }
  | ((image: PipelineImage) => PipelineImage | Promise<PipelineImage>);

/** Names accepted by `pipe(op, options)` for built-in steps. */
export type PipelineStepName =
  | 'resize'
  | 'quantize'
  | 'crop'
  | 'trim'
  | 'rotate'
  | 'flip'
  | 'composite'
  | 'blur'
  | 'sharpen'
  | 'grayscale'
  | 'icc';

/**
 * Where `encode()` sends the processed image: a format name, an encoder from
 * `createXEncoder()` / another library (`{ format, encode }`), or a
 * `WorkerCodecDescriptor` (`pngCodec()`, `jpegCodec()`, `avifCodec()`, …).
 */
export type PipelineEncodeTarget =
  | 'png'
  | 'jpeg'
  | 'avif'
  | CodecEncoder<unknown, PipelineImage>
  | WorkerCodecDescriptor<unknown>;

export interface Pipeline {
  /** Steps queued so far (in execution order). */
  readonly steps: readonly PipelineStep[];
  /** Append a `resize` step (`/resize`, Lanczos3 by default). */
  resize(options: PipelineResizeOptions): Pipeline;
  /** Append a `quantize` step (`/quantize`, 256 colours by default). */
  quantize(options?: PipelineQuantizeOptions): Pipeline;
  /** Append a `crop` step (`/ops`). */
  crop(options: PipelineCropOptions): Pipeline;
  /** Append a `trim` step (`/ops`). */
  trim(options?: PipelineTrimOptions): Pipeline;
  /** Append a `rotate` step (`/ops`, 90 / 180 / 270° clockwise). */
  rotate(options: PipelineRotateOptions): Pipeline;
  /** Append a `flip` step (`/ops`, horizontal by default). */
  flip(options?: PipelineFlipOptions): Pipeline;
  /** Append a `composite` step (`/ops`) with `overlay` drawn over the image. */
  composite(overlay: RgbaImageInput, options?: PipelineCompositeOptions): Pipeline;
  /** Append a `blur` step (`/ops`, Gaussian sigma 0..=64). */
  blur(options: PipelineBlurOptions): Pipeline;
  /** Append a `sharpen` step (`/ops`, unsharp mask). */
  sharpen(options?: PipelineSharpenOptions): Pipeline;
  /** Append a `grayscale` step (`/ops`, Rec. 709 luma). */
  grayscale(options?: WasmLoadOptions): Pipeline;
  /** Append an ICC → sRGB conversion step (`/ops`, moxcms). */
  convertIcc(icc: Uint8Array, options?: WasmLoadOptions): Pipeline;
  /** Append a step object `{ op, options }` or a custom function. */
  pipe(step: PipelineStep): Pipeline;
  pipe(op: 'resize', options: PipelineResizeOptions): Pipeline;
  pipe(op: 'quantize', options?: PipelineQuantizeOptions): Pipeline;
  pipe(op: 'crop', options: PipelineCropOptions): Pipeline;
  pipe(op: 'trim', options?: PipelineTrimOptions): Pipeline;
  pipe(op: 'rotate', options: PipelineRotateOptions): Pipeline;
  pipe(op: 'flip', options?: PipelineFlipOptions): Pipeline;
  pipe(op: 'composite', options: PipelineCompositeOptions & { readonly overlay: RgbaImageInput }): Pipeline;
  pipe(op: 'blur', options: PipelineBlurOptions): Pipeline;
  pipe(op: 'sharpen', options?: PipelineSharpenOptions): Pipeline;
  pipe(op: 'grayscale', options?: WasmLoadOptions): Pipeline;
  pipe(op: 'icc', options: PipelineIccOptions): Pipeline;
  /** Run every step and return RGBA pixels (expands a quantized result). */
  toRgba(): Promise<Uint8RgbaImage>;
  /** Run every step and return palette + indices. */
  toIndexed(options?: PipelineQuantizeOptions): Promise<QuantizedImage>;
  /**
   * Run every step and encode.
   *
   * Default target is `'png'`. With a quantized pipeline `'png'` writes an
   * indexed PNG (color type 3, `PLTE` + `tRNS`); `'jpeg'` / `'avif'` expand the
   * palette back to RGBA first. `options` is merged over descriptor defaults.
   */
  encode(target?: PipelineEncodeTarget, options?: Record<string, unknown>): Promise<Uint8Array>;
}

function isQuantized(image: PipelineImage): image is QuantizedImage {
  return 'indices' in image && 'palette' in image;
}

/** Palette lookup → RGBA8 (pure TS, one pass). */
function expandQuantized(quantized: QuantizedImage): Uint8RgbaImage {
  const { palette, indices, width, height } = quantized;
  if (palette.length === 0 || palette.length % 4 !== 0 || palette.length > 1024) {
    throw new CodecError('INVALID_OPTION', 'quantized.palette must be 1..=256 RGBA entries');
  }
  if (indices.length !== width * height) {
    throw new CodecError(
      'INVALID_OPTION',
      `quantized.indices length ${indices.length} does not equal width * height (${width * height})`,
    );
  }
  const colors = palette.length / 4;
  const rgba = new Uint8Array(indices.length * 4);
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

function assertDims(width: unknown, height: unknown, where: string): asserts width is number {
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new CodecError(
      'INVALID_OPTION',
      `${where} must return integer width/height (got ${String(width)}x${String(height)})`,
    );
  }
}

/** Validate what a custom step function returned. */
function coerceStepResult(value: unknown): PipelineImage {
  if (value === null || typeof value !== 'object') {
    throw new CodecError(
      'INVALID_OPTION',
      'pipeline step must return { rgba, width, height } or { palette, indices, width, height }',
    );
  }
  const candidate = value as Record<string, unknown>;
  assertDims(candidate.width, candidate.height, 'pipeline step');
  const width = candidate.width as number;
  const height = candidate.height as number;

  if (ArrayBuffer.isView(candidate.indices) && ArrayBuffer.isView(candidate.palette)) {
    const indices = toUint8Array(candidate.indices as Uint8Array);
    const palette = toUint8Array(candidate.palette as Uint8Array);
    if (indices.length !== width * height) {
      throw new CodecError(
        'INVALID_OPTION',
        `pipeline step returned ${indices.length} indices for ${width}x${height}`,
      );
    }
    if (palette.length === 0 || palette.length % 4 !== 0 || palette.length > 1024) {
      throw new CodecError('INVALID_OPTION', 'pipeline step returned an invalid palette');
    }
    const colors = palette.length / 4;
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] >= colors) {
        throw new CodecError(
          'INVALID_OPTION',
          `pipeline step returned index ${indices[i]} out of range for ${colors} palette entries`,
        );
      }
    }
    let hasAlpha = false;
    for (let i = 3; i < palette.length; i += 4) {
      if (palette[i] !== 255) {
        hasAlpha = true;
        break;
      }
    }
    return { palette, indices, colors, width, height, hasAlpha };
  }

  const rgbaSource = ArrayBuffer.isView(candidate.rgba)
    ? candidate.rgba
    : ArrayBuffer.isView(candidate.data)
      ? candidate.data
      : null;
  if (rgbaSource === null) {
    throw new CodecError(
      'INVALID_OPTION',
      'pipeline step must return { rgba, width, height } or { palette, indices, width, height }',
    );
  }
  const rgba = toUint8Array(rgbaSource as Uint8Array);
  if (rgba.length !== width * height * 4) {
    throw new CodecError(
      'INVALID_OPTION',
      `pipeline step returned ${rgba.length} RGBA bytes for ${width}x${height}`,
    );
  }
  return { rgba, width, height };
}

function resolveEncodeFormat(target: PipelineEncodeTarget): 'png' | 'jpeg' | 'avif' {
  const format = typeof target === 'string' ? target : (target as { format?: unknown } | null)?.format;
  if (format === 'png' || format === 'jpeg' || format === 'avif') return format;
  throw new CodecError(
    'INVALID_OPTION',
    `pipeline encode() target must be 'png', 'jpeg', 'avif', an encoder or a codec descriptor with one of those formats (got ${String(format)})`,
  );
}

/** Lazy SVG source descriptor (rasterized on the first terminal call). */
interface SvgSource {
  readonly svg: SvgInput;
  readonly options: SvgCallOptions;
}

type ImagePipelineSource = RgbaImageInput | SvgSource;

function isSvgSource(source: ImagePipelineSource): source is SvgSource {
  return typeof source === 'object' && source !== null && 'svg' in source;
}

const OPS_BY_NAME: ReadonlySet<string> = new Set([
  'crop',
  'trim',
  'rotate',
  'flip',
  'composite',
  'blur',
  'sharpen',
  'grayscale',
  'icc',
]);

/** Ops whose options object may be omitted (`{}` stands in). */
const OPTIONAL_OPTIONS_OPS: ReadonlySet<string> = new Set(['trim', 'flip', 'sharpen', 'grayscale']);

/** Run one ops step through the dynamically imported `/ops` module. */
async function runOpsStep(
  op: string,
  options: Record<string, unknown>,
  image: Uint8RgbaImage,
): Promise<Uint8RgbaImage> {
  const ops = await import('./ops.js');
  switch (op) {
    case 'crop':
      return ops.cropRgba(image, options as unknown as PipelineCropOptions);
    case 'trim':
      return ops.trimRgba(image, options as unknown as PipelineTrimOptions);
    case 'rotate':
      return ops.rotateRgba(image, options as unknown as PipelineRotateOptions);
    case 'flip':
      return ops.flipRgba(image, options as unknown as PipelineFlipOptions);
    case 'composite': {
      const overlay = options.overlay as RgbaImageInput | undefined;
      if (overlay === undefined) {
        throw new CodecError('INVALID_OPTION', 'composite step needs an overlay image');
      }
      return ops.compositeRgba(image, overlay, options as unknown as PipelineCompositeOptions);
    }
    case 'blur':
      return ops.blurRgba(image, options as unknown as PipelineBlurOptions);
    case 'sharpen':
      return ops.sharpenRgba(image, options as unknown as PipelineSharpenOptions);
    case 'grayscale':
      return ops.grayscaleRgba(image, options as unknown as WasmLoadOptions);
    case 'icc': {
      const icc = options.icc as Uint8Array | undefined;
      if (!ArrayBuffer.isView(icc)) {
        throw new CodecError('INVALID_OPTION', 'icc step needs an icc Uint8Array');
      }
      return ops.convertIccToSrgb(image, icc, options as unknown as WasmLoadOptions);
    }
    default:
      throw new CodecError('INVALID_OPTION', `unknown pipeline step ${JSON.stringify(op)}`);
  }
}

class ImagePipeline implements Pipeline {
  private readonly ops: PipelineStep[] = [];

  constructor(
    private readonly source: ImagePipelineSource,
    private readonly accelerator: WebGpuAccelerator | null = null,
  ) {}

  get steps(): readonly PipelineStep[] {
    return this.ops;
  }

  resize(options: PipelineResizeOptions): Pipeline {
    if (options === null || typeof options !== 'object') {
      throw new CodecError('INVALID_OPTION', 'resize step needs an options object with width and/or height');
    }
    this.ops.push({ op: 'resize', options });
    return this;
  }

  quantize(options: PipelineQuantizeOptions = {}): Pipeline {
    if (options === null || typeof options !== 'object') {
      throw new CodecError('INVALID_OPTION', 'quantize step options must be an object');
    }
    this.ops.push({ op: 'quantize', options });
    return this;
  }

  crop(options: PipelineCropOptions): Pipeline {
    return this.pipe({ op: 'crop', options });
  }

  trim(options: PipelineTrimOptions = {}): Pipeline {
    return this.pipe({ op: 'trim', options });
  }

  rotate(options: PipelineRotateOptions): Pipeline {
    return this.pipe({ op: 'rotate', options });
  }

  flip(options: PipelineFlipOptions = {}): Pipeline {
    return this.pipe({ op: 'flip', options });
  }

  composite(overlay: RgbaImageInput, options: PipelineCompositeOptions = {}): Pipeline {
    return this.pipe({ op: 'composite', options: { ...options, overlay } });
  }

  blur(options: PipelineBlurOptions): Pipeline {
    return this.pipe({ op: 'blur', options });
  }

  sharpen(options: PipelineSharpenOptions = {}): Pipeline {
    return this.pipe({ op: 'sharpen', options });
  }

  grayscale(options: WasmLoadOptions = {}): Pipeline {
    return this.pipe({ op: 'grayscale', options });
  }

  convertIcc(icc: Uint8Array, options: WasmLoadOptions = {}): Pipeline {
    return this.pipe('icc', { ...options, icc });
  }

  pipe(step: PipelineStep): Pipeline;
  pipe(op: 'resize', options: PipelineResizeOptions): Pipeline;
  pipe(op: 'quantize', options?: PipelineQuantizeOptions): Pipeline;
  pipe(op: 'crop', options: PipelineCropOptions): Pipeline;
  pipe(op: 'trim', options?: PipelineTrimOptions): Pipeline;
  pipe(op: 'rotate', options: PipelineRotateOptions): Pipeline;
  pipe(op: 'flip', options?: PipelineFlipOptions): Pipeline;
  pipe(op: 'composite', options: PipelineCompositeOptions & { readonly overlay: RgbaImageInput }): Pipeline;
  pipe(op: 'blur', options: PipelineBlurOptions): Pipeline;
  pipe(op: 'sharpen', options?: PipelineSharpenOptions): Pipeline;
  pipe(op: 'grayscale', options?: WasmLoadOptions): Pipeline;
  pipe(op: 'icc', options: PipelineIccOptions): Pipeline;
  pipe(stepOrOp: PipelineStep | PipelineStepName, options?: unknown): Pipeline {
    if (typeof stepOrOp === 'function') {
      this.ops.push(stepOrOp);
      return this;
    }
    if (typeof stepOrOp === 'string') {
      if (stepOrOp === 'resize') {
        return this.resize((options ?? undefined) as PipelineResizeOptions);
      }
      if (stepOrOp === 'quantize') {
        return this.quantize((options ?? {}) as PipelineQuantizeOptions);
      }
      if (OPS_BY_NAME.has(stepOrOp)) {
        let opts = options;
        if ((opts === undefined || opts === null) && OPTIONAL_OPTIONS_OPS.has(stepOrOp)) {
          opts = {};
        }
        if (opts === null || typeof opts !== 'object') {
          throw new CodecError('INVALID_OPTION', `pipe('${stepOrOp}', options) needs an options object`);
        }
        this.ops.push({ op: stepOrOp, options: opts } as unknown as PipelineStep);
        return this;
      }
      throw new CodecError('INVALID_OPTION', `unknown pipeline step ${JSON.stringify(stepOrOp)}`);
    }
    if (stepOrOp !== null && typeof stepOrOp === 'object') {
      const op = (stepOrOp as { op?: unknown }).op;
      if (op === 'resize' || op === 'quantize' || (typeof op === 'string' && OPS_BY_NAME.has(op))) {
        if (op !== 'resize' && op !== 'quantize') {
          const stepOptions = (stepOrOp as { options?: unknown }).options;
          const missing = stepOptions === undefined || stepOptions === null;
          if ((missing && !OPTIONAL_OPTIONS_OPS.has(op)) || (!missing && typeof stepOptions !== 'object')) {
            throw new CodecError('INVALID_OPTION', `pipeline step '${op}' needs an options object`);
          }
          this.ops.push(
            missing ? ({ op, options: {} } as unknown as PipelineStep) : stepOrOp,
          );
          return this;
        }
        this.ops.push(stepOrOp);
        return this;
      }
      throw new CodecError('INVALID_OPTION', `unknown pipeline step ${JSON.stringify(op)}`);
    }
    throw new CodecError('INVALID_OPTION', 'pipe() expects a step ({ op, options }) or a function');
  }

  private async runOneStep(step: PipelineStep, state: PipelineImage): Promise<PipelineImage> {
    if (typeof step === 'function') {
      return coerceStepResult(await step(state));
    }
    if (step.op === 'resize') {
      const { resizeRgba } = await import('./resize.js');
      const input = isQuantized(state) ? expandQuantized(state) : state;
      return resizeRgba(input, step.options);
    }
    if (step.op === 'quantize') {
      const { quantizeRgba } = await import('./quantize.js');
      const input = isQuantized(state) ? expandQuantized(state) : state;
      return quantizeRgba(input, step.options);
    }
    const input = isQuantized(state) ? expandQuantized(state) : state;
    return runOpsStep(step.op, step.options as unknown as Record<string, unknown>, input);
  }

  private async run(): Promise<PipelineImage> {
    let state: PipelineImage;
    if (isSvgSource(this.source)) {
      const { rasterizeSvg } = await import('./svg.js');
      state = await rasterizeSvg(this.source.svg, this.source.options);
    } else {
      state = normalizeRgba(this.source);
    }
    const accel = this.accelerator;
    let i = 0;
    while (i < this.ops.length) {
      const step = this.ops[i];
      if (
        accel &&
        accel.available &&
        typeof accel.__runSteps === 'function' &&
        typeof step !== 'function' &&
        !isQuantized(state) &&
        GPU_OPS.has(step.op)
      ) {
        // Collect a contiguous run of GPU-capable steps and try to run it
        // GPU-resident (one upload, chained compute passes, one readback).
        let j = i;
        const run: PipelineStep[] = [];
        while (j < this.ops.length) {
          const s = this.ops[j];
          if (typeof s === 'function' || !GPU_OPS.has(s.op)) break;
          run.push(s);
          j++;
        }
        let viaGpu: { image: Uint8RgbaImage; consumed: number } | null = null;
        try {
          viaGpu = await accel.__runSteps(state, run);
        } catch {
          viaGpu = null;
        }
        if (viaGpu && viaGpu.consumed > 0) {
          state = viaGpu.image;
          i += viaGpu.consumed;
          continue;
        }
        // Fallback: run this whole run through the Rust WASM codecs, step by
        // step (no retry of the GPU until a later run).
        for (; i < j; i++) {
          state = await this.runOneStep(this.ops[i], state);
        }
        continue;
      }
      state = await this.runOneStep(step, state);
      i++;
    }
    return state;
  }

  async toRgba(): Promise<Uint8RgbaImage> {
    const state = await this.run();
    return isQuantized(state) ? expandQuantized(state) : state;
  }

  async toIndexed(options?: PipelineQuantizeOptions): Promise<QuantizedImage> {
    const state = await this.run();
    if (isQuantized(state) && options === undefined) return state;
    const { quantizeRgba } = await import('./quantize.js');
    const input = isQuantized(state) ? expandQuantized(state) : state;
    return quantizeRgba(input, options ?? {});
  }

  async encode(
    target: PipelineEncodeTarget = 'png',
    options: Record<string, unknown> = {},
  ): Promise<Uint8Array> {
    const state = await this.run();
    const indexed = isQuantized(state);

    // Encoder instances (`createPngEncoder()`, user objects) run themselves.
    if (
      typeof target === 'object' &&
      target !== null &&
      typeof (target as { encode?: unknown }).encode === 'function'
    ) {
      const encoder = target as CodecEncoder<Record<string, unknown>, PipelineImage>;
      const format = (encoder as { format?: unknown }).format;
      const input: PipelineImage =
        indexed && format !== 'png' ? expandQuantized(state as QuantizedImage) : state;
      return encoder.encode(input, options);
    }

    const format = resolveEncodeFormat(target);
    const defaults =
      typeof target === 'object' && target !== null && 'options' in target
        ? ((target as { options?: Record<string, unknown> }).options ?? {})
        : {};
    const merged = { ...defaults, ...options };

    if (format === 'png') {
      const { encodePng, encodePngIndexed } = await import('./png.js');
      if (indexed) {
        return encodePngIndexed(state as QuantizedImage, merged as PngCallOptions);
      }
      return encodePng(state as Uint8RgbaImage, merged as PngCallOptions);
    }
    const rgbaInput = indexed ? expandQuantized(state as QuantizedImage) : (state as Uint8RgbaImage);
    if (format === 'jpeg') {
      const { encodeJpeg } = await import('./jpeg.js');
      return encodeJpeg(rgbaInput, merged as JpegCallOptions);
    }
    const { encodeAvif } = await import('./avif.js');
    return encodeAvif(rgbaInput, merged as AvifCallOptions);
  }
}

/**
 * Start a pipeline from RGBA pixels (`{ rgba, width, height }` or a browser
 * `ImageData`). Nothing is normalized and no WASM is loaded until a terminal
 * call (`encode` / `toRgba` / `toIndexed`) runs the steps.
 */
export function fromRgba(image: RgbaImageInput, options: PipelineOptions = {}): Pipeline {
  return new ImagePipeline(image, options.accelerator ?? null);
}

/**
 * Start a pipeline from SVG markup (`string` or UTF-8 bytes). The SVG is
 * parsed and rasterized by `/svg` only when a terminal call runs the steps.
 */
export function fromSvg(
  svg: SvgInput,
  options: SvgRasterizeOptions & WasmLoadOptions & PipelineOptions = {},
): Pipeline {
  if (typeof svg !== 'string' && !ArrayBuffer.isView(svg)) {
    throw new CodecError('INVALID_OPTION', 'fromSvg() expects SVG markup (string) or a Uint8Array');
  }
  const { accelerator, ...svgOptions } = options;
  return new ImagePipeline({ svg, options: svgOptions }, accelerator ?? null);
}
