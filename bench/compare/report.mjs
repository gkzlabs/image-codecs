#!/usr/bin/env node
// Generate bench/COMPARISON.md from results/full.json (Node + Chromium benchmark
// results + bundle closures). Run `node report.mjs` after `node full.mjs`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fullPath = join(here, 'results', 'full.json');
if (!existsSync(fullPath)) {
  console.error('Missing results/full.json — run run-node.mjs --full, full-browser.mjs, then full.mjs.');
  process.exit(2);
}
const data = JSON.parse(readFileSync(fullPath, 'utf8'));
const kb = (n) => (n === null || n === undefined ? '—' : `${(n / 1024).toFixed(1)} kB`);
const mib = (n) => (n === null || n === undefined ? '—' : `${(n / 1048576).toFixed(1)} MB`);
const ms = (n) => (n === null || n === undefined ? '—' : `${n.toFixed(1)}`);
const ssim = (q) => (q ? q.ssim.toFixed(4) : '—');
const psnr = (q) => (q ? (Number.isFinite(q.psnr) ? q.psnr.toFixed(2) : '∞') : '—');

const nodeRows = data.node;
const browserRows = data.browser;
const nodeBy = Object.fromEntries(nodeRows.map((r) => [r.candidate, r]));
const brBy = Object.fromEntries(browserRows.map((r) => [r.candidate, r]));
const bundles = data.bundles;
const bundleTotal = (family, codec) => bundles?.[family]?.[codec]?.total ?? null;
const bundleSum = (family, codecs) => {
  let gzip = 0;
  let brotli = 0;
  for (const c of codecs) {
    const t = bundleTotal(family, c);
    if (!t) return null;
    gzip += t.gzip;
    brotli += t.brotli;
  }
  return { gzip, brotli };
};

function label(key) {
  if (key === 'gkzlabs-png-l1') return '`@gkzlabs/image-codecs/png` (l1)';
  if (key === 'gkzlabs-png-l2') return '`@gkzlabs/image-codecs/png` (l2 zopfli)';
  if (key.startsWith('gkzlabs-')) return `\`@gkzlabs/image-codecs/${key.slice('gkzlabs-'.length)}\``;
  if (key === 'jsquash-png-oxipng') return '`@jsquash/png` + `@jsquash/oxipng` (l2)';
  if (key.startsWith('jsquash-')) return `\`@jsquash/${key.slice('jsquash-'.length)}\``;
  if (key.startsWith('canvas-')) return 'Browser `Canvas2D`';
  return `\`${key}\``;
}

