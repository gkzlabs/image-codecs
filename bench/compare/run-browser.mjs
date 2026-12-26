#!/usr/bin/env node
// Browser (Playwright Chromium) benchmark runner: @gkzlabs/image-codecs vs
// @jsquash/* vs native Canvas2D/OffscreenCanvas. Serves repo dist + bench files
// with COOP/COEP (crossOriginIsolated) for performance.measureUserAgentSpecificMemory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { measureQuality } from './quality.mjs';
import { ensureSmokeInput } from './run-node.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const cacheDir = join(here, '.cache');

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.rgba': 'application/octet-stream',
};

const HARNESS_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>comparative-bench harness</title>
<script type="importmap">
{"imports":{"wasm-feature-detect":"/bench/compare/node_modules/wasm-feature-detect/dist/esm/index.js"}}
</script></head><body><h1>browser benchmark harness</h1></body></html>`;

export const BROWSER_CANDIDATES = {
  'gkzlabs-avif': {
    task: 'avif',
    family: 'gkzlabs',
    format: 'avif',
    mime: 'image/avif',
    options: { quality: 75, speed: 6 },
    components: [{ entry: '/dist/avif.js', wasm: '/dist/wasm/avif/avif_bg.wasm', initName: 'init' }],
  },
  'jsquash-avif': {
    task: 'avif',
    family: 'jsquash',
    format: 'avif',
    mime: 'image/avif',
    options: { quality: 75, speed: 6 },
    components: [
      {
        entry: '/bench/compare/node_modules/@jsquash/avif/encode.js',
        wasm: '/bench/compare/node_modules/@jsquash/avif/codec/enc/avif_enc.wasm',
        initName: 'init',
        // jsquash AVIF auto-selects its MT build inside a crossOriginIsolated
        // page and its init() fetches/compiles the wasm internally.
        autoInit: true,
      },
    ],
  },
  'gkzlabs-jpeg': {
    task: 'jpeg',
    family: 'gkzlabs',
    format: 'jpeg',
    mime: 'image/jpeg',
    options: { quality: 80, progressive: true },
    components: [{ entry: '/dist/jpeg.js', wasm: '/dist/wasm/jpeg/jpeg_bg.wasm', initName: 'init' }],
  },
  'jsquash-jpeg': {
    task: 'jpeg',
    family: 'jsquash',
    format: 'jpeg',
    mime: 'image/jpeg',
    options: { quality: 80, progressive: true },
    components: [
      {
        entry: '/bench/compare/node_modules/@jsquash/jpeg/encode.js',
        wasm: '/bench/compare/node_modules/@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm',
        initName: 'init',
      },
    ],
  },
  'canvas-jpeg': {
    task: 'jpeg',
    family: 'canvas',
    format: 'jpeg',
    mime: 'image/jpeg',
    options: { quality: 0.8 },
    canvas: { type: 'image/jpeg', quality: 0.8 },
  },
  'gkzlabs-png-l1': {
    task: 'png',
    family: 'gkzlabs',
    format: 'png',
    mime: 'image/png',
    options: { level: 1 },
    components: [{ entry: '/dist/png.js', wasm: '/dist/wasm/png/png_bg.wasm', initName: 'init' }],
  },
  'jsquash-png': {
    task: 'png',
    family: 'jsquash',
    format: 'png',
    mime: 'image/png',
    options: {},
    components: [
      {
        entry: '/bench/compare/node_modules/@jsquash/png/encode.js',
        wasm: '/bench/compare/node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm',
        initName: 'init',
      },
    ],
  },
  'jsquash-png-oxipng': {
    task: 'png',
    family: 'jsquash',
    format: 'png',
    mime: 'image/png',
    options: { level: 2 },
    components: [
      {
        entry: '/bench/compare/node_modules/@jsquash/png/encode.js',
        wasm: '/bench/compare/node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm',
        initName: 'init',
      },
      {
        entry: '/bench/compare/node_modules/@jsquash/oxipng/optimise.js',
        wasm: '/bench/compare/node_modules/@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm',
        initName: 'init',
      },
    ],
  },
  'canvas-png': {
    task: 'png',
    family: 'canvas',
    format: 'png',
    mime: 'image/png',
    options: {},
    canvas: { type: 'image/png' },
  },
  'gkzlabs-resize': {
    task: 'resize',
    family: 'gkzlabs',
    format: 'rgba',
    options: { width: 320, height: 180, filter: 'lanczos3' },
    components: [{ entry: '/dist/resize.js', wasm: '/dist/wasm/resize/resize_bg.wasm', initName: 'init' }],
  },
  'jsquash-resize': {
    task: 'resize',
    family: 'jsquash',
    format: 'rgba',
    options: { width: 320, height: 180, method: 'lanczos3', fitMethod: 'stretch', premultiply: true, linearRGB: false },
    components: [
      {
        entry: '/bench/compare/node_modules/@jsquash/resize/index.js',
        wasm: '/bench/compare/node_modules/@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm',
        initName: 'initResize',
      },
    ],
  },
  'canvas-resize': {
    task: 'resize',
    family: 'canvas',
    format: 'rgba',
    options: { width: 320, height: 180, quality: 'high' },
    canvas: { resize: true, width: 320, height: 180, imageSmoothingQuality: 'high' },
  },
  'gkzlabs-png-quantize': {
    task: 'quantize',
    family: 'gkzlabs',
    format: 'png',
    mime: 'image/png',
    options: { colors: 256, dither: 'floyd-steinberg', level: 1 },
    capabilityOnly: true,
    components: [
      { entry: '/dist/png.js', wasm: '/dist/wasm/png/png_bg.wasm', initName: 'init' },
      { entry: '/dist/quantize.js', wasm: '/dist/wasm/quantize/quantize_bg.wasm', initName: 'init' },
    ],
  },
  'gkzlabs-resize-linear': {
    task: 'resize-linear',
    family: 'gkzlabs',
    format: 'rgba',
    options: { width: 320, height: 180, filter: 'lanczos3', linearLight: true },
    capabilityOnly: true,
    components: [{ entry: '/dist/resize.js', wasm: '/dist/wasm/resize/resize_bg.wasm', initName: 'init' }],
  },
};

/** Start the local HTTP server (COOP/COEP on every response). */
export async function startServer() {
  const server = createServer(async (req, res) => {
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    };
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/__harness') {
      res.writeHead(200, { ...headers, 'Content-Type': MIME['.html'] });
      res.end(HARNESS_HTML);
      return;
    }
    let root;
    let rel;
    if (reqUrl.pathname.startsWith('/dist/')) {
      root = join(repoRoot, 'dist');
      rel = reqUrl.pathname.slice('/dist/'.length);
    } else if (reqUrl.pathname.startsWith('/bench/compare/')) {
      root = here;
      rel = reqUrl.pathname.slice('/bench/compare/'.length);
    } else {
      res.writeHead(404, headers);
      res.end('not found');
      return;
    }
    const file = normalize(join(root, rel));
    if (!file.startsWith(root + sep) && file !== root) {
      res.writeHead(403, headers);
      res.end('forbidden');
      return;
    }
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error('not a file');
      const body = await readFile(file);
      res.writeHead(200, {
        ...headers,
        'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': body.length,
      });
      res.end(body);
    } catch {
      res.writeHead(404, headers);
      res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { server, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

async function launchChromium() {
  const channel = process.env.PW_CHANNEL ?? 'chrome';
  try {
    return await chromium.launch({ channel, headless: true });
  } catch (err) {
    console.warn(`[browser] channel ${channel} failed: ${err.message.split('\n')[0]}`);
    return await chromium.launch({ headless: true });
  }
}

/** In-page evaluator: defined here, serialized by Playwright. */
/* c8 ignore start */
async function inPageRun(spec) {
  const W = spec.width;
  const H = spec.height;
  const srcBuf = await (await fetch(spec.inputUrl)).arrayBuffer();
  const src = new Uint8Array(srcBuf);
  const quality = await import('/bench/compare/quality.mjs');
  const result = {
    candidate: spec.candidate,
    crossOriginIsolated: self.crossOriginIsolated,
    userAgent: navigator.userAgent,
    phases: {},
    outputKind: 'bytes',
  };

  async function decodeAndQuality(bytes) {
    const blob = new Blob([bytes], { type: spec.mime });
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(W, H);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    return quality.measureQuality(new Uint8ClampedArray(src), data, W, H);
  }

  async function digest(bytes) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  const tAll = performance.now();

  if (spec.canvas) {
    const opts = spec.canvas;
    if (opts.resize) {
      const srcCanvas = new OffscreenCanvas(W, H);
      const sctx = srcCanvas.getContext('2d');
      const imgData = new ImageData(new Uint8ClampedArray(src), W, H);
      let t = performance.now();
      sctx.putImageData(imgData, 0, 0);
      result.phases.uploadMs = performance.now() - t;
      const out = new OffscreenCanvas(opts.width, opts.height);
      const octx = out.getContext('2d');
      octx.imageSmoothingEnabled = true;
      octx.imageSmoothingQuality = opts.imageSmoothingQuality;
      t = performance.now();
      octx.drawImage(srcCanvas, 0, 0, opts.width, opts.height);
      const data = octx.getImageData(0, 0, opts.width, opts.height).data;
      result.phases.encodeMs = performance.now() - t;
      result.phases.totalMs = result.phases.uploadMs + result.phases.encodeMs;
      result.outputKind = 'rgba';
      result.outputWidth = opts.width;
      result.outputHeight = opts.height;
      result.rgbaBytes = data.byteLength;
      result.outputSha256 = await digest(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      // base64 for 320x180 RGBA is 307KB; avoid apply() stack limit with chunks
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < data.length; i += chunk) {
        binary += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
      }
      result.rgbaBase64 = btoa(binary);
    } else {
      const canvas = new OffscreenCanvas(W, H);
      const ctx = canvas.getContext('2d');
      const imgData = new ImageData(new Uint8ClampedArray(src), W, H);
      let t = performance.now();
      ctx.putImageData(imgData, 0, 0);
      result.phases.uploadMs = performance.now() - t;
      t = performance.now();
      const blob = await canvas.convertToBlob(
        opts.quality !== undefined ? { type: opts.type, quality: opts.quality } : { type: opts.type },
      );
      const bytes = new Uint8Array(await blob.arrayBuffer());
      result.phases.encodeMs = performance.now() - t;
      result.phases.totalMs = result.phases.uploadMs + result.phases.encodeMs;
      result.outputBytes = bytes.length;
      result.outputWidth = W;
      result.outputHeight = H;
      result.outputSha256 = await digest(bytes);
      result.quality = await decodeAndQuality(bytes);
    }
    result.runtime = { family: 'canvas', userAgent: navigator.userAgent };
  } else {
    // module load (import) phase
    let t = performance.now();
    const mods = [];
    for (const comp of spec.components) mods.push(await import(comp.entry));
    result.phases.importMs = performance.now() - t;

    // fetch + compile wasm (except jsquash AVIF whose auto-init picks MT/ST)
    const precompiled = [];
    t = performance.now();
    const wasmBufs = [];
    for (const comp of spec.components) {
      if (comp.autoInit) {
        wasmBufs.push(null);
        continue;
      }
      const ab = await (await fetch(comp.wasm)).arrayBuffer();
      wasmBufs.push(ab);
    }
    result.phases.fetchMs = performance.now() - t;
    t = performance.now();
    for (const ab of wasmBufs) precompiled.push(ab ? await WebAssembly.compile(ab) : null);
    result.phases.compileMs = performance.now() - t;

    // instantiate
    t = performance.now();
    for (let i = 0; i < spec.components.length; i++) {
      const comp = spec.components[i];
      if (comp.autoInit) {
        await mods[i][comp.initName]();
      } else {
        await mods[i][comp.initName](precompiled[i]);
      }
    }
    result.phases.initMs = performance.now() - t;
    result.phases.importCompileMs =
      result.phases.importMs +
      result.phases.fetchMs +
      result.phases.compileMs +
      result.phases.initMs;

    const rgba = new Uint8Array(src);
    const gimg = { rgba, width: W, height: H };
    const timg = { data: rgba, width: W, height: H };
    t = performance.now();
    let out;
    let outW = W;
    let outH = H;
    let kind = 'bytes';
    if (spec.runner === 'gkzlabs-resize' || spec.candidate === 'gkzlabs-resize' || spec.candidate === 'gkzlabs-resize-linear') {
      out = await mods[0].resizeRgba(gimg, spec.options);
      kind = 'rgba';
      outW = out.width;
      outH = out.height;
      out = out.rgba;
    } else if (spec.candidate === 'gkzlabs-avif') {
      out = await mods[0].encodeAvif(gimg, spec.options);
    } else if (spec.candidate === 'gkzlabs-jpeg') {
      out = await mods[0].encodeJpeg(gimg, spec.options);
    } else if (spec.candidate === 'gkzlabs-png-l1' || spec.candidate === 'gkzlabs-png-l2') {
      out = await mods[0].encodePng(gimg, spec.options);
    } else if (spec.candidate === 'gkzlabs-png-quantize') {
      out = await mods[0].encodePng(gimg, spec.options);
    } else if (spec.candidate === 'jsquash-avif') {
      out = new Uint8Array(await mods[0].default(timg, spec.options));
    } else if (spec.candidate === 'jsquash-jpeg') {
      out = new Uint8Array(await mods[0].default(timg, spec.options));
    } else if (spec.candidate === 'jsquash-png') {
      out = new Uint8Array(await mods[0].default(timg, {}));
    } else if (spec.candidate === 'jsquash-png-oxipng') {
      const png = new Uint8Array(await mods[0].default(timg, {}));
      out = new Uint8Array(await mods[1].default(png, spec.options));
    } else if (spec.candidate === 'jsquash-resize') {
      const r = await mods[0].default(timg, spec.options);
      out = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      kind = 'rgba';
      outW = r.width;
      outH = r.height;
    } else {
      throw new Error(`unknown candidate ${spec.candidate}`);
    }
    result.phases.firstEncodeMs = performance.now() - t;
    result.outputKind = kind;
    result.outputWidth = outW;
    result.outputHeight = outH;
    if (kind === 'rgba') {
      result.rgbaBytes = out.byteLength;
      result.outputSha256 = await digest(out);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < out.length; i += chunk) {
        binary += String.fromCharCode.apply(null, out.subarray(i, i + chunk));
      }
      result.rgbaBase64 = btoa(binary);
    } else {
      result.outputBytes = out.length;
      result.outputSha256 = await digest(out);
      result.quality = await decodeAndQuality(out);
    }
    result.runtime = { family: spec.family };
  }

  result.phases.totalWallMs = performance.now() - tAll;

  // Optional standard memory measurement (needs crossOriginIsolated). This API
  // forces a GC and is slow (seconds per call), so run it selectively.
  if (spec.measureUam && typeof performance.measureUserAgentSpecificMemory === 'function') {
    try {
      const m = await performance.measureUserAgentSpecificMemory();
      result.measureUserAgentSpecificMemory = m.bytes ?? null;
    } catch (err) {
      result.measureUserAgentSpecificMemoryError = String(err?.message ?? err);
    }
  } else {
    result.measureUserAgentSpecificMemory = null;
  }
  return result;
}
/* c8 ignore stop */

/** Run the browser smoke matrix. */
export async function runBrowserSmoke() {
  const input = ensureSmokeInput();
  const { server, url, close } = await startServer();
  const browser = await launchChromium();
  const rows = [];
  const runtime = { browserVersion: browser.version(), url };
  try {
    for (const [candidate, cfg] of Object.entries(BROWSER_CANDIDATES)) {
      const context = await browser.newContext({
        viewport: { width: 480, height: 270 },
        bypassCSP: true,
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.goto(url + '/__harness', { waitUntil: 'load' });
      const metricsBefore = await cdp.send('Performance.getMetrics');
      const heapBefore = metricsBefore.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null;
      const spec = {
        candidate,
        width: input.width,
        height: input.height,
        inputUrl: '/bench/compare/.cache/smoke-480x270.rgba',
        // Verify performance.measureUserAgentSpecificMemory() once per run (slow).
        measureUam: candidate === 'gkzlabs-png-l1',
        ...cfg,
      };
      let res;
      try {
        res = await page.evaluate(inPageRun, spec);
      } catch (err) {
        rows.push({ candidate, task: cfg.task, error: String(err?.stack ?? err).slice(0, 800) });
        await context.close();
        continue;
      }
      const metricsAfter = await cdp.send('Performance.getMetrics');
      const heapAfter = metricsAfter.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null;
      const row = {
        candidate,
        task: cfg.task,
        family: cfg.family,
        capabilityOnly: cfg.capabilityOnly ?? false,
        options: cfg.options,
        phases: res.phases,
        outputKind: res.outputKind,
        outputBytes: res.outputBytes ?? null,
        outputWidth: res.outputWidth,
        outputHeight: res.outputHeight,
        outputSha256: res.outputSha256,
        quality: res.quality ?? null,
        crossOriginIsolated: res.crossOriginIsolated,
        measureUserAgentSpecificMemory: res.measureUserAgentSpecificMemory ?? null,
        measureUserAgentSpecificMemoryError: res.measureUserAgentSpecificMemoryError ?? null,
        jsHeapDeltaBytes: heapAfter !== null && heapBefore !== null ? heapAfter - heapBefore : null,
        rgbaBase64: res.rgbaBase64 ?? null,
        error: null,
      };
      rows.push(row);
      await context.close();
    }
  } finally {
    await browser.close();
    await close();
  }

  // cross-candidate resize quality in Node (same quality.mjs)
  const resizeRows = ['gkzlabs-resize', 'jsquash-resize', 'canvas-resize']
    .map((c) => rows.find((r) => r.candidate === c && r.rgbaBase64))
    .filter(Boolean);
  for (const r of resizeRows) {
    r.rgba = Buffer.from(r.rgbaBase64, 'base64');
    delete r.rgbaBase64;
  }
  const ref = rows.find((r) => r.candidate === 'jsquash-resize' && r.rgba);
  if (ref) {
    for (const r of resizeRows) {
      if (r === ref) continue;
      r.qualityVsJsquash = measureQuality(ref.rgba, r.rgba, ref.outputWidth, ref.outputHeight);
    }
  }
  for (const r of resizeRows) delete r.rgba;

  return { runner: 'browser', ...runtime, input: { width: input.width, height: input.height, sha256: input.sha256 }, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runBrowserSmoke();
  mkdirSync(join(here, 'results'), { recursive: true });
  writeFileSync(join(here, 'results', 'smoke-browser.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`[browser] ${report.browserVersion} · crossOriginIsolated=${report.rows[0]?.crossOriginIsolated}`);
  for (const r of report.rows) {
    if (r.error) {
      console.log(`❌ ${r.candidate}: ${r.error.split('\n')[0]}`);
      continue;
    }
    const q = r.quality
      ? `SSIM ${r.quality.ssim.toFixed(4)} / PSNR ${Number.isFinite(r.quality.psnr) ? r.quality.psnr.toFixed(2) : '∞'}`
      : r.qualityVsJsquash
        ? `vs jsquash SSIM ${r.qualityVsJsquash.ssim.toFixed(4)}`
        : '—';
    const p = r.phases;
    const ms = p.importCompileMs !== undefined
      ? `cold ${p.importCompileMs.toFixed(1)} + first ${p.firstEncodeMs.toFixed(1)} ms`
      : `upload ${p.uploadMs.toFixed(1)} + encode ${p.encodeMs.toFixed(1)} = ${p.totalMs.toFixed(1)} ms`;
    console.log(
      `✓ ${r.candidate.padEnd(22)} ${String(r.outputBytes ?? r.outputWidth + 'x' + r.outputHeight).padStart(9)}  ${q.padEnd(30)} ${ms}  heapΔ ${r.jsHeapDeltaBytes !== null ? (r.jsHeapDeltaBytes / 1048576).toFixed(1) + ' MB' : 'n/a'}  UAM=${r.measureUserAgentSpecificMemory !== null ? (r.measureUserAgentSpecificMemory / 1048576).toFixed(1) + ' MB' : 'n/a'}`,
    );
  }
}
