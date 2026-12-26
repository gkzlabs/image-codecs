#!/usr/bin/env node
// Node.js benchmark runner. Measured ops run in an isolated subprocess per
// candidate (`/usr/bin/time -l node worker-child.mjs`) so WASM linear memory
// and V8 heaps start clean; peak RSS is parsed from /usr/bin/time where available.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureQuality } from './quality.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, 'worker-child.mjs');
const cacheDir = join(here, '.cache');
export const NODE_CANDIDATES = {
  'gkzlabs-avif': { task: 'avif', format: 'avif', options: { quality: 75, speed: 6 } },
  'jsquash-avif': { task: 'avif', format: 'avif', options: { quality: 75, speed: 6 } },
  'gkzlabs-jpeg': { task: 'jpeg', format: 'jpeg', options: { quality: 80, progressive: true } },
  'jsquash-jpeg': { task: 'jpeg', format: 'jpeg', options: { quality: 80, progressive: true } },
  'gkzlabs-png-l1': { task: 'png', format: 'png', options: { level: 1 } },
  'gkzlabs-png-l2': { task: 'png', format: 'png', options: { level: 2 } },
  'jsquash-png': { task: 'png', format: 'png', options: {} },
  'jsquash-png-oxipng': { task: 'png', format: 'png', options: { level: 2 } },
  'gkzlabs-resize': {
    task: 'resize',
    format: 'rgba',
    options: { width: 320, height: 180, filter: 'lanczos3' },
  },
  'jsquash-resize': {
    task: 'resize',
    format: 'rgba',
    options: {
      width: 320,
      height: 180,
      method: 'lanczos3',
      fitMethod: 'stretch',
      premultiply: true,
      linearRGB: false,
    },
  },
  'gkzlabs-png-quantize': {
    task: 'quantize',
    format: 'png',
    options: { colors: 256, dither: 'floyd-steinberg', level: 1 },
    capabilityOnly: true,
  },
  'gkzlabs-resize-linear': {
    task: 'resize-linear',
    format: 'rgba',
    options: { width: 320, height: 180, filter: 'lanczos3', linearLight: true },
    capabilityOnly: true,
  },
};

/** Crop a deterministic 480x270 smoke tile from the 1920x1080 photo RGBA. */
export function ensureSmokeInput() {
  const srcPath = join(here, 'corpus/.cache/photo-1920x1080.rgba');
  if (!existsSync(srcPath)) {
    throw new Error('Corpus cache missing — run `node corpus/prepare.mjs` first');
  }
  const outPath = join(cacheDir, 'smoke-480x270.rgba');
  const metaPath = join(cacheDir, 'smoke-480x270.json');
  if (existsSync(outPath) && existsSync(metaPath)) {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (meta.sha256 === createHash('sha256').update(readFileSync(outPath)).digest('hex')) {
      return { path: outPath, width: 480, height: 270, ...meta };
    }
  }
  const src = readFileSync(srcPath);
  const SW = 1920;
  const W = 480;
  const H = 270;
  const offX = 200;
  const offY = 100;
  const rgba = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    const s = ((y + offY) * SW + offX) * 4;
    const d = y * W * 4;
    src.copy(rgba, d, s, s + W * 4);
  }
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(outPath, rgba);
  const meta = {
    width: W,
    height: H,
    sha256: createHash('sha256').update(rgba).digest('hex'),
    source: 'photo-1920x1080.rgba',
    crop: { x: offX, y: offY, width: W, height: H },
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  return { path: outPath, ...meta };
}

function cropRgbaFile(srcPath, srcWidth, outPath, crop) {
  const src = readFileSync(srcPath);
  const { x, y, width, height } = crop;
  const rgba = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const s = ((row + y) * srcWidth + x) * 4;
    src.copy(rgba, row * width * 4, s, s + width * 4);
  }
  writeFileSync(outPath, rgba);
  return { path: outPath, width, height, sha256: createHash('sha256').update(rgba).digest('hex') };
}

