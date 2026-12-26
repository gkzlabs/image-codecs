/**
 * `@gkzlabs/image-codecs/webgpu` — optional WebGPU accelerator for `/pipeline`.
 *
 * Zero-impact subpath: plain TypeScript + WGSL strings (no WASM, no eval, no
 * runtime dependencies, CSP-safe). It never throws when the GPU is missing;
 * callers get an accelerator whose `available` is `false` and `/pipeline`
 * falls back to the Rust WASM codecs automatically.
 *
 * Determinism contract:
 * - Rust WASM codecs: bit-exact deterministic on every platform.
 * - WebGPU accelerator (opt-in): visually identical (≤ 1 LSB per channel on
 *   the parity tests) — floating-point rounding/FMA order differs per vendor.
 *
 * `probeWebGpu()` / `createWebGpuAccelerator()` reject software fallback
 * adapters (SwiftShader etc.) by default because they are slower than the
 * SIMD128 WASM path; pass `rejectFallbackAdapter: false` to allow them.
 */

import {
  CodecError,
  type RgbaImageInput,
  type ResizeFilter,
  type Uint8RgbaImage,
} from './types.js';
import { normalizeRgba } from './utils.js';

/** Limits reported by the accelerator (from `GPUDevice.limits`). */
export interface WebGpuLimits {
  maxDimension: number;
  maxBufferSize: number;
}

/** Why the accelerator / a pipeline run fell back to WASM. */
export type WebGpuFallbackReason =
  | 'unsupported'
  | 'software-adapter'
  | 'device-lost'
  | 'below-threshold'
  | 'exceeds-limits'
  | 'unsupported-op';

export interface WebGpuAcceleratorOptions {
  /** Share an existing `GPUDevice` (it is never destroyed by `dispose()`). */
  device?: GPUDevice;
  /** Minimum pixels for a single-op GPU run (default 2 000 000 ≈ 1080p). */
  minPixelsSingleOp?: number;
  /** Minimum pixels when ≥ 2 ops are chained in one GPU-resident run (default 500 000). */
  minPixelsChained?: number;
  /** `'auto'` (default) falls back to WASM quietly; `'strict'` throws `WEBGPU_UNAVAILABLE`. */
  fallback?: 'auto' | 'strict';
  /** Telemetry hook for fallbacks (`reason`, optional op name). */
  onFallback?: (reason: WebGpuFallbackReason, op?: string) => void;
  /** Reject `adapter.isFallbackAdapter` (software/SwiftShader) adapters (default `true`). */
  rejectFallbackAdapter?: boolean;
}

export interface WebGpuProbeOptions {
  /** Reject software fallback adapters (default `true`). */
  rejectFallbackAdapter?: boolean;
  /** Forwarded to `GPU.requestAdapter()`. */
  powerPreference?: GPUPowerPreference;
}

export interface WebGpuProbeResult {
  supported: boolean;
  isFallbackAdapter: boolean;
  reason?: 'no-navigator-gpu' | 'no-adapter' | 'software-adapter';
  limits: {
    maxStorageBufferBindingSize: number;
    maxBufferSize: number;
    maxComputeWorkgroupSizeX: number;
  } | null;
  adapterInfo?: { vendor: string; architecture: string; device: string; description: string } | null;
}

