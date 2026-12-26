#!/usr/bin/env node
// Phase-1 smoke test: exercises every @jsquash API + native Canvas2D in Node and
// Playwright Chromium on a deterministic 480×270 crop, verifies quality
// (PSNR/SSIM RGB, common decoders), bundle-size closure, cold-start split and
// memory instrumentation. Writes results/smoke.json; exits non-zero on failure.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureAllBundles } from './bundle-size.mjs';
import { psnrRgb, ssimRgb } from './quality.mjs';
import { runNodeSmoke, runNodeJob, decodeOutput, NODE_CANDIDATES, ensureUiSmokeInput } from './run-node.mjs';
import { runBrowserSmoke } from './run-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, 'results');
const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) console.error(`✗ ${name}${detail ? ' — ' + detail : ''}`);
  return Boolean(condition);
}
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const fmtMB = (b) => (b === null || b === undefined ? 'n/a' : (b / 1048576).toFixed(1) + ' MB');
const fmtKB = (b) => (b === null || b === undefined ? 'n/a' : (b / 1024).toFixed(1) + ' kB');

const index = join(here, 'corpus/.cache/index.json');
if (!existsSync(index)) {
  console.error('Corpus cache missing — run `node corpus/prepare.mjs` first.');
  process.exit(2);
}

// --- 1) quality module self-check --------------------------------------------
{
  const a = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
  const W = 2;
  const H = 2;
  check('quality: identical → PSNR=Infinity', psnrRgb(a, a, W, H) === Infinity);
  check('quality: identical → SSIM=1', Math.abs(ssimRgb(a, a, W, H) - 1) < 1e-12);
  const b = a.slice();
  b[0] = 30;
  b[4] = 20;
  const p = psnrRgb(a, b, W, H);
  const s = ssimRgb(a, b, W, H);
  check('quality: perturbed → finite PSNR', finite(p), `psnr=${p}`);
  check('quality: perturbed → SSIM < 1 and > 0', s < 1 && s > 0, `ssim=${s}`);
}

// --- 2) Node subprocess matrix ------------------------------------------------
console.log('\n== Node smoke (480×270 crop, isolated subprocess /usr/bin/time -l) ==');
const node = await runNodeSmoke();
const nodeBy = Object.fromEntries(node.rows.map((r) => [r.candidate, r]));
check('Node: 12 candidate rows', node.rows.length === 12, `got ${node.rows.length}`);
for (const r of node.rows) {
  check(`Node ${r.candidate}: no error`, !r.error, r.error ?? '');
  if (r.error) continue;
  check(
    `Node ${r.candidate}: cold-start split measured`,
    finite(r.importCompileMs) && r.importCompileMs > 0 && finite(r.firstEncodeMs) && r.firstEncodeMs > 0,
  );
  check(
    `Node ${r.candidate}: peak RSS via /usr/bin/time -l`,
    finite(r.peakRssBytes) && r.peakRssBytes > 10 * 1024 * 1024 && /time/.test(r.peakRssSource ?? ''),
    `${fmtMB(r.peakRssBytes)} (${r.peakRssSource})`,
  );
  if (r.task === 'resize' || r.task === 'resize-linear') {
    check(`Node ${r.candidate}: resize output 320×180`, r.outputWidth === 320 && r.outputHeight === 180);
    check(`Node ${r.candidate}: resize RGBA 320×180×4`, existsSync(r.outPath) && readFileSync(r.outPath).length === 320 * 180 * 4);
  } else {
    check(`Node ${r.candidate}: quality metrics present`, r.quality && finite(r.quality.ssim) && (finite(r.quality.psnr) || r.quality.psnr === Infinity));
    check(`Node ${r.candidate}: output bytes > 0`, r.outputBytes > 0);
  }
}
check('Node: lossless PNG rows SSIM=1 / PSNR=∞', ['gkzlabs-png-l1', 'gkzlabs-png-l2', 'jsquash-png', 'jsquash-png-oxipng'].every((c) => nodeBy[c]?.quality?.ssim === 1 && nodeBy[c]?.quality?.psnr === Infinity));
check('Node: resize cross-candidate SSIM computed', finite(nodeBy['gkzlabs-resize']?.qualityVsJsquash?.ssim), JSON.stringify(nodeBy['gkzlabs-resize']?.qualityVsJsquash ?? null));
check('Node: capability-only rows present', nodeBy['gkzlabs-png-quantize']?.capabilityOnly === true && nodeBy['gkzlabs-resize-linear']?.capabilityOnly === true);

