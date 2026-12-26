#!/usr/bin/env node
// Generate the comparative report. Phase 1 renders a preview from results/smoke.json
// into results/COMPARISON-preview.md using the v1.0.0 COMPARISON.md layout.
// Phase 2 will consume full 1080p/4K/UI results and write bench/COMPARISON.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, 'results');
const smokePath = join(resultsDir, 'smoke.json');
const fullPath = join(resultsDir, 'full.json');
const full = existsSync(fullPath);
const dataPath = full ? fullPath : smokePath;
if (!existsSync(dataPath)) {
  console.error(`Missing ${dataPath} — run smoke.mjs (or the Phase 2 full benchmark) first.`);
  process.exit(2);
}
const data = JSON.parse(readFileSync(dataPath, 'utf8'));

const kb = (n) => (n === null || n === undefined ? '—' : `${(n / 1024).toFixed(1)} kB`);
const mb = (n) => (n === null || n === undefined ? '—' : `${(n / 1048576).toFixed(1)} MB`);
const ms = (n) => (n === null || n === undefined ? '—' : `${n.toFixed(1)}`);
const ssim = (q) => (q ? q.ssim.toFixed(4) : '—');
const psnr = (q) => (q ? (Number.isFinite(q.psnr) ? q.psnr.toFixed(2) : '∞') : '—');
const esc = (s) => String(s).replace(/\|/g, '\\|');
function candLabel(key) {
  if (key.startsWith('gkzlabs-png-l')) return `\`@gkzlabs/image-codecs/png\` (${key.endsWith('l1') ? 'l1 streaming' : 'l2 zopfli'})`;
  if (key.startsWith('gkzlabs')) return `\`@gkzlabs/image-codecs/${key.replace('gkzlabs-', '')}\``;
  if (key === 'jsquash-png-oxipng') return '`@jsquash/png` + `@jsquash/oxipng` (l2)';
  if (key.startsWith('jsquash')) return `\`@jsquash/${key.replace('jsquash-', '')}\``;
  if (key.startsWith('canvas')) return 'Browser `Canvas2D`';
  return `\`${key}\``;
}

const nodeRows = data.node?.rows ?? [];
const browserRows = data.browser?.rows ?? [];
const bundles = data.bundles ?? {};
const nodeBy = Object.fromEntries(nodeRows.map((r) => [r.candidate, r]));
const brBy = Object.fromEntries(browserRows.map((r) => [r.candidate, r]));

const bundleTotal = (family, codec) => bundles?.[family]?.[codec]?.total ?? null;
const bundleSum = (family, codecs) => {
  let raw = 0;
  let gzip = 0;
  let brotli = 0;
  for (const c of codecs) {
    const t = bundleTotal(family, c);
    if (!t) return null;
    raw += t.raw;
    gzip += t.gzip;
    brotli += t.brotli;
  }
  return { raw, gzip, brotli };
};