/** Deterministic 480x270 crop of the UI fixture (includes transparent + semi-transparent pixels). */
export function ensureUiSmokeInput() {
  const srcPath = join(here, 'corpus/.cache/ui-1920x1080.rgba');
  if (!existsSync(srcPath)) throw new Error('Corpus cache missing — run `node corpus/prepare.mjs` first');
  const outPath = join(cacheDir, 'smoke-ui-480x270.rgba');
  const metaPath = join(cacheDir, 'smoke-ui-480x270.json');
  if (existsSync(outPath) && existsSync(metaPath)) {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (meta.sha256 === createHash('sha256').update(readFileSync(outPath)).digest('hex')) {
      return { ...meta, path: outPath };
    }
  }
  const meta = cropRgbaFile(srcPath, 1920, outPath, { x: 0, y: 0, width: 480, height: 270 });
  writeFileSync(metaPath, JSON.stringify({ ...meta, source: 'ui-1920x1080.rgba', crop: { x: 0, y: 0, width: 480, height: 270 } }, null, 2) + '\n');
  return { ...meta, source: 'ui-1920x1080.rgba' };
}

function parseMaxRss(stderr, workerResult) {
  if (process.platform === 'darwin') {
    const m = /(\d+)\s+maximum resident set size/.exec(stderr);
    if (m) return { bytes: Number(m[1]), source: '/usr/bin/time -l (bytes)' };
  }
  if (process.platform === 'linux') {
    const m = /(\d+)\s+maximum resident set size/.exec(stderr);
    if (m) return { bytes: Number(m[1]) * 1024, source: '/usr/bin/time -v (KiB→bytes)' };
  }
  const raw = workerResult?.memory?.maxRssResourceUsage ?? null;
  if (raw) {
    // Node's resourceUsage().maxRSS is documented as kilobytes on all platforms
    return { bytes: raw * 1024, source: 'process.resourceUsage().maxRSS (KiB)' };
  }
  return { bytes: null, source: 'unavailable' };
}

/**
 * Run one candidate encode in a fresh Node subprocess.
 * Returns { candidate, result, peakRss, stderrTail }.
 */
export function runNodeJob(candidate, { inputPath, width, height, options = {}, warmups = 0, tag = 'smoke' }) {
  const cfg = NODE_CANDIDATES[candidate];
  if (!cfg) return { error: `unknown Node candidate ${candidate}` };
  const outDir = join(cacheDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, `${tag}-${candidate}.bin`);
  const job = { candidate, inputPath, width, height, options: options ?? cfg.options, outPath, warmups };
  const useTime = existsSync('/usr/bin/time');
  const timeArgs = process.platform === 'darwin' ? ['-l'] : ['-v'];
  const args = useTime
    ? [...timeArgs, process.execPath, worker, JSON.stringify(job)]
    : [process.execPath, worker, JSON.stringify(job)];
  const proc = useTime
    ? spawnSync('/usr/bin/time', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    : spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const stdout = proc.stdout ?? '';
  const stderr = proc.stderr ?? '';
  const line = stdout.split('\n').find((l) => l.startsWith('__RESULT__'));
  if (proc.status !== 0 || !line) {
    return {
      error: `worker failed (exit ${proc.status}): ${(stderr || stdout).slice(-600)}`,
      stderrTail: stderr.slice(-400),
    };
  }
  const result = JSON.parse(line.slice('__RESULT__'.length));
  const peak = parseMaxRss(stderr, result);
  result.peakRss = peak;
  result.stderrTail = stderr.split('\n').filter((l) => /maximum resident|real|user|sys/.test(l)).join('\n');
  return { candidate, result };
}

// ---- smoke-time decoder (jsquash decoders; same decoder for every output) --------
let decodersPromise = null;
async function getDecoders() {
  if (!decodersPromise) {
    decodersPromise = (async () => {
      const NM = join(here, 'node_modules');
      const compile = async (p) => WebAssembly.compile(readFileSync(p));
      const png = await import('@jsquash/png/decode.js');
      await png.init(await compile(join(NM, '@jsquash/png/codec/pkg/squoosh_png_bg.wasm')));
      const jpeg = await import('@jsquash/jpeg/decode.js');
      await jpeg.init(await compile(join(NM, '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm')));
      const avif = await import('@jsquash/avif/decode.js');
      await avif.init(await compile(join(NM, '@jsquash/avif/codec/dec/avif_dec.wasm')));
      return { png, jpeg, avif };
    })();
  }
  return decodersPromise;
}

export async function decodeOutput(format, bytes) {
  const dec = await getDecoders();
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (format === 'png') {
    const img = await dec.png.default(ab);
    return { rgba: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength), width: img.width, height: img.height };
  }
  if (format === 'jpeg') {
    const img = await dec.jpeg.default(ab, { colorSpaceConversion: false });
    return { rgba: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength), width: img.width, height: img.height };
  }
  if (format === 'avif') {
    const img = await dec.avif.default(ab);
    return { rgba: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength), width: img.width, height: img.height };
  }
  throw new Error(`no decoder for format ${format}`);
}