// --- 2b) Lossless PNG must preserve the UI fixture's alpha channel exactly -----
const uiInput = ensureUiSmokeInput();
const uiSrc = readFileSync(uiInput.path);
let uiAlphaPixels = 0;
for (let i = 3; i < uiSrc.length; i += 4) if (uiSrc[i] !== 255) uiAlphaPixels++;
check('UI smoke crop contains semi-transparent pixels', uiAlphaPixels > 0, `count=${uiAlphaPixels}`);
for (const candidate of ['gkzlabs-png-l1', 'jsquash-png', 'jsquash-png-oxipng']) {
  const job = runNodeJob(candidate, {
    inputPath: uiInput.path,
    width: uiInput.width,
    height: uiInput.height,
    options: NODE_CANDIDATES[candidate].options,
    tag: 'smoke-ui',
  });
  if (job.error) {
    check(`Alpha lossless ${candidate}: encode`, false, job.error);
    continue;
  }
  const decoded = await decodeOutput('png', readFileSync(job.result.outPath));
  let diff = 0;
  for (let i = 0; i < uiSrc.length; i++) if (uiSrc[i] !== decoded.rgba[i]) diff++;
  check(`Alpha lossless ${candidate}: RGBA byte-identical`, diff === 0, `${diff} differing bytes`);
  check(
    `Alpha lossless ${candidate}: peak RSS via /usr/bin/time -l`,
    finite(job.result.peakRss?.bytes) && job.result.peakRss.bytes > 10 * 1024 * 1024,
  );
}

// --- 3) Browser (Playwright Chromium) matrix ---------------------------------
console.log('\n== Browser smoke (Playwright Chromium, COOP/COEP, 480×270 crop) ==');
const browser = await runBrowserSmoke();
const brBy = Object.fromEntries(browser.rows.map((r) => [r.candidate, r]));
check('Browser: 14 candidate rows', browser.rows.length === 14, `got ${browser.rows.length}`);
check('Browser: crossOriginIsolated=true', browser.rows.every((r) => r.error || r.crossOriginIsolated === true));
check('Browser: performance.measureUserAgentSpecificMemory verified', browser.rows.some((r) => finite(r.measureUserAgentSpecificMemory) && r.measureUserAgentSpecificMemory > 0));
for (const r of browser.rows) {
  check(`Browser ${r.candidate}: no error`, !r.error, r.error ?? '');
  if (r.error) continue;
  check(`Browser ${r.candidate}: JS heap delta measured`, finite(r.jsHeapDeltaBytes), String(r.jsHeapDeltaBytes));
  if (r.family === 'canvas') {
    check(`Browser ${r.candidate}: Canvas upload+encode split`, finite(r.phases.uploadMs) && finite(r.phases.encodeMs) && finite(r.phases.totalMs) && r.phases.totalMs >= 0);
  } else {
    check(`Browser ${r.candidate}: import/compile + first encode split`, finite(r.phases.importCompileMs) && finite(r.phases.firstEncodeMs));
  }
  if (r.task === 'resize') {
    check(`Browser ${r.candidate}: resize metrics present`, r.outputWidth === 320 && r.outputHeight === 180 && finite(r.qualityVsJsquash?.ssim ?? (r.candidate === 'jsquash-resize' ? 1 : NaN)), JSON.stringify(r.quality ?? r.qualityVsJsquash ?? null));
  } else if (r.task === 'resize-linear') {
    check(`Browser ${r.candidate}: resize output 320×180`, r.outputWidth === 320 && r.outputHeight === 180);
  } else {
    check(`Browser ${r.candidate}: quality metrics present`, r.quality && finite(r.quality.ssim) && (finite(r.quality.psnr) || r.quality.psnr === Infinity));
  }
}
check('Browser: lossless PNG rows SSIM=1', ['gkzlabs-png-l1', 'jsquash-png', 'jsquash-png-oxipng', 'canvas-png'].every((c) => brBy[c]?.quality?.ssim === 1));
check('Browser: Canvas2D rows covered jpeg/png/resize', ['canvas-jpeg', 'canvas-png', 'canvas-resize'].every((c) => brBy[c] && !brBy[c].error));
check('Browser: quantize / linear resize marked capability-only', brBy['gkzlabs-png-quantize']?.capabilityOnly === true && brBy['gkzlabs-resize-linear']?.capabilityOnly === true);