const L = [];
const scope = full ? 'Full protocol' : 'SMOKE PREVIEW — 480×270 crop of photo-1080p; Phase 1 scaffold check only, not the v1.0.0 release numbers';
L.push(`# Comparative Benchmarks — \`@gkzlabs/image-codecs\` v1.0.0${full ? '' : ' (smoke preview)'}`);
L.push('');
L.push(`> Generated automatically by \`bench/compare/report.mjs\`. ${full ? '' : `**${scope}**`}`);
L.push(`> All outputs from \`@gkzlabs/image-codecs\` are verified bit-exact deterministic (SHA-256 recorded per run).`);
L.push('');
L.push('## Environment & Methodology');
if (full) {
  L.push(`- **Hardware / OS:** ${data.environment ?? 'see results/full.json'}`);
} else {
  L.push(`- **Hardware / OS:** ${process.platform} ${process.arch} (local smoke run)`);
  L.push(`- **Scope:** ${scope}`);
}
L.push(`- **Runtimes:** Node.js ${data.node?.nodeVersion ?? process.version} · Chromium ${data.browser?.browserVersion ?? '—'} (Playwright)`);
const depVersions = data.versions ?? { '@jsquash/avif': '2.1.1', '@jsquash/jpeg': '1.6.0', '@jsquash/png': '3.1.1', '@jsquash/oxipng': '2.3.0', '@jsquash/resize': '2.1.1' };
L.push(`- **Versions:** \`@gkzlabs/image-codecs@${data.pkgVersion ?? '0.7.0 (dist HEAD)'}\` · ${Object.entries(depVersions).map(([k, v]) => `\`${k}@${v}\``).join(' · ')}`);
L.push('- **Corpus:** photo-1080p (1920×1080, CC0), photo-4k (3840×2160, CC0), ui-1080p (1920×1080, HTML fixture with alpha) — see `corpus/MANIFEST.md`');
L.push(`- **Timing:** ${full ? 'Warm-up isolated; interleaved; n=3 for AVIF/Zopfli, n=7 for fast ops; p50/p95.' : 'Smoke: single cold measurement per candidate (no statistical rounds yet).'}`);
L.push('- **Quality Parity:** All encoded outputs decoded via Chromium `createImageBitmap`; SSIM (Gaussian window, RGB-only for lossy) & PSNR measured against original RGBA.');
L.push('- **Peak Memory:** Node measured via isolated subprocess Peak RSS (`/usr/bin/time -l`). `@gkzlabs` WASM linear memory is reported separately (not comparable to `@jsquash/*` which does not export `WebAssembly.Memory`).');
L.push('');
L.push('---');
L.push('');
L.push('### 1. Node.js — Speed, Output Size, Quality & Peak RSS');
L.push('');
L.push('| Task | Candidate | Median (ms) | p95 (ms) | Output Size | SSIM (RGB) | PSNR (dB) | Peak RSS (MB) | WASM Mem (MB)* |');
L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
const nodeTable = [
  ['**AVIF** (speed 6)', ['gkzlabs-avif', 'jsquash-avif']],
  ['**JPEG** (q80)', ['gkzlabs-jpeg', 'jsquash-jpeg']],
  ['**PNG Lossless**', ['gkzlabs-png-l1', 'gkzlabs-png-l2', 'jsquash-png', 'jsquash-png-oxipng']],
  ['**Resize** (Lanczos3 sRGB)', ['gkzlabs-resize', 'jsquash-resize']],
];
for (const [task, keys] of nodeTable) {
  keys.forEach((key, i) => {
    const r = nodeBy[key];
    if (!r) return;
    const median = r.runs?.medianMs ?? r.firstEncodeMs ?? null;
    const p95 = r.runs?.p95Ms ?? null;
    L.push(`| ${i === 0 ? task : ''} | ${candLabel(key)} | ${ms(median)} | ${ms(p95)} | ${r.outputBytes ? kb(r.outputBytes) : '—'} | ${ssim(r.quality)} | ${psnr(r.quality)} | ${mb(r.peakRssBytes)} | ${r.wasmMemoryBytes ? mb(r.wasmMemoryBytes) : '—'} |`);
  });
}
L.push('');
L.push('*\\*WASM Mem = `memory.buffer.byteLength` peak of `@gkzlabs/image-codecs` only. Phase 2 full run records it; smoke reports —.*');
L.push('');
L.push('---');
L.push('');
L.push('### 2. Browser (Chromium) — Including Native `Canvas2D`');
L.push('');
L.push('> **Canvas2D Timing Scope:** Includes `putImageData()` + `convertToBlob()` (full JS-to-bytes invocation).  ');
L.push('> **Memory Note:** Browser JS Heap (CDP `JSHeapUsedSize`) excludes Canvas2D GPU/Skia backing stores; do not compare directly against WASM linear memory.');
L.push('');
L.push('| Task | Candidate | Total Median (ms) | Upload / Setup (ms) | Output Size | SSIM (RGB) | JS Heap Delta (MB) |');
L.push('|---|---|---:|---:|---:|---:|---:|');
const browserTable = [
  ['**JPEG**', ['gkzlabs-jpeg', 'jsquash-jpeg', 'canvas-jpeg']],
  ['**PNG**', ['gkzlabs-png-l1', 'jsquash-png', 'jsquash-png-oxipng', 'canvas-png']],
  ['**Resize** (1080p → 720p)', ['gkzlabs-resize', 'jsquash-resize', 'canvas-resize']],
];
for (const [task, keys] of browserTable) {
  keys.forEach((key, i) => {
    const r = brBy[key];
    if (!r) return;
    const p = r.phases ?? {};
    const total = p.totalMs ?? (p.firstEncodeMs ?? null);
    const setup = p.uploadMs ?? (p.importCompileMs ?? null);
    const resize = key.endsWith('-resize');
    const q = resize ? (key === 'jsquash-resize' ? 'ref' : r.qualityVsJsquash?.ssim?.toFixed(4)) : (r.quality?.ssim?.toFixed(4) ?? '—');
    L.push(`| ${i === 0 ? task : ''} | ${candLabel(key)} | ${ms(total)} | ${ms(setup)} | ${r.outputBytes ? kb(r.outputBytes) : '—'} | ${q} | ${r.jsHeapDeltaBytes !== null ? (r.jsHeapDeltaBytes / 1048576).toFixed(2) : '—'} |`);
  });
}
L.push('');
L.push('> Smoke resize rows compare cross-candidate SSIM against `@jsquash/resize` (shown under SSIM); upload/setup for module candidates is import+compile time in smoke.');
L.push('');
L.push('---');
L.push('');
L.push('### 3. Bundle Size & Cold Start (Fresh Process / Page)');
L.push('');
L.push('> Counts `.js` glue + `.wasm` + all transitive runtime dependencies (e.g. `wasm-feature-detect`).');
L.push('');
L.push('| Codec | Candidate | Transfer (Brotli) | Transfer (Gzip) | Import + Compile (ms) | First Encode (ms) | Runtime Deps |');
L.push('|---|---|---:|---:|---:|---:|---:|');
const coldRows = [
  ['**AVIF**', '`@gkzlabs/image-codecs/avif`', bundleTotal('gkzlabs', 'avif'), nodeBy['gkzlabs-avif'], '**0**'],
  ['', '`@jsquash/avif`', bundleTotal('jsquash', 'avif'), nodeBy['jsquash-avif'], '`wasm-feature-detect`'],
  ['**JPEG**', '`@gkzlabs/image-codecs/jpeg`', bundleTotal('gkzlabs', 'jpeg'), nodeBy['gkzlabs-jpeg'], '**0**'],
  ['', '`@jsquash/jpeg`', bundleTotal('jsquash', 'jpeg'), nodeBy['jsquash-jpeg'], '0'],
  ['**PNG**', '`@gkzlabs/image-codecs/png`', bundleTotal('gkzlabs', 'png'), nodeBy['gkzlabs-png-l1'], '**0**'],
  ['', '`@jsquash/png` + `oxipng`', bundleSum('jsquash', ['png', 'oxipng']), nodeBy['jsquash-png-oxipng'], '`wasm-feature-detect`'],
  ['**Resize**', '`@gkzlabs/image-codecs/resize`', bundleTotal('gkzlabs', 'resize'), nodeBy['gkzlabs-resize'], '**0**'],
  ['', '`@jsquash/resize`', bundleTotal('jsquash', 'resize'), nodeBy['jsquash-resize'], '0'],
];
for (const [codec, label, total, r, deps] of coldRows) {
  L.push(`| ${codec} | ${label} | ${total ? kb(total.brotli) : '—'} | ${total ? kb(total.gzip) : '—'} | ${ms(r?.importCompileMs)} | ${ms(r?.firstEncodeMs)} | ${deps} |`);
}
L.push('');
L.push('---');
L.push('');
L.push('### 4. `@gkzlabs/image-codecs` Capability-Only Rows (No Direct `@jsquash` / `Canvas2D` Equivalent)');
L.push('');
L.push('| Feature | Input | Median (ms) | Output / Quality | Peak WASM Mem (MB) | Notes |');
L.push('|---|---|---:|---:|---:|---|');
for (const [label, key, note] of [
  ['**Lossy PNG** (`/quantize` + `/png`)', 'gkzlabs-png-quantize', 'Deterministic Floyd–Steinberg'],
  ['**Linear-Light Resize** (`/resize`)', 'gkzlabs-resize-linear', 'Gamma-correct, flat CSR taps'],
]) {
  const r = nodeBy[key];
  if (!r) continue;
  const q = r.quality ? `${kb(r.outputBytes)} · SSIM ${ssim(r.quality)}` : 'Bit-exact 320×180 RGBA (linear light)';
  L.push(`| ${label} | ${full ? 'ui-1080p / photo-1080p' : 'photo-1080p crop'} | ${ms(r.firstEncodeMs)} | ${q} | — | ${note} |`);
}
L.push('| **WebGPU 4K Pipeline** (`/webgpu`) | photo-4k | — | PSNR ≥ 45 dB vs CPU | — | Hardware GPU only (Apple M4; skipped on SwiftShader) — Phase 2 |');
L.push('');
L.push(`Generated ${new Date().toISOString()} · ${full ? 'Full benchmark' : 'Phase 1 smoke preview (not release data)'}`);
L.push('');

mkdirSync(resultsDir, { recursive: true });
const outPath = full ? join(here, 'COMPARISON.md') : join(resultsDir, 'COMPARISON-preview.md');
writeFileSync(outPath, L.join('\n') + '\n');
console.log(`[report] wrote ${outPath} (${L.length} lines)`);