/** Run the Node smoke matrix with quality metrics. */
export async function runNodeSmoke() {
  const input = ensureSmokeInput();
  const src = readFileSync(input.path);
  const rows = [];
  for (const [candidate, cfg] of Object.entries(NODE_CANDIDATES)) {
    const { result, error } = runNodeJob(candidate, {
      inputPath: input.path,
      width: input.width,
      height: input.height,
      options: cfg.options,
      warmups: 1,
      tag: 'smoke',
    });
    if (error) {
      rows.push({ candidate, task: cfg.task, error });
      continue;
    }
    let quality = null;
    if (cfg.format !== 'rgba' && result.outputKind === 'bytes') {
      const outBytes = readFileSync(result.outPath);
      const decoded = await decodeOutput(cfg.format, outBytes);
      quality = measureQuality(src, decoded.rgba, input.width, input.height);
    }
    rows.push({
      candidate,
      task: cfg.task,
      capabilityOnly: cfg.capabilityOnly ?? false,
      options: cfg.options,
      outputBytes: result.outputBytes,
      outputWidth: result.outputWidth,
      outputHeight: result.outputHeight,
      outputSha256: result.outputSha256,
      quality,
      phase: result.phase,
      importCompileMs: result.importCompileMs,
      firstEncodeMs: result.firstEncodeMs,
      warmMs: result.warmMs,
      peakRssBytes: result.peakRss?.bytes ?? null,
      peakRssSource: result.peakRss?.source,
      wasmRssDeltaBytes: result.memory.external,
      outPath: result.outPath,
      error: null,
    });
  }
  // Cross-candidate resize quality (smoke): compare gkzlabs vs jsquash output RGBA.
  const rzA = rows.find((r) => r.candidate === 'gkzlabs-resize');
  const rzB = rows.find((r) => r.candidate === 'jsquash-resize');
  if (rzA?.outPath && rzB?.outPath) {
    const a = readFileSync(rzA.outPath);
    const b = readFileSync(rzB.outPath);
    if (a.length === b.length) {
      rzA.qualityVsJsquash = measureQuality(a, b, rzA.outputWidth, rzA.outputHeight);
    }
  }
  return {
    runner: 'node',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    input: { width: input.width, height: input.height, sha256: input.sha256 },
    rows,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const smoke = process.argv.includes('--smoke') || process.argv.length <= 2;
  if (!smoke) console.warn('[run-node] full comparative protocol is Phase 2; running smoke matrix now');
  const report = await runNodeSmoke();
  mkdirSync(join(here, 'results'), { recursive: true });
  writeFileSync(join(here, 'results', 'smoke-node.json'), JSON.stringify(report, null, 2) + '\n');
  for (const r of report.rows) {
    if (r.error) {
      console.log(`❌ ${r.candidate}: ${r.error.slice(0, 120)}`);
      continue;
    }
    const q = r.quality ? `SSIM ${r.quality.ssim.toFixed(4)} / PSNR ${Number.isFinite(r.quality.psnr) ? r.quality.psnr.toFixed(2) : '∞'}` : r.qualityVsJsquash ? `vs jsquash SSIM ${r.qualityVsJsquash.ssim.toFixed(4)}` : '—';
    console.log(
      `✓ ${r.candidate.padEnd(22)} ${String(r.outputBytes ?? '-').padStart(7)} B  ${q.padEnd(30)} cold ${r.importCompileMs.toFixed(1)} + first ${r.firstEncodeMs.toFixed(1)} ms  peakRSS ${r.peakRssBytes ? (r.peakRssBytes / 1048576).toFixed(1) + ' MB' : 'n/a'}`,
    );
  }
}


// ---- Phase 2 full benchmark (1080p photo + UI capability) ---------------------

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function summarizeRuns(ms) {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    rounds: ms.length,
    timesMs: ms,
    medianMs: median(sorted),
    p95Ms: sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)],
  };
}