const L = [];
L.push(`# Comparative Benchmarks — \`@gkzlabs/image-codecs\` v${data.pkgVersion}`);
L.push('');
L.push('> Generated automatically by `bench/compare/report.mjs` from `results/full.json`. All outputs from `@gkzlabs/image-codecs` are verified bit-exact deterministic (SHA-256 recorded per run; see `tests/fixtures/golden-hashes-v1.0.json`).');
L.push('');
L.push('## Environment & Methodology');
L.push(`- **Hardware / OS:** ${data.environment}`);
L.push(`- **Runtimes:** Node.js ${data.nodeVersion} · Chromium ${data.browserVersion} (Playwright)`);
L.push(`- **Versions:** \`@gkzlabs/image-codecs@${data.pkgVersion}\` · ${Object.entries(data.versions).map(([k, v]) => `\`${k}@${v}\``).join(' · ')}`);
L.push('- **Corpus:** primary tables use `photo-1920x1080` (1920×1080 CC0 photograph, Wikimedia); capability quantize uses `ui-1920x1080` (1920×1080 HTML fixture with alpha). Provenance and SHA-256: `bench/compare/corpus/MANIFEST.md`.');
L.push('- **Timing:** warm-up + measured rounds in one isolated Node subprocess per candidate (`/usr/bin/time -l`); browser fresh context/page per candidate with cache disabled. `n=3` rounds for AVIF / zopfli / oxipng, `n=7` for fast ops (Node) and `n=7` for browser ops except oxipng `n=3`. Report is median; p95 with n=3 equals max.');
L.push(`- **Quality Parity:** lossy AVIF/JPEG (and Canvas JPEG) are bisected per encoder to **SSIM ${data.qualityTarget ?? 0.95}** on RGB; every encoded output is decoded by one common decoder per environment (Node: jsquash decoders; browser: Chromium \`createImageBitmap\`). SSIM uses an 11×11 Gaussian window (σ=1.5, K1=0.01, K2=0.03, L=255), RGB-only for lossy codecs. Lossless PNG must be PSNR ∞ / SSIM 1.`);
L.push('- **Peak Memory:** Node peak RSS via isolated subprocess (`/usr/bin/time -l` on macOS); `@gkzlabs` peak WASM linear memory (`memory.buffer.byteLength` after encode) is reported separately — `@jsquash/*` does not export `WebAssembly.Memory`, so it is N/A there. Browser JS heap is CDP `JSHeapUsedSize` delta; Canvas2D GPU/Skia backing stores are outside that heap and not comparable to WASM memory.');
L.push(`- **Scope of this run:** ${data.scope}`);
L.push('');
L.push('---');
L.push('');
L.push('### 1. Node.js — Speed, Output Size, Quality & Peak RSS (`photo-1920x1080`)');
L.push('');
L.push('| Task | Candidate | Median (ms) | p95 (ms) | Output Size | SSIM (RGB) | PSNR (dB) | Peak RSS (MB) | WASM Mem (MB)* |');
L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
const nodeTasks = [
  ['**AVIF** (speed 6, matched SSIM)', ['gkzlabs-avif', 'jsquash-avif']],
  ['**JPEG** (matched SSIM)', ['gkzlabs-jpeg', 'jsquash-jpeg']],
  ['**PNG Lossless**', ['gkzlabs-png-l1', 'gkzlabs-png-l2', 'jsquash-png', 'jsquash-png-oxipng']],
  ['**Resize** (Lanczos3 sRGB, 1080p → 720p)', ['gkzlabs-resize', 'jsquash-resize']],
];
for (const [task, keys] of nodeTasks) {
  keys.forEach((key, i) => {
    const r = nodeBy[key];
    if (!r) return;
    const q = r.quality ?? r.qualityVsJsquash ?? null;
    const qStr = key === 'jsquash-resize' ? 'ref' : ssim(q);
    L.push(`| ${i === 0 ? task : ''} | ${label(key)} | ${ms(r.runs.medianMs)} | ${ms(r.runs.p95Ms)} | ${r.outputBytes ? kb(r.outputBytes) : '—'} | ${qStr} | ${psnr(r.quality)} | ${mib(r.peakRssBytes)} | ${r.wasmMemoryBytes ? mib(r.wasmMemoryBytes) : '—'} |`);
  });
}
L.push('');
L.push('*\\*WASM Mem = peak `memory.buffer.byteLength` of `@gkzlabs/image-codecs` only.*');
L.push('');
L.push(`Matched quality by SSIM bisection: AVIF \`@gkzlabs\` q=${nodeBy['gkzlabs-avif']?.options?.quality ?? '—'} vs \`@jsquash\` q=${nodeBy['jsquash-avif']?.options?.quality ?? '—'}; JPEG \`@gkzlabs\` q=${nodeBy['gkzlabs-jpeg']?.options?.quality ?? '—'} vs \`@jsquash\` q=${nodeBy['jsquash-jpeg']?.options?.quality ?? '—'}. Resize rows compare cross-candidate SSIM against \`@jsquash/resize\`.`);
L.push('');
L.push('---');
L.push('');
L.push('### 2. Browser (Chromium) — Including Native `Canvas2D` (`photo-1920x1080`)');
L.push('');
L.push('> **Canvas2D Timing Scope:** includes `putImageData()` upload + `convertToBlob()` for encodes; resize includes `drawImage()` + `getImageData()` (source upload prepared before timed rounds).  ');
L.push('> **Memory Note:** browser JS heap (CDP `JSHeapUsedSize`) excludes Canvas2D GPU/Skia backing stores; do not compare directly against WASM linear memory. Module rows show cold `import + fetch/compile/instantiate` as Setup.');
L.push('');
L.push('| Task | Candidate | Total Median (ms) | Upload / Setup (ms) | Output Size | SSIM (RGB) | JS Heap Delta (MB) |');
L.push('|---|---|---:|---:|---:|---:|---:|');
const browserTasks = [
  ['**JPEG**', ['gkzlabs-jpeg', 'jsquash-jpeg', 'canvas-jpeg']],
  ['**PNG**', ['gkzlabs-png-l1', 'jsquash-png', 'jsquash-png-oxipng', 'canvas-png']],
  ['**Resize** (1080p → 720p)', ['gkzlabs-resize', 'jsquash-resize', 'canvas-resize']],
];
for (const [task, keys] of browserTasks) {
  keys.forEach((key, i) => {
    const r = brBy[key];
    if (!r) return;
    const setup = r.family === 'canvas' ? r.uploadMsMedian : r.setupMs;
    const q = r.task === 'resize' ? '—' : ssim(r.quality);
    L.push(`| ${i === 0 ? task : ''} | ${label(key)} | ${ms(r.medianMs)} | ${ms(setup)} | ${r.outputBytes ? kb(r.outputBytes) : '—'} | ${q} | ${r.jsHeapDeltaBytes !== null ? (r.jsHeapDeltaBytes / 1048576).toFixed(2) : '—'} |`);
  });
}
L.push('');
L.push(`Canvas JPEG matched quality: ${brBy['canvas-jpeg']?.chosenQuality ?? '—'} (SSIM ${ssim(brBy['canvas-jpeg']?.quality)}).`);
L.push('');
L.push('---');
L.push('');
L.push('### 3. Bundle Size & Cold Start (Fresh Process / Page)');
L.push('');
L.push('> Counts shipped `.js` glue + `.wasm` + all transitive runtime dependencies, compressed per file (gzip level 9, brotli quality 11). Static closure; skipped unused dynamic branches are documented in `bundle-size.mjs`. The `@jsquash/avif` MT closure used by a crossOriginIsolated page measures 849.2 kB brotli (vs ST 835.0 kB).');
L.push('');
L.push('| Codec | Candidate | Transfer (Brotli) | Transfer (Gzip) | Import + Compile (ms) | First Encode (ms) | Runtime Deps |');
L.push('|---|---|---:|---:|---:|---:|---:|');
const coldRows = [
  ['**AVIF**', 'gkzlabs-avif', bundleTotal('gkzlabs', 'avif'), '**0**'],
  ['', 'jsquash-avif', bundleTotal('jsquash', 'avif'), '`wasm-feature-detect`'],
  ['**JPEG**', 'gkzlabs-jpeg', bundleTotal('gkzlabs', 'jpeg'), '**0**'],
  ['', 'jsquash-jpeg', bundleTotal('jsquash', 'jpeg'), '0'],
  ['**PNG**', 'gkzlabs-png-l1', bundleTotal('gkzlabs', 'png'), '**0**'],
  ['', 'jsquash-png-oxipng', bundleSum('jsquash', ['png', 'oxipng']), '`wasm-feature-detect`'],
  ['**Resize**', 'gkzlabs-resize', bundleTotal('gkzlabs', 'resize'), '**0**'],
  ['', 'jsquash-resize', bundleTotal('jsquash', 'resize'), '0'],
];
for (const [codec, key, total, deps] of coldRows) {
  const r = nodeBy[key];
  const shown = key === 'jsquash-png-oxipng' ? '`@jsquash/png` + `@jsquash/oxipng`' : label(key);
  L.push(`| ${codec} | ${shown} | ${total ? kb(total.brotli) : '—'} | ${total ? kb(total.gzip) : '—'} | ${ms(r?.importCompileMs)} | ${ms(r?.firstEncodeMs)} | ${deps} |`);
}
L.push('');
L.push('Cold start is measured in a fresh Node subprocess per candidate: import → read → compile → instantiate → first encode.');
L.push('');
L.push('---');
L.push('');
L.push('### 4. `@gkzlabs/image-codecs` Capability-Only Rows (No Direct `@jsquash` / `Canvas2D` Equivalent)');
L.push('');
L.push('| Feature | Input | Median (ms) | Output / Quality | Peak WASM Mem (MB) | Notes |');
L.push('|---|---|---:|---:|---:|---|');
{
  const q = nodeBy['gkzlabs-png-quantize'];
  if (q) {
    L.push(`| **Lossy PNG** (\`/quantize\` + \`/png\`) | \`ui-1920x1080\` | ${ms(q.runs.medianMs)} | ${kb(q.outputBytes)} · SSIM ${ssim(q.quality)} | ${mib(q.wasmMemoryBytes)} | Deterministic Floyd–Steinberg, 256 colors |`);
  }
  const lin = nodeBy['gkzlabs-resize-linear'];
  if (lin) {
    L.push(`| **Linear-Light Resize** (\`/resize\`) | \`photo-1920x1080\` → 1280×720 | ${ms(lin.runs.medianMs)} | ${lin.outputWidth}×${lin.outputHeight} rgba, sha256 \`${lin.outputSha256.slice(0, 12)}…\` | ${mib(lin.wasmMemoryBytes)} | Gamma-correct, flat CSR taps |`);
  }
  L.push('| **WebGPU 4K Pipeline** (`/webgpu`) | `photo-3840x2160` | — | — | — | **Not measured in this run** — hardware GPU only (Apple M4), skipped on SwiftShader; requires a dedicated hardware WebGPU run |');
}
L.push('');
L.push(`Generated ${new Date().toISOString()} from \`bench/compare/results/full.json\` · internal micro-benchmarks: [BENCHMARKS.md](./BENCHMARKS.md)`);
L.push('');

const outPath = resolve(here, '..', 'COMPARISON.md');
writeFileSync(outPath, L.join('\n') + '\n');
console.log(`[report] wrote ${outPath} (${L.length} lines)`);