export interface WebGpuAccelerator {
  readonly available: boolean;
  readonly limits: WebGpuLimits | null;
  /** Release VRAM / destroy the `GPUDevice` (only if this accelerator created it). */
  dispose(): void;
  /** @internal used by `/pipeline` — never called by applications directly. */
  __runSteps?: (
    image: Uint8RgbaImage,
    steps: readonly unknown[],
  ) => Promise<{ image: Uint8RgbaImage; consumed: number } | null>;
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

type AdapterWithInfo = GPUAdapter & {
  isFallbackAdapter?: boolean;
  info?: { vendor?: string; architecture?: string; device?: string; description?: string };
};

function navigatorGpu(): GPU | undefined {
  try {
    return (globalThis.navigator as Navigator | undefined)?.gpu;
  } catch {
    return undefined;
  }
}

/**
 * Check WebGPU readiness without creating a device. When `rejectFallbackAdapter`
 * (default `true`) an adapter with `isFallbackAdapter === true` (SwiftShader,
 * software rasteriser) yields `{ supported: false, reason: 'software-adapter' }`
 * and `requestDevice()` is **not** called.
 */
export async function probeWebGpu(options: WebGpuProbeOptions = {}): Promise<WebGpuProbeResult> {
  const rejectFallback = options.rejectFallbackAdapter ?? true;
  const gpu = navigatorGpu();
  if (!gpu) {
    return { supported: false, isFallbackAdapter: false, reason: 'no-navigator-gpu', limits: null };
  }
  let adapter: AdapterWithInfo | null = null;
  try {
    adapter = (await gpu.requestAdapter(
      options.powerPreference ? { powerPreference: options.powerPreference } : {},
    )) as AdapterWithInfo | null;
  } catch {
    adapter = null;
  }
  if (!adapter) {
    return { supported: false, isFallbackAdapter: false, reason: 'no-adapter', limits: null };
  }
  const info = adapter.info;
  const adapterInfo = info
    ? {
        vendor: info.vendor ?? '',
        architecture: info.architecture ?? '',
        device: info.device ?? '',
        description: info.description ?? '',
      }
    : null;
  // Chromium can expose SwiftShader with `isFallbackAdapter === false` and only
  // name it in `adapter.info`; treat those software rasterisers the same way.
  const infoText = adapterInfo
    ? `${adapterInfo.vendor} ${adapterInfo.architecture} ${adapterInfo.device} ${adapterInfo.description}`.toLowerCase()
    : '';
  const looksSoftware = /swiftshader|llvmpipe|softpipe|software|basic render/.test(infoText);
  const isFallbackAdapter = adapter.isFallbackAdapter === true || looksSoftware;
  const lim = adapter.limits;
  const limits = {
    maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
    maxBufferSize: lim.maxBufferSize,
    maxComputeWorkgroupSizeX: lim.maxComputeWorkgroupSizeX,
  };
  if (isFallbackAdapter && rejectFallback) {
    return {
      supported: false,
      isFallbackAdapter: true,
      reason: 'software-adapter',
      limits: null,
      adapterInfo,
    };
  }
  return { supported: true, isFallbackAdapter, limits, adapterInfo };
}

// ---------------------------------------------------------------------------
// WGSL shaders (Phase 1)
// ---------------------------------------------------------------------------

const WORKGROUP = 128;
const UNIFORM_SLOT = 256;

/** WebGPU usage / map-mode bit flags (the DOM lib omits these constants). */
const GPUBufferUsage = {
  MAP_READ: 1,
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64,
  STORAGE: 128,
} as const;
const GPUMapMode = { READ: 1 } as const;

const PARAMS_DECL = /* wgsl */ `
struct Params { p0: vec4<f32>, p1: vec4<f32>, p2: vec4<f32>, p3: vec4<f32> };
@group(0) @binding(3) var<uniform> P: Params;
`;

const STD_DECL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> IN: array<f32>;
@group(0) @binding(1) var<storage, read_write> OUT: array<f32>;
`;

const HELPERS = /* wgsl */ `
fn st(i: u32, v: vec4<f32>) {
  let q = round(clamp(v, vec4<f32>(0.0), vec4<f32>(255.0)));
  let b = i * 4u;
  OUT[b] = q.x; OUT[b + 1u] = q.y; OUT[b + 2u] = q.z; OUT[b + 3u] = q.w;
}
fn premul(v: vec4<f32>) -> vec4<f32> {
  let a = v.a / 255.0;
  return vec4<f32>(v.r * a, v.g * a, v.b * a, v.a);
}
fn unpremul(p: vec4<f32>) -> vec4<f32> {
  if (p.a <= 0.0) { return vec4<f32>(0.0); }
  let s = 255.0 / p.a;
  return vec4<f32>(clamp(p.r, 0.0, p.a) * s, clamp(p.g, 0.0, p.a) * s, clamp(p.b, 0.0, p.a) * s, p.a);
}
`;

const LD_HELPERS = /* wgsl */ `
fn ld(x: i32, y: i32, w: i32, h: i32) -> vec4<f32> {
  let cx = clamp(x, 0, w - 1);
  let cy = clamp(y, 0, h - 1);
  let i = (u32(cy) * u32(w) + u32(cx)) * 4u;
  return vec4<f32>(IN[i], IN[i + 1u], IN[i + 2u], IN[i + 3u]);
}
`;

const SHADER_GRAY = `${PARAMS_DECL}${STD_DECL}${HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = u32(P.p0.x * P.p0.y);
  let i = gid.x;
  if (i >= n) { return; }
  let b = i * 4u;
  let v = vec4<f32>(IN[b], IN[b + 1u], IN[b + 2u], IN[b + 3u]);
  let l = round(0.2126 * v.r + 0.7152 * v.g + 0.0722 * v.b);
  st(i, vec4<f32>(l, l, l, v.a));
}`;

const SHADER_TRANSFORM = `${PARAMS_DECL}${STD_DECL}${HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dw = i32(P.p0.z);
  let dh = i32(P.p0.w);
  let i = gid.x;
  if (i >= u32(dw * dh)) { return; }
  let x = i32(i) % dw;
  let y = i32(i) / dw;
  let sx = i32(P.p1.x) + x * i32(P.p1.z) + y * i32(P.p1.w);
  let sy = i32(P.p1.y) + x * i32(P.p2.x) + y * i32(P.p2.y);
  if (sx < 0 || sy < 0 || sx >= i32(P.p0.x) || sy >= i32(P.p0.y)) {
    st(i, vec4<f32>(0.0));
    return;
  }
  let b = (u32(sy) * u32(P.p0.x) + u32(sx)) * 4u;
  st(i, vec4<f32>(IN[b], IN[b + 1u], IN[b + 2u], IN[b + 3u]));
}`;

const SHADER_BLUR_H = `${PARAMS_DECL}${STD_DECL}${HELPERS}${LD_HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(P.p0.x);
  let h = i32(P.p0.y);
  let r = i32(P.p0.z);
  let k2 = 2.0 * P.p2.x * P.p2.x;
  let i = gid.x;
  if (i >= u32(w * h)) { return; }
  let x = i32(i) % w;
  let y = i32(i) / w;
  var acc = vec4<f32>(0.0);
  var sw = 0.0;
  for (var k = -r; k <= r; k = k + 1) {
    let wt = exp(-f32(k * k) / k2);
    acc = acc + premul(ld(x + k, y, w, h)) * wt;
    sw = sw + wt;
  }
  let v = acc / sw;
  let b = i * 4u;
  OUT[b] = v.x; OUT[b + 1u] = v.y; OUT[b + 2u] = v.z; OUT[b + 3u] = v.w;
}`;

const SHADER_BLUR_V = `${PARAMS_DECL}${STD_DECL}${HELPERS}${LD_HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(P.p0.x);
  let h = i32(P.p0.y);
  let r = i32(P.p0.z);
  let k2 = 2.0 * P.p2.x * P.p2.x;
  let i = gid.x;
  if (i >= u32(w * h)) { return; }
  let x = i32(i) % w;
  let y = i32(i) / w;
  var acc = vec4<f32>(0.0);
  var sw = 0.0;
  for (var k = -r; k <= r; k = k + 1) {
    let wt = exp(-f32(k * k) / k2);
    acc = acc + ld(x, y + k, w, h) * wt;
    sw = sw + wt;
  }
  st(i, unpremul(acc / sw));
}`;

const SHADER_SHARPEN_V = `${PARAMS_DECL}
@group(0) @binding(0) var<storage, read> IN: array<f32>;
@group(0) @binding(1) var<storage, read_write> OUT: array<f32>;
@group(0) @binding(2) var<storage, read> AUX: array<f32>;
${HELPERS}${LD_HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(P.p0.x);
  let h = i32(P.p0.y);
  let r = i32(P.p0.z);
  let k2 = 2.0 * P.p2.x * P.p2.x;
  let amt = P.p2.y;
  let i = gid.x;
  if (i >= u32(w * h)) { return; }
  let x = i32(i) % w;
  let y = i32(i) / w;
  var acc = vec4<f32>(0.0);
  var sw = 0.0;
  for (var k = -r; k <= r; k = k + 1) {
    let wt = exp(-f32(k * k) / k2);
    acc = acc + ld(x, y + k, w, h) * wt;
    sw = sw + wt;
  }
  let blur = acc / sw;
  let b = i * 4u;
  let op = premul(vec4<f32>(AUX[b], AUX[b + 1u], AUX[b + 2u], AUX[b + 3u]));
  let m = vec4<f32>(
    clamp(op.r + amt * (op.r - blur.r), 0.0, op.a),
    clamp(op.g + amt * (op.g - blur.g), 0.0, op.a),
    clamp(op.b + amt * (op.b - blur.b), 0.0, op.a),
    op.a,
  );
  st(i, unpremul(m));
}`;

const SHADER_COMPOSITE = `${PARAMS_DECL}
@group(0) @binding(0) var<storage, read> IN: array<f32>;
@group(0) @binding(1) var<storage, read_write> OUT: array<f32>;
@group(0) @binding(2) var<storage, read> AUX: array<f32>;
${HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bw = i32(P.p0.x);
  let bh = i32(P.p0.y);
  let ow = i32(P.p0.z);
  let oh = i32(P.p0.w);
  let i = gid.x;
  if (i >= u32(bw * bh)) { return; }
  let x = i32(i) % bw;
  let y = i32(i) / bw;
  let b = i * 4u;
  let base = vec4<f32>(IN[b], IN[b + 1u], IN[b + 2u], IN[b + 3u]);
  let sx = x - i32(P.p1.x);
  let sy = y - i32(P.p1.y);
  if (sx < 0 || sy < 0 || sx >= ow || sy >= oh) { st(i, base); return; }
  let ob = (u32(sy) * u32(ow) + u32(sx)) * 4u;
  let ov = vec4<f32>(AUX[ob], AUX[ob + 1u], AUX[ob + 2u], AUX[ob + 3u]);
  let sa = ov.a / 255.0 * P.p2.x;
  if (sa <= 0.0) { st(i, base); return; }
  let da = base.a / 255.0;
  let oa = sa + da * (1.0 - sa);
  if (oa <= 0.0) { st(i, vec4<f32>(0.0)); return; }
  let inv = 1.0 / oa;
  let k = da * (1.0 - sa);
  st(i, vec4<f32>(
    (ov.r * sa + base.r * k) * inv,
    (ov.g * sa + base.g * k) * inv,
    (ov.b * sa + base.b * k) * inv,
    oa * 255.0,
  ));
}`;

const RESIZE_FNS = /* wgsl */ `
fn sinc(x: f32) -> f32 {
  if (abs(x) < 1e-8) { return 1.0; }
  let p = 3.141592653589793 * x;
  return sin(p) / p;
}
fn lanczos3(x: f32) -> f32 {
  let a = abs(x);
  if (a < 3.0) { return sinc(a) * sinc(a / 3.0); }
  return 0.0;
}
fn mitchell(x: f32) -> f32 {
  let a = abs(x);
  let B = 0.33333334;
  let C = 0.33333334;
  if (a < 1.0) { return ((12.0 - 9.0 * B - 6.0 * C) * a * a * a + (-18.0 + 12.0 * B + 6.0 * C) * a * a + (6.0 - 2.0 * B)) / 6.0; }
  if (a < 2.0) { return ((-B - 6.0 * C) * a * a * a + (6.0 * B + 30.0 * C) * a * a + (-12.0 * B - 48.0 * C) * a + (8.0 * B + 24.0 * C)) / 6.0; }
  return 0.0;
}
fn catmullrom(x: f32) -> f32 {
  let a = abs(x);
  if (a < 1.0) { return 1.5 * a * a * a - 2.5 * a * a + 1.0; }
  if (a < 2.0) { return -0.5 * a * a * a + 2.5 * a * a - 4.0 * a + 2.0; }
  return 0.0;
}
fn kernel(x: f32, kid: i32) -> f32 {
  if (kid == 0) { return lanczos3(x); }
  if (kid == 1) { return mitchell(x); }
  if (kid == 3) { return catmullrom(x); }
  return max(0.0, 1.0 - abs(x));
}
fn support(kid: i32) -> f32 {
  if (kid == 0) { return 3.0; }
  if (kid == 2) { return 1.0; }
  return 2.0;
}
fn s2l(c: f32) -> f32 {
  if (c <= 0.04045) { return c / 12.92; }
  return pow((c + 0.055) / 1.055, 2.4);
}
fn l2s(x: f32) -> f32 {
  let c = clamp(x, 0.0, 1.0);
  if (c <= 0.0031308) { return c * 12.92; }
  return 1.055 * pow(c, 0.41666667) - 0.055;
}
`;

const SHADER_RESIZE_H = `${PARAMS_DECL}${STD_DECL}${RESIZE_FNS}${LD_HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let sw = i32(P.p0.x);
  let sh = i32(P.p0.y);
  let dw = i32(P.p0.z);
  let kid = i32(P.p1.x);
  let lin = P.p1.y > 0.5;
  let i = gid.x;
  if (i >= u32(dw * sh)) { return; }
  let x = i32(i) % dw;
  let y = i32(i) / dw;
  let scale = f32(dw) / f32(sw);
  let widen = select(1.0, 1.0 / scale, scale < 1.0);
  let rad = support(kid) * widen;
  let center = (f32(x) + 0.5) / scale - 0.5;
  let lo = max(i32(ceil(center - rad)), 0);
  let hi = min(i32(floor(center + rad)), sw - 1);
  var acc = vec4<f32>(0.0);
  var swsum = 0.0;
  for (var j = lo; j <= hi; j = j + 1) {
    let wt = kernel((f32(j) - center) / widen, kid);
    var v = ld(j, y, sw, sh);
    if (lin) {
      let a = v.a / 255.0;
      v = vec4<f32>(s2l(v.r / 255.0) * a, s2l(v.g / 255.0) * a, s2l(v.b / 255.0) * a, a);
    } else {
      v = v / 255.0;
    }
    acc = acc + v * wt;
    swsum = swsum + wt;
  }
  let r = acc / swsum;
  let b = i * 4u;
  OUT[b] = r.x; OUT[b + 1u] = r.y; OUT[b + 2u] = r.z; OUT[b + 3u] = r.w;
}`;

const SHADER_RESIZE_V = `${PARAMS_DECL}${STD_DECL}${RESIZE_FNS}${HELPERS}
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(P.p0.x);
  let sh = i32(P.p0.y);
  let dh = i32(P.p0.w);
  let kid = i32(P.p1.x);
  let lin = P.p1.y > 0.5;
  let i = gid.x;
  if (i >= u32(w * dh)) { return; }
  let x = i32(i) % w;
  let y = i32(i) / w;
  let scale = f32(dh) / f32(sh);
  let widen = select(1.0, 1.0 / scale, scale < 1.0);
  let rad = support(kid) * widen;
  let center = (f32(y) + 0.5) / scale - 0.5;
  let lo = max(i32(ceil(center - rad)), 0);
  let hi = min(i32(floor(center + rad)), sh - 1);
  var acc = vec4<f32>(0.0);
  var swsum = 0.0;
  for (var j = lo; j <= hi; j = j + 1) {
    let wt = kernel((f32(j) - center) / widen, kid);
    let b = (u32(j) * u32(w) + u32(x)) * 4u;
    acc = acc + vec4<f32>(IN[b], IN[b + 1u], IN[b + 2u], IN[b + 3u]) * wt;
    swsum = swsum + wt;
  }
  let v = acc / swsum;
  if (lin) {
    let a = v.a;
    if (a > 1e-6) {
      let inv = 1.0 / a;
      st(i, vec4<f32>(l2s(v.r * inv) * 255.0, l2s(v.g * inv) * 255.0, l2s(v.b * inv) * 255.0, a * 255.0));
    } else {
      st(i, vec4<f32>(0.0, 0.0, 0.0, a * 255.0));
    }
  } else {
    st(i, v * 255.0);
  }
}`;

const SHADER_PACK = /* wgsl */ `
struct Params { p0: vec4<f32>, p1: vec4<f32>, p2: vec4<f32>, p3: vec4<f32> };
@group(0) @binding(0) var<storage, read> IN: array<f32>;
@group(0) @binding(1) var<storage, read_write> OUT: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@compute @workgroup_size(${WORKGROUP}) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = u32(P.p0.x);
  if (gid.x >= n) { return; }
  let b = gid.x * 4u;
  let r = u32(round(clamp(IN[b], 0.0, 255.0)));
  let g = u32(round(clamp(IN[b + 1u], 0.0, 255.0)));
  let bl = u32(round(clamp(IN[b + 2u], 0.0, 255.0)));
  let a = u32(round(clamp(IN[b + 3u], 0.0, 255.0)));
  OUT[gid.x] = r | (g << 8u) | (bl << 16u) | (a << 24u);
}`;

const SHADERS: Record<string, string> = {
  gray: SHADER_GRAY,
  transform: SHADER_TRANSFORM,
  blur_h: SHADER_BLUR_H,
  blur_v: SHADER_BLUR_V,
  sharpen_v: SHADER_SHARPEN_V,
  composite: SHADER_COMPOSITE,
  resize_h: SHADER_RESIZE_H,
  resize_v: SHADER_RESIZE_V,
  pack: SHADER_PACK,
};

// ---------------------------------------------------------------------------
// Pipeline cache: WeakMap<GPUDevice, Map<shaderKey, GPUComputePipeline>>
// ---------------------------------------------------------------------------

const PIPELINE_CACHE = new WeakMap<GPUDevice, Map<string, GPUComputePipeline>>();

function getPipeline(device: GPUDevice, key: string): GPUComputePipeline {
  let cache = PIPELINE_CACHE.get(device);
  if (!cache) {
    cache = new Map();
    PIPELINE_CACHE.set(device, cache);
  }
  let pipeline = cache.get(key);
  if (!pipeline) {
    const module = device.createShaderModule({ code: SHADERS[key] });
    pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    cache.set(key, pipeline);
  }
  return pipeline;
}

// ---------------------------------------------------------------------------
// Job planning (steps → GPU jobs + dims)
// ---------------------------------------------------------------------------

/** @internal normalized GPU job produced from a pipeline step. */
export type WebGpuJob =
  | { op: string; kind: 'resize'; dw: number; dh: number; filter: ResizeFilter | string; linear: boolean }
  | { op: string; kind: 'blur'; sigma: number }
  | { op: string; kind: 'sharpen'; sigma: number; amount: number }
  | { op: string; kind: 'grayscale' }
  | { op: string; kind: 'transform'; dw: number; dh: number; ox: number; oy: number; xx: number; xy: number; yx: number; yy: number }
  | { op: string; kind: 'composite'; overlay: Uint8Array; ow: number; oh: number; x: number; y: number; opacity: number };

type PlanResult =
  | { ok: true; jobs: WebGpuJob[]; width: number; height: number; maxPixels: number; consumed: number }
  | { ok: false; reason: WebGpuFallbackReason; op?: string };

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function clampFloatOpt(value: unknown, def: number, lo: number, hi: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return def;
  return Math.min(hi, Math.max(lo, value));
}

function planResize(
  width: number,
  height: number,
  options: Record<string, unknown>,
): { dw: number; dh: number } | null {
  const hasW = options.width !== undefined;
  const hasH = options.height !== undefined;
  if (!hasW && !hasH) return null;
  for (const v of [options.width, options.height]) {
    if (v === undefined) continue;
    if (!isInt(v) || v < 1 || v > 0xffff_ffff) return null;
  }
  if (hasW && hasH) return { dw: options.width as number, dh: options.height as number };
  if (!width || !height) return null;
  if (hasW) {
    const dw = options.width as number;
    return { dw, dh: Math.max(1, Math.round((dw * height) / width)) };
  }
  const dh = options.height as number;
  return { dw: Math.max(1, Math.round((dh * width) / height)), dh };
}

const GRAVITY_X: Record<string, 'left' | 'center' | 'right'> = {
  'top-left': 'left',
  top: 'center',
  'top-right': 'right',
  left: 'left',
  center: 'center',
  right: 'right',
  'bottom-left': 'left',
  bottom: 'center',
  'bottom-right': 'right',
};
const GRAVITY_Y: Record<string, 'top' | 'middle' | 'bottom'> = {
  'top-left': 'top',
  top: 'top',
  'top-right': 'top',
  left: 'middle',
  center: 'middle',
  right: 'middle',
  'bottom-left': 'bottom',
  bottom: 'bottom',
  'bottom-right': 'bottom',
};

function resolveGravityOffset(
  baseW: number,
  baseH: number,
  overlayW: number,
  overlayH: number,
  options: Record<string, unknown>,
): { x: number; y: number } | null {
  const gravity = options.gravity;
  const dx = options.x ?? 0;
  const dy = options.y ?? 0;
  if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy)) {
    return null;
  }
  if (gravity === undefined) return { x: Math.round(dx), y: Math.round(dy) };
  const gx = GRAVITY_X[gravity as string];
  const gy = GRAVITY_Y[gravity as string];
  if (!gx || !gy) return null;
  const baseX = gx === 'left' ? 0 : gx === 'center' ? Math.trunc((baseW - overlayW) / 2) : baseW - overlayW;
  const baseY = gy === 'top' ? 0 : gy === 'middle' ? Math.trunc((baseH - overlayH) / 2) : baseH - overlayH;
  return { x: Math.round(baseX + dx), y: Math.round(baseY + dy) };
}

function planRun(image: Uint8RgbaImage, steps: readonly unknown[]): PlanResult {
  let width = image.width;
  let height = image.height;
  let maxPixels = width * height;
  const jobs: WebGpuJob[] = [];
  let consumed = 0;
  const fail = (op: string): PlanResult =>
    consumed > 0
      ? { ok: true, jobs, width, height, maxPixels, consumed }
      : { ok: false, reason: 'unsupported-op', op };
  for (const raw of steps) {
    const step = raw as { op?: unknown; options?: unknown };
    const op = typeof step.op === 'string' ? step.op : '';
    const options = (step.options ?? {}) as Record<string, unknown>;
    switch (op) {
      case 'resize': {
        const target = planResize(width, height, options);
        if (!target) return fail(op);
        const filter = (options.filter ?? 'lanczos3') as string;
        if (!['lanczos3', 'mitchell', 'bilinear', 'catmullrom', 'catmull-rom'].includes(filter)) {
          return fail(op);
        }
        // The GPU resize matches the in-tree linear-light resampler (≤1 LSB).
        // The default sRGB resize uses fast_image_resize's fixed-point
        // kernels, which differ by more than 1 LSB from a float-shader
        // implementation — those steps fall back to WASM instead.
        const linear = options.linearLight === true;
        if (!linear) return fail(op);
        width = target.dw;
        height = target.dh;
        maxPixels = Math.max(maxPixels, width * height);
        jobs.push({ op, kind: 'resize', dw: width, dh: height, filter, linear });
        break;
      }
      case 'blur': {
        const sigma = clampFloatOpt(options.sigma, 0, 0, 64);
        if (sigma <= 0) break;
        jobs.push({ op, kind: 'blur', sigma });
        break;
      }
      case 'sharpen': {
        const sigma = clampFloatOpt(options.sigma, 1, 0.1, 10);
        const amount = clampFloatOpt(options.amount, 1, 0, 10);
        if (amount <= 0) break;
        jobs.push({ op, kind: 'sharpen', sigma, amount });
        break;
      }
      case 'grayscale': {
        jobs.push({ op, kind: 'grayscale' });
        break;
      }
      case 'rotate': {
        const deg = options.degrees;
        if (deg !== 90 && deg !== 180 && deg !== 270) return fail(op);
        const sw = width;
        const sh = height;
        let j: WebGpuJob;
        if (deg === 90) {
          j = { op, kind: 'transform', dw: sh, dh: sw, ox: 0, oy: sh - 1, xx: 0, xy: 1, yx: -1, yy: 0 };
          width = sh;
          height = sw;
        } else if (deg === 180) {
          j = { op, kind: 'transform', dw: sw, dh: sh, ox: sw - 1, oy: sh - 1, xx: -1, xy: 0, yx: 0, yy: -1 };
        } else {
          j = { op, kind: 'transform', dw: sh, dh: sw, ox: sw - 1, oy: 0, xx: 0, xy: -1, yx: 1, yy: 0 };
          width = sh;
          height = sw;
        }
        jobs.push(j);
        break;
      }
      case 'flip': {
        const axis = options.axis ?? 'horizontal';
        if (axis !== 'horizontal' && axis !== 'vertical') return fail(op);
        const j: WebGpuJob =
          axis === 'vertical'
            ? { op, kind: 'transform', dw: width, dh: height, ox: 0, oy: height - 1, xx: 1, xy: 0, yx: 0, yy: -1 }
            : { op, kind: 'transform', dw: width, dh: height, ox: width - 1, oy: 0, xx: -1, xy: 0, yx: 0, yy: 1 };
        jobs.push(j);
        break;
      }
      case 'crop': {
        const { x, y, width: cw, height: ch } = options;
        if (!isInt(x) || !isInt(y) || !isInt(cw) || !isInt(ch)) return fail(op);
        if (x < 0 || y < 0 || cw < 1 || ch < 1 || x + cw > width || y + ch > height) {
          return fail(op);
        }
        jobs.push({ op, kind: 'transform', dw: cw, dh: ch, ox: x, oy: y, xx: 1, xy: 0, yx: 0, yy: 1 });
        width = cw;
        height = ch;
        break;
      }
      case 'composite': {
        const overlay = options.overlay as RgbaImageInput | undefined;
        if (overlay === undefined || overlay === null) return fail(op);
        let ov: Uint8RgbaImage;
        try {
          ov = normalizeRgba(overlay);
        } catch {
          return fail(op);
        }
        const off = resolveGravityOffset(width, height, ov.width, ov.height, options);
        if (!off) return fail(op);
        const opacity = clampFloatOpt(options.opacity, 1, 0, 1);
        maxPixels = Math.max(maxPixels, ov.width * ov.height);
        jobs.push({
          op,
          kind: 'composite',
          overlay: ov.rgba,
          ow: ov.width,
          oh: ov.height,
          x: off.x,
          y: off.y,
          opacity,
        });
        break;
      }
      default:
        return fail(op);
    }
    consumed++;
  }
  return { ok: true, jobs, width, height, maxPixels, consumed };
}

function toF32(rgba: Uint8Array): Float32Array {
  const out = new Float32Array(rgba.length);
  for (let i = 0; i < rgba.length; i++) out[i] = rgba[i];
  return out;
}

function kernelId(filter: string): number {
  if (filter === 'lanczos3') return 0;
  if (filter === 'mitchell') return 1;
  if (filter === 'catmullrom' || filter === 'catmull-rom') return 3;
  return 2;
}

interface PassSpec {
  shader: string;
  input: GPUBuffer;
  output: GPUBuffer;
  aux?: GPUBuffer;
  outU32?: boolean;
  params: number[];
  dispatch: number;
}

/**
 * Execute a planned GPU-resident run: one upload, one command encoder, one
 * readback. All per-run buffers are destroyed in `finally`.
 */
async function executeGpuRun(
  device: GPUDevice,
  image: Uint8RgbaImage,
  plan: Extract<PlanResult, { ok: true }>,
): Promise<Uint8RgbaImage> {
  const limits = device.limits;
  const maxBytes = plan.maxPixels * 16;
  if (maxBytes > limits.maxStorageBufferBindingSize || maxBytes > limits.maxBufferSize) {
    throw new GpuPlanError('exceeds-limits');
  }
  if (Math.ceil(plan.maxPixels / WORKGROUP) > limits.maxComputeWorkgroupsPerDimension) {
    throw new GpuPlanError('exceeds-limits');
  }

  const created: GPUBuffer[] = [];
  const makeBuf = (size: number, usage: number): GPUBuffer => {
    const buf = device.createBuffer({ size, usage });
    created.push(buf);
    return buf;
  };

  try {
    const usageWork = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const bufA = makeBuf(maxBytes, usageWork);
    const bufB = makeBuf(maxBytes, usageWork);
    let tmp: GPUBuffer | null = null;
    const maxPasses = 256;
    const uniformBytes = UNIFORM_SLOT * maxPasses;
    const uniformBuf = makeBuf(uniformBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const overlays: GPUBuffer[] = [];

    // Upload the source image once.
    device.queue.writeBuffer(bufA, 0, toF32(image.rgba));

    let cur = bufA;
    let width = image.width;
    let height = image.height;
    const passes: PassSpec[] = [];

    const pickOut = (): GPUBuffer => (cur === bufA ? bufB : bufA);
    const opposite = (b: GPUBuffer): GPUBuffer => (b === bufA ? bufB : bufA);

    for (const job of plan.jobs) {
      const pixels = width * height;
      switch (job.kind) {
        case 'grayscale': {
          const out = pickOut();
          passes.push({
            shader: 'gray',
            input: cur,
            output: out,
            params: [width, height, 0, 0],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          cur = out;
          break;
        }
        case 'transform': {
          const out = pickOut();
          passes.push({
            shader: 'transform',
            input: cur,
            output: out,
            params: [width, height, job.dw, job.dh, job.ox, job.oy, job.xx, job.xy, job.yx, job.yy],
            dispatch: Math.ceil((job.dw * job.dh) / WORKGROUP),
          });
          cur = out;
          width = job.dw;
          height = job.dh;
          break;
        }
        case 'composite': {
          const ovFloats = toF32(job.overlay);
          const ovBuf = makeBuf(job.overlay.length * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(ovBuf, 0, ovFloats);
          overlays.push(ovBuf);
          const out = pickOut();
          passes.push({
            shader: 'composite',
            input: cur,
            output: out,
            aux: ovBuf,
            params: [width, height, job.ow, job.oh, job.x, job.y, 0, 0, job.opacity],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          cur = out;
          break;
        }
        case 'blur': {
          const radius = Math.max(1, Math.ceil(3 * job.sigma));
          const mid = pickOut();
          passes.push({
            shader: 'blur_h',
            input: cur,
            output: mid,
            params: [width, height, radius, 0, 0, 0, 0, 0, job.sigma],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          passes.push({
            shader: 'blur_v',
            input: mid,
            output: cur,
            params: [width, height, radius, 0, 0, 0, 0, 0, job.sigma],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          break;
        }
        case 'sharpen': {
          const radius = Math.max(1, Math.ceil(3 * job.sigma));
          if (!tmp) tmp = makeBuf(maxBytes, usageWork);
          const mid = opposite(cur);
          passes.push({
            shader: 'blur_h',
            input: cur,
            output: mid,
            params: [width, height, radius, 0, 0, 0, 0, 0, job.sigma],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          passes.push({
            shader: 'sharpen_v',
            input: mid,
            output: tmp,
            aux: cur,
            params: [width, height, radius, 0, 0, 0, 0, 0, job.sigma, job.amount],
            dispatch: Math.ceil(pixels / WORKGROUP),
          });
          cur = tmp;
          break;
        }
        case 'resize': {
          const kid = kernelId(job.filter);
          const lin = job.linear ? 1 : 0;
          const mid = opposite(cur);
          passes.push({
            shader: 'resize_h',
            input: cur,
            output: mid,
            params: [width, height, job.dw, job.dh, kid, lin, 0, 0],
            dispatch: Math.ceil((job.dw * height) / WORKGROUP),
          });
          passes.push({
            shader: 'resize_v',
            input: mid,
            output: cur,
            params: [job.dw, height, job.dw, job.dh, kid, lin, 0, 0],
            dispatch: Math.ceil((job.dw * job.dh) / WORKGROUP),
          });
          width = job.dw;
          height = job.dh;
          break;
        }
      }
    }

    const outPixels = width * height;
    const packBuf = makeBuf(outPixels * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    passes.push({
      shader: 'pack',
      input: cur,
      output: packBuf,
      outU32: true,
      params: [outPixels, 0, 0, 0, 0, 0, 0, 0],
      dispatch: Math.ceil(outPixels / WORKGROUP),
    });
    const staging = device.createBuffer({
      size: Math.max(4, outPixels * 4),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    created.push(staging);

    if (passes.length > maxPasses) {
      throw new GpuPlanError('exceeds-limits');
    }
    const uniformData = new Float32Array(uniformBytes / 4);
    const encoder = device.createCommandEncoder();
    for (let p = 0; p < passes.length; p++) {
      const pass = passes[p];
      const base = (p * UNIFORM_SLOT) / 4;
      const words = Math.min(16, pass.params.length);
      for (let w = 0; w < words; w++) uniformData[base + w] = pass.params[w];
      for (let w = words; w < 16; w++) uniformData[base + w] = 0;
    }
    device.queue.writeBuffer(uniformBuf, 0, uniformData);

    for (let p = 0; p < passes.length; p++) {
      const pass = passes[p];
      const pipeline = getPipeline(device, pass.shader);
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: pass.input } },
        { binding: 1, resource: { buffer: pass.output } },
        { binding: 3, resource: { buffer: uniformBuf, offset: p * UNIFORM_SLOT, size: 64 } },
      ];
      if (pass.aux) entries.push({ binding: 2, resource: { buffer: pass.aux } });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries,
      });
      const cpass = encoder.beginComputePass();
      cpass.setPipeline(pipeline);
      cpass.setBindGroup(0, bindGroup);
      cpass.dispatchWorkgroups(pass.dispatch);
      cpass.end();
    }
    encoder.copyBufferToBuffer(packBuf, 0, staging, 0, outPixels * 4);
    device.queue.submit([encoder.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(staging.getMappedRange()).slice();
    staging.unmap();
    return { rgba: mapped, width, height };
  } finally {
    for (const buf of created) {
      try {
        buf.destroy();
      } catch {
        /* already destroyed */
      }
    }
  }
}

/** @internal thrown when a plan cannot fit the device limits. */
class GpuPlanError extends Error {
  constructor(readonly reason: WebGpuFallbackReason) {
    super(reason);
  }
}

// ---------------------------------------------------------------------------
// Accelerator
// ---------------------------------------------------------------------------

/**
 * Create a WebGPU accelerator for `/pipeline` (`fromRgba(img, { accelerator })`).
 *
 * Never throws in `fallback: 'auto'` (the default): when WebGPU is missing,
 * only software adapters exist (`rejectFallbackAdapter: true`), or no device
 * can be created, the returned accelerator has `available = false` and
 * `onFallback(reason)` has been called. With `fallback: 'strict'` the failure
 * throws `CodecError` with `code: 'WEBGPU_UNAVAILABLE'`.
 */
export async function createWebGpuAccelerator(
  options: WebGpuAcceleratorOptions = {},
): Promise<WebGpuAccelerator> {
  const fallback = options.fallback ?? 'auto';
  const onFallback = options.onFallback;
  const strict = (reason: string): never => {
    throw new CodecError('WEBGPU_UNAVAILABLE', `WebGPU unavailable (${reason})`);
  };
  const unavailable = (reason: WebGpuFallbackReason): WebGpuAccelerator => {
    if (fallback === 'strict') strict(reason);
    onFallback?.(reason);
    return {
      available: false,
      limits: null,
      dispose() {},
    };
  };

  let device: GPUDevice | null = options.device ?? null;
  let ownsDevice = false;
  if (!device) {
    const probe = await probeWebGpu({
      rejectFallbackAdapter: options.rejectFallbackAdapter ?? true,
    });
    if (!probe.supported) {
      return unavailable(probe.reason === 'software-adapter' ? 'software-adapter' : 'unsupported');
    }
    const gpu = navigatorGpu();
    if (!gpu) return unavailable('unsupported');
    try {
      const adapter = await gpu.requestAdapter();
      if (!adapter) return unavailable('unsupported');
      device = await adapter.requestDevice();
      ownsDevice = true;
    } catch {
      return unavailable('unsupported');
    }
  }
  const dev = device;
  const limits: WebGpuLimits = {
    maxDimension: dev.limits.maxTextureDimension2D,
    maxBufferSize: dev.limits.maxBufferSize,
  };
  let available = true;
  let disposed = false;
  const minSingle = options.minPixelsSingleOp ?? 2_000_000;
  const minChained = options.minPixelsChained ?? 500_000;

  void dev.lost
    .then((info: GPUDeviceLostInfo) => {
      if (info.reason === 'destroyed' || disposed) return;
      available = false;
      onFallback?.('device-lost');
    })
    .catch(() => {});

  return {
    get available(): boolean {
      return available && !disposed;
    },
    get limits(): WebGpuLimits | null {
      return limits;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      available = false;
      if (ownsDevice) {
        try {
          dev.destroy();
        } catch {
          /* already gone */
        }
      }
    },
    async __runSteps(
      image: Uint8RgbaImage,
      steps: readonly unknown[],
    ): Promise<{ image: Uint8RgbaImage; consumed: number } | null> {
      if (!available || disposed) return null;
      const plan = planRun(image, steps);
      if (!plan.ok) {
        onFallback?.(plan.reason, plan.op);
        return null;
      }
      if (plan.jobs.length === 0) {
        // every planned op was a no-op (sigma 0, amount 0, opacity 0, …)
        return {
          image: { rgba: image.rgba.slice(), width: image.width, height: image.height },
          consumed: plan.consumed,
        };
      }
      const pixels = image.width * image.height;
      const threshold = plan.jobs.length === 1 ? minSingle : minChained;
      if (pixels < threshold) {
        onFallback?.('below-threshold', plan.jobs[0]?.op);
        return null;
      }
      try {
        const out = await executeGpuRun(dev, image, plan);
        return { image: out, consumed: plan.consumed };
      } catch (error) {
        if (error instanceof GpuPlanError) {
          onFallback?.(error.reason, plan.jobs[0]?.op);
          return null;
        }
        // Device lost / validation failure: report and let the pipeline run WASM.
        onFallback?.('device-lost', plan.jobs[0]?.op);
        return null;
      }
    },
  };
}