/** Tune `quality` by bisection to the largest SSIM not exceeding `target` (closest if not reachable). */
async function tuneQuality(candidate, baseOptions, target, format, inputPath, width, height, srcRgba, tag) {
  let lo = 1;
  let hi = 100;
  let best = null;
  for (let i = 0; i < 7 && lo <= hi; i++) {
    const mid = Math.floor((lo + hi) / 2);
    const options = { ...baseOptions, quality: mid };
    const job = runNodeJob(candidate, { inputPath, width, height, options, warmups: 0, tag });
    if (job.error) throw new Error(`${candidate} tune failed: ${job.error}`);
    const out = readFileSync(job.result.outPath);
    const decoded = await decodeOutput(format, out);
    const q = measureQuality(srcRgba, decoded.rgba, width, height);
    const trial = { quality: mid, ssim: q.ssim, psnr: q.psnr, outputBytes: out.length };
    if (!best || Math.abs(trial.ssim - target) < Math.abs(best.ssim - target)) best = trial;
    if (Math.abs(trial.ssim - target) <= 0.002) break;
    if (trial.ssim < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return { ...best, target };
}

async function runMeasured(candidate, options, format, inputPath, width, height, srcRgba, rounds, tag) {
  const job = runNodeJob(candidate, { inputPath, width, height, options, warmups: rounds, tag });
  if (job.error) throw new Error(`${candidate} failed: ${job.error}`);
  const r = job.result;
  const out = readFileSync(r.outPath);
  let quality = null;
  if (format !== 'rgba') {
    const decoded = await decodeOutput(format, out);
    quality = measureQuality(srcRgba, decoded.rgba, width, height);
  }
  return {
    candidate,
    format,
    options,
    outputBytes: r.outputBytes,
    outputWidth: r.outputWidth,
    outputHeight: r.outputHeight,
    outputSha256: r.outputSha256,
    outPath: r.outPath,
    quality,
    cold: r.phase,
    importCompileMs: r.importCompileMs,
    firstEncodeMs: r.firstEncodeMs,
    runs: summarizeRuns(r.warmMs),
    peakRssBytes: r.peakRss?.bytes ?? null,
    peakRssSource: r.peakRss?.source,
    wasmMemoryBytes: r.wasmMemoryBytes ?? null,
  };
}

/** Full Node benchmark on the 1080p CC0 photo (+ UI quantize & linear-light capability rows). */
export async function runNodeFull() {
  const photoPath = join(here, 'corpus/.cache/photo-1920x1080.rgba');
  const uiPath = join(here, 'corpus/.cache/ui-1920x1080.rgba');
  if (!existsSync(photoPath) || !existsSync(uiPath)) {
    throw new Error('Corpus cache missing — run `node corpus/prepare.mjs` first');
  }
  mkdirSync(join(here, 'results'), { recursive: true });
  const W = 1920;
  const H = 1080;
  const src = readFileSync(photoPath);
  const uiSrc = readFileSync(uiPath);
  const target = 0.95;
  const rows = [];
  const qualityTuning = {};
  const push = (row) => rows.push(row);

  // lossy rows tuned to the same SSIM target
  for (const [task, candidates, baseOptions, rounds, format] of [
    ['avif', ['gkzlabs-avif', 'jsquash-avif'], { speed: 6 }, 3, 'avif'],
    ['jpeg', ['gkzlabs-jpeg', 'jsquash-jpeg'], { progressive: true }, 7, 'jpeg'],
  ]) {
    for (const candidate of candidates) {
      const tuned = await tuneQuality(candidate, baseOptions, target, format, photoPath, W, H, src, 'tune');
      const options = { ...baseOptions, quality: tuned.quality };
      const row = await runMeasured(candidate, options, format, photoPath, W, H, src, rounds, `full-${candidate}`);
      row.task = task;
      row.qualityTuning = tuned;
      qualityTuning[candidate] = tuned;
      push(row);
      console.log(`[node-full] ${candidate} quality=${tuned.quality} ssim=${tuned.ssim.toFixed(4)} median=${row.runs.medianMs.toFixed(1)} ms`);
    }
  }

  for (const [task, candidate, options, rounds] of [
    ['png', 'gkzlabs-png-l1', { level: 1 }, 7],
    ['png', 'gkzlabs-png-l2', { level: 2 }, 3],
    ['png', 'jsquash-png', {}, 7],
    ['png', 'jsquash-png-oxipng', { level: 2 }, 3],
  ]) {
    const row = await runMeasured(candidate, options, 'png', photoPath, W, H, src, rounds, `full-${candidate}`);
    row.task = task;
    push(row);
    console.log(`[node-full] ${candidate} median=${row.runs.medianMs.toFixed(1)} ms bytes=${row.outputBytes}`);
  }

  for (const candidate of ['gkzlabs-resize', 'jsquash-resize']) {
    const options =
      candidate === 'gkzlabs-resize'
        ? { width: 1280, height: 720, filter: 'lanczos3' }
        : { width: 1280, height: 720, method: 'lanczos3', fitMethod: 'stretch', premultiply: true, linearRGB: false };
    const row = await runMeasured(candidate, options, 'rgba', photoPath, W, H, src, 7, `full-${candidate}`);
    row.task = 'resize';
    push(row);
    console.log(`[node-full] ${candidate} median=${row.runs.medianMs.toFixed(1)} ms`);
  }
  const rzA = rows.find((r) => r.candidate === 'gkzlabs-resize');
  const rzB = rows.find((r) => r.candidate === 'jsquash-resize');
  if (rzA && rzB) {
    const a = readFileSync(rzA.outPath);
    const b = readFileSync(rzB.outPath);
    rzA.qualityVsJsquash = measureQuality(a, b, rzA.outputWidth, rzA.outputHeight);
    rzB.qualityVsJsquash = { ...measureQuality(a, b, rzB.outputWidth, rzB.outputHeight), reference: true };
  }

  // capability-only rows
  {
    const row = await runMeasured(
      'gkzlabs-png-quantize',
      { colors: 256, dither: 'floyd-steinberg', level: 1 },
      'png',
      uiPath,
      W,
      H,
      uiSrc,
      3,
      'full-quantize',
    );
    row.task = 'quantize';
    row.capabilityOnly = true;
    row.input = 'ui-1920x1080';
    push(row);
    console.log(`[node-full] gkzlabs-png-quantize median=${row.runs.medianMs.toFixed(1)} ms bytes=${row.outputBytes}`);
  }
  {
    const row = await runMeasured(
      'gkzlabs-resize-linear',
      { width: 1280, height: 720, filter: 'lanczos3', linearLight: true },
      'rgba',
      photoPath,
      W,
      H,
      src,
      7,
      'full-resize-linear',
    );
    row.task = 'resize-linear';
    row.capabilityOnly = true;
    row.input = 'photo-1920x1080';
    push(row);
    console.log(`[node-full] gkzlabs-resize-linear median=${row.runs.medianMs.toFixed(1)} ms`);
  }

  const report = {
    runner: 'node',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    input: { id: 'photo-1920x1080', width: W, height: H },
    qualityTarget: target,
    rows,
  };
  writeFileSync(join(here, 'results', 'full-node.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}

if (process.argv.includes('--full')) {
  mkdirSync(join(here, 'results'), { recursive: true });
  await runNodeFull();
  console.log('[run-node] full Node benchmark done -> results/full-node.json');
}