// --- 4) Bundle size ----------------------------------------------------------
console.log('\n== Bundle size (static closure; original shipped files) ==');
const bundles = measureAllBundles();
for (const family of Object.keys(bundles)) {
  for (const [codec, b] of Object.entries(bundles[family])) {
    check(`Bundle ${family}/${codec}: wasm found`, b.wasmFiles.length >= 1, JSON.stringify(b.wasmFiles));
    check(`Bundle ${family}/${codec}: no unresolved imports`, b.missing.length === 0, JSON.stringify(b.missing));
    check(`Bundle ${family}/${codec}: brotli/gzip computed`, b.total.brotli > 0 && b.total.gzip > 0 && b.total.raw > 0);
  }
}
const bAvif = bundles.gkzlabs.avif.total;
const bAvifJ = bundles.jsquash.avif.total;
check('Bundle: gkzlabs avif much smaller than jsquash avif', bAvif.brotli < bAvifJ.brotli, `${fmtKB(bAvif.brotli)} vs ${fmtKB(bAvifJ.brotli)}`);

// --- 5) persist + summary ----------------------------------------------------
mkdirSync(resultsDir, { recursive: true });
const failed = checks.filter((c) => !c.ok);
const summary = {
  phase: 1,
  generatedAt: new Date().toISOString(),
  smoke: { passed: failed.length === 0, checks: checks.length, failed: failed.length, failures: failed },
  bundles,
  node,
  browser,
};
writeFileSync(join(resultsDir, 'smoke.json'), JSON.stringify(summary, null, 2) + '\n');
writeFileSync(join(resultsDir, 'smoke-node.json'), JSON.stringify(node, null, 2) + '\n');
writeFileSync(join(resultsDir, 'smoke-browser.json'), JSON.stringify(browser, null, 2) + '\n');

console.log('\nNode rows');
console.table(
  node.rows.map((r) => ({
    candidate: r.candidate,
    task: r.task,
    output: r.outputBytes ?? `${r.outputWidth}x${r.outputHeight}`,
    ssim: r.quality?.ssim ?? r.qualityVsJsquash?.ssim ?? '',
    psnr: r.quality ? (Number.isFinite(r.quality.psnr) ? r.quality.psnr.toFixed(2) : '∞') : '',
    coldMs: r.importCompileMs?.toFixed(1),
    firstMs: r.firstEncodeMs?.toFixed(1),
    peakRSS_MB: r.peakRssBytes ? (r.peakRssBytes / 1048576).toFixed(1) : '',
    capability: r.capabilityOnly ? 'yes' : '',
  })),
);
console.log('\nBrowser rows');
console.table(
  browser.rows.map((r) => ({
    candidate: r.candidate,
    task: r.task,
    output: r.outputBytes ?? `${r.outputWidth}x${r.outputHeight}`,
    ssim: r.quality?.ssim ?? r.qualityVsJsquash?.ssim ?? '',
    psnr: r.quality ? (Number.isFinite(r.quality.psnr) ? r.quality.psnr.toFixed(2) : '∞') : '',
    coldMs: r.phases.importCompileMs?.toFixed(1),
    firstMs: r.phases.firstEncodeMs?.toFixed(1),
    canvasMs: r.phases.totalMs?.toFixed(1),
    heapDeltaMB: r.jsHeapDeltaBytes !== null ? (r.jsHeapDeltaBytes / 1048576).toFixed(2) : '',
    UAM_MB: r.measureUserAgentSpecificMemory ? (r.measureUserAgentSpecificMemory / 1048576).toFixed(1) : '',
    capability: r.capabilityOnly ? 'yes' : '',
  })),
);
console.log('\nBundle size (static closure; kB)');
const bundleRows = [];
for (const [family, entries] of Object.entries(bundles)) {
  for (const [codec, b] of Object.entries(entries)) {
    bundleRows.push({
      candidate: `${family}/${codec}`,
      raw: (b.total.raw / 1024).toFixed(1),
      gzip: (b.total.gzip / 1024).toFixed(1),
      brotli: (b.total.brotli / 1024).toFixed(1),
      files: b.files.length,
      wasm: b.wasmFiles.length,
    });
  }
}
console.table(bundleRows);
console.log(`\nSmoke checks: ${checks.length - failed.length}/${checks.length} passed`);
if (failed.length) {
  console.error('FAILED CHECKS:');
  for (const f of failed) console.error(' -', f.name, f.detail);
  process.exit(1);
}
console.log('SMOKE PASSED — results/smoke.json');
