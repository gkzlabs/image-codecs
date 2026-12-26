#!/usr/bin/env node
// Isolated Node worker: one subprocess per candidate/case measurement so WASM
// linear memory and V8 heaps start clean. Prints a single __RESULT__ JSON line.
//
// Invoked by run-node.mjs as:
//   /usr/bin/time -l node worker-child.mjs <job-json>
// job: { candidate, inputPath, width, height, options, outPath }
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

if (!globalThis.ImageData) {
  // jsquash resize constructs ImageData; Emscripten glues polyfill too, but do it early.
  globalThis.ImageData = class ImageData {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const NM = join(here, 'node_modules');
const url = (p) => pathToFileURL(p).href;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Component list per candidate. Every component exposes an init(module) hook
// (gkzlabs v0.6.2 init(source), jsquash init/initResize) so compile and
// instantiate can be timed separately from the first encode.
const COMPONENTS = {
  'gkzlabs-avif': [{ entry: join(ROOT, 'dist/avif.js'), wasm: join(ROOT, 'dist/wasm/avif/avif_bg.wasm'), initName: 'init' }],
  'gkzlabs-jpeg': [{ entry: join(ROOT, 'dist/jpeg.js'), wasm: join(ROOT, 'dist/wasm/jpeg/jpeg_bg.wasm'), initName: 'init' }],
  'gkzlabs-png-l1': [{ entry: join(ROOT, 'dist/png.js'), wasm: join(ROOT, 'dist/wasm/png/png_bg.wasm'), initName: 'init' }],
  'gkzlabs-png-l2': [{ entry: join(ROOT, 'dist/png.js'), wasm: join(ROOT, 'dist/wasm/png/png_bg.wasm'), initName: 'init' }],
  'gkzlabs-png-quantize': [
    { entry: join(ROOT, 'dist/png.js'), wasm: join(ROOT, 'dist/wasm/png/png_bg.wasm'), initName: 'init' },
    { entry: join(ROOT, 'dist/quantize.js'), wasm: join(ROOT, 'dist/wasm/quantize/quantize_bg.wasm'), initName: 'init' },
  ],
  'gkzlabs-resize': [{ entry: join(ROOT, 'dist/resize.js'), wasm: join(ROOT, 'dist/wasm/resize/resize_bg.wasm'), initName: 'init' }],
  'gkzlabs-resize-linear': [{ entry: join(ROOT, 'dist/resize.js'), wasm: join(ROOT, 'dist/wasm/resize/resize_bg.wasm'), initName: 'init' }],
  'jsquash-avif': [{ entry: join(NM, '@jsquash/avif/encode.js'), wasm: join(NM, '@jsquash/avif/codec/enc/avif_enc.wasm'), initName: 'init' }],
  'jsquash-jpeg': [{ entry: join(NM, '@jsquash/jpeg/encode.js'), wasm: join(NM, '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'), initName: 'init' }],
  'jsquash-png': [{ entry: join(NM, '@jsquash/png/encode.js'), wasm: join(NM, '@jsquash/png/codec/pkg/squoosh_png_bg.wasm'), initName: 'init' }],
  'jsquash-png-oxipng': [
    { entry: join(NM, '@jsquash/png/encode.js'), wasm: join(NM, '@jsquash/png/codec/pkg/squoosh_png_bg.wasm'), initName: 'init' },
    { entry: join(NM, '@jsquash/oxipng/optimise.js'), wasm: join(NM, '@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm'), initName: 'init' },
  ],
  'jsquash-resize': [{ entry: join(NM, '@jsquash/resize/index.js'), wasm: join(NM, '@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm'), initName: 'initResize' }],
};

const GLUES = {
  'gkzlabs-avif': [join(ROOT, 'dist/wasm/avif/avif.js')],
  'gkzlabs-jpeg': [join(ROOT, 'dist/wasm/jpeg/jpeg.js')],
  'gkzlabs-png-l1': [join(ROOT, 'dist/wasm/png/png.js')],
  'gkzlabs-png-l2': [join(ROOT, 'dist/wasm/png/png.js')],
  'gkzlabs-png-quantize': [join(ROOT, 'dist/wasm/png/png.js'), join(ROOT, 'dist/wasm/quantize/quantize.js')],
  'gkzlabs-resize': [join(ROOT, 'dist/wasm/resize/resize.js')],
  'gkzlabs-resize-linear': [join(ROOT, 'dist/wasm/resize/resize.js')],
};

async function measureWasmMemories(candidate) {
  const glues = GLUES[candidate];
  if (!glues) return null;
  let total = 0;
  for (const g of glues) {
    const mod = await import(url(g));
    const exports = await mod.default(); // already initialised by the codec -> returns cached exports
    total += exports?.memory?.buffer?.byteLength ?? 0;
  }
  return total;
}

async function importComponent(comp) {
  const mod = await import(url(comp.entry));
  return mod;
}

async function encodeWith(candidate, mods, img, options) {
  const gimg = { rgba: img.rgba, width: img.width, height: img.height };
  const timg = { data: img.rgba, width: img.width, height: img.height };
  switch (candidate) {
    case 'gkzlabs-avif':
      return mods[0].encodeAvif(gimg, options);
    case 'gkzlabs-jpeg':
      return mods[0].encodeJpeg(gimg, options);
    case 'gkzlabs-png-l1':
    case 'gkzlabs-png-l2':
      return mods[0].encodePng(gimg, options);
    case 'gkzlabs-png-quantize':
      return mods[0].encodePng(gimg, options);
    case 'gkzlabs-resize':
    case 'gkzlabs-resize-linear':
      return mods[0].resizeRgba(gimg, options);
    case 'jsquash-avif':
      return mods[0].default(timg, options);
    case 'jsquash-jpeg':
      return mods[0].default(timg, options);
    case 'jsquash-png':
      return mods[0].default(timg, options).then((b) => new Uint8Array(b));
    case 'jsquash-png-oxipng': {
      const png = new Uint8Array(await mods[0].default(timg, {}));
      return new Uint8Array(await mods[1].default(png, options));
    }
    case 'jsquash-resize': {
      const out = await mods[0].default(timg, options);
      return { __rgba: true, rgba: new Uint8Array(out.data.buffer, out.data.byteOffset, out.data.byteLength), width: out.width, height: out.height };
    }
    default:
      throw new Error(`unknown candidate ${candidate}`);
  }
}

function normalizeOutput(out) {
  if (out && out.__rgba) return { bytes: null, rgba: Buffer.from(out.rgba), width: out.width, height: out.height };
  if (out && out.rgba && typeof out.width === 'number') {
    return { bytes: null, rgba: Buffer.from(out.rgba.buffer, out.rgba.byteOffset, out.rgba.byteLength), width: out.width, height: out.height };
  }
  const bytes = out instanceof Uint8Array ? out : new Uint8Array(out);
  return { bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), rgba: null, width: null, height: null };
}

async function main() {
  const job = JSON.parse(process.argv[2] ?? '{}');
  const { candidate, inputPath, width, height, options = {}, outPath, warmups = 0 } = job;
  const comps = COMPONENTS[candidate];
  if (!comps) throw new Error(`unknown candidate ${candidate}`);
  if (!inputPath || !width || !height) throw new Error('job requires inputPath, width, height');

  const raw = readFileSync(inputPath);
  if (raw.length !== width * height * 4) {
    throw new Error(`input length ${raw.length} != ${width}x${height}x4`);
  }
  const rgba = new Uint8Array(raw);
  const tStart = performance.now();

  // 1) import glue
  const phase = {};
  let t = performance.now();
  const mods = [];
  for (const comp of comps) mods.push(await importComponent(comp));
  phase.importMs = performance.now() - t;

  // 2) read + compile wasm (cold start is import + read + compile + init)
  t = performance.now();
  const wasmBytes = [];
  for (const comp of comps) wasmBytes.push(readFileSync(comp.wasm));
  phase.readMs = performance.now() - t;
  t = performance.now();
  const compiled = [];
  for (const b of wasmBytes) compiled.push(await WebAssembly.compile(b));
  phase.compileMs = performance.now() - t;

  // 3) instantiate
  t = performance.now();
  for (let i = 0; i < comps.length; i++) {
    const fn = mods[i][comps[i].initName];
    if (typeof fn !== 'function') throw new Error(`${candidate}: missing ${comps[i].initName} export`);
    await fn(compiled[i]);
  }
  phase.instantiateMs = performance.now() - t;

  // 4) first encode (cold), then optional warm runs
  const img = { rgba, width, height };
  t = performance.now();
  const firstOut = normalizeOutput(await encodeWith(candidate, mods, img, options));
  phase.firstEncodeMs = performance.now() - t;

  const warmMs = [];
  let last = firstOut;
  for (let i = 0; i < warmups; i++) {
    t = performance.now();
    last = normalizeOutput(await encodeWith(candidate, mods, img, options));
    warmMs.push(performance.now() - t);
  }

  if (outPath) {
    if (last.bytes) writeFileSync(outPath, last.bytes);
    else writeFileSync(outPath.replace(/\.[^.]+$/, '') + '.rgba', last.rgba);
  }
  const outBuf = last.bytes ?? last.rgba;
  const wasmMemoryBytes = await measureWasmMemories(candidate);
  const rss = process.memoryUsage();
  const ru = process.resourceUsage();
  const result = {
    candidate,
    options,
    phase,
    importCompileMs: phase.importMs + phase.readMs + phase.compileMs + phase.instantiateMs,
    firstEncodeMs: phase.firstEncodeMs,
    warmMs,
    totalColdMs: performance.now() - tStart,
    outputKind: last.bytes ? 'bytes' : 'rgba',
    outputBytes: last.bytes ? last.bytes.length : null,
    outputWidth: last.width ?? width,
    outputHeight: last.height ?? height,
    outputSha256: sha256(outBuf),
    wasmMemoryBytes,
    outPath: outPath ? (last.bytes ? outPath : outPath.replace(/\.[^.]+$/, '') + '.rgba') : null,
    memory: {
      rssBefore: null,
      rssAfter: rss.rss,
      external: rss.external,
      arrayBuffers: rss.arrayBuffers,
      maxRssResourceUsage: ru.maxRSS,
      // Linux reports KiB, macOS bytes — parent uses /usr/bin/time -l on macOS.
      maxRssUnit: process.platform === 'darwin' ? 'bytes-or-kb (prefer time -l)' : 'KiB',
    },
  };
  console.log('__RESULT__' + JSON.stringify(result));
}

main().catch((err) => {
  console.error('__ERROR__' + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});
