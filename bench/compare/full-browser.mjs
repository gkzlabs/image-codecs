#!/usr/bin/env node
// Phase 2 browser benchmark (1080p photo): @gkzlabs vs @jsquash vs Canvas2D.
// Reuses the Phase 1 COOP/COEP server; one fresh context/page per candidate.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './run-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TARGET_SSIM = 0.95;

function getJpegQualities() {
  const p = join(here, 'results', 'full-node.json');
  if (!existsSync(p)) throw new Error('Run `node run-node.mjs --full` first (results/full-node.json missing)');
  const full = JSON.parse(readFileSync(p, 'utf8'));
  const out = {};
  for (const r of full.rows) {
    if (r.task === 'jpeg') out[r.candidate] = r.options.quality;
  }
  if (out['gkzlabs-jpeg'] === undefined || out['jsquash-jpeg'] === undefined) {
    throw new Error('full-node.json is missing jpeg tuning rows');
  }
  return out;
}

async function launchChromium() {
  const channel = process.env.PW_CHANNEL ?? 'chrome';
  try {
    return await chromium.launch({ channel, headless: true });
  } catch {
    return await chromium.launch({ headless: true });
  }
}

/* Runs inside the page. */
async function benchInPage(spec) {
  const W = spec.width;
  const H = spec.height;
  const src = new Uint8Array(await (await fetch(spec.inputUrl)).arrayBuffer());
  const quality = await import('/bench/compare/quality.mjs');
  const out = {
    candidate: spec.candidate,
    crossOriginIsolated: self.crossOriginIsolated,
    phases: {},
    rounds: [],
    uploadMs: [],
    encodeMs: [],
    quality: null,
    chosenQuality: null,
  };

  async function decodeAndQuality(bytes) {
    const bmp = await createImageBitmap(new Blob([bytes], { type: spec.mime }));
    const c = new OffscreenCanvas(W, H);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    return quality.measureQuality(new Uint8ClampedArray(src), data, W, H);
  }

  async function sha256hex(bytes) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  if (spec.canvas) {
    const c = spec.canvas;
    if (c.resize) {
      const srcCanvas = new OffscreenCanvas(W, H);
      const sctx = srcCanvas.getContext('2d');
      sctx.putImageData(new ImageData(new Uint8ClampedArray(src), W, H), 0, 0);
      const dst = new OffscreenCanvas(c.width, c.height);
      const dctx = dst.getContext('2d', { willReadFrequently: true });
      dctx.imageSmoothingEnabled = true;
      dctx.imageSmoothingQuality = c.imageSmoothingQuality;
      for (let i = 0; i < spec.rounds; i++) {
        const t = performance.now();
        dctx.drawImage(srcCanvas, 0, 0, c.width, c.height);
        dctx.getImageData(0, 0, c.width, c.height);
        out.rounds.push(performance.now() - t);
      }
      out.phases.setupMs = null;
      out.outputWidth = c.width;
      out.outputHeight = c.height;
      out.outputKind = 'rgba';
    } else {
      // Canvas 2D encode: upload (putImageData) + convertToBlob timed separately.
      const run = async (qualityValue) => {
        const canvas = new OffscreenCanvas(W, H);
        const ctx = canvas.getContext('2d');
        const imgData = new ImageData(new Uint8ClampedArray(src), W, H);
        let t = performance.now();
        ctx.putImageData(imgData, 0, 0);
        const up = performance.now() - t;
        t = performance.now();
        const blob = await canvas.convertToBlob(
          qualityValue !== undefined
            ? { type: c.type, quality: qualityValue }
            : { type: c.type },
        );
        const enc = performance.now() - t;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return { up, enc, bytes };
      };
      if (c.type === 'image/jpeg' && c.tuneTarget) {
        let lo = 0.3;
        let hi = 0.98;
        let best = null;
        for (let i = 0; i < 6 && hi - lo > 0.005; i++) {
          const mid = (lo + hi) / 2;
          const r = await run(mid);
          const q = await decodeAndQuality(r.bytes);
          if (!best || Math.abs(q.ssim - c.tuneTarget) < Math.abs(best.ssim - c.tuneTarget)) {
            best = { quality: mid, ssim: q.ssim };
          }
          if (q.ssim < c.tuneTarget) lo = mid; else hi = mid;
        }
        out.chosenQuality = Number(best.quality.toFixed(3));
      }
      let last = null;
      for (let i = 0; i < spec.rounds; i++) {
        const r = await run(out.chosenQuality ?? undefined);
        out.uploadMs.push(r.up);
        out.encodeMs.push(r.enc);
        out.rounds.push(r.up + r.enc);
        last = r;
      }
      out.quality = await decodeAndQuality(last.bytes);
      out.outputBytes = last.bytes.length;
      out.outputWidth = W;
      out.outputHeight = H;
      out.outputSha256 = await sha256hex(last.bytes);
      out.outputKind = 'bytes';
    }
    out.phases.totalMsMedian = out.rounds[Math.floor(out.rounds.length / 2)];
    return out;
  }

  // WASM modules: measure cold import/compile/init, 1 warm-up, then timed rounds.
  const tAll = performance.now();
  let t = performance.now();
  const mods = [];
  for (const comp of spec.components) mods.push(await import(comp.entry));
  out.phases.importMs = performance.now() - t;
  t = performance.now();
  const bufs = [];
  for (const comp of spec.components) {
    if (comp.autoInit) { bufs.push(null); continue; }
    bufs.push(await (await fetch(comp.wasm)).arrayBuffer());
  }
  out.phases.fetchMs = performance.now() - t;
  t = performance.now();
  const compiled = [];
  for (const ab of bufs) compiled.push(ab ? await WebAssembly.compile(ab) : null);
  out.phases.compileMs = performance.now() - t;
  t = performance.now();
  for (let i = 0; i < spec.components.length; i++) {
    const comp = spec.components[i];
    await mods[i][comp.initName](comp.autoInit ? undefined : compiled[i]);
  }
  out.phases.initMs = performance.now() - t;
  out.phases.importCompileMs =
    out.phases.importMs + out.phases.fetchMs + out.phases.compileMs + out.phases.initMs;

  const gimg = { rgba: src, width: W, height: H };
  const timg = { data: src, width: W, height: H };
  const encodeOnce = async () => {
    if (spec.candidate === 'gkzlabs-jpeg') return mods[0].encodeJpeg(gimg, spec.options);
    if (spec.candidate === 'jsquash-jpeg') return new Uint8Array(await mods[0].default(timg, spec.options));
    if (spec.candidate === 'gkzlabs-png-l1') return mods[0].encodePng(gimg, spec.options);
    if (spec.candidate === 'jsquash-png') return new Uint8Array(await mods[0].default(timg, {}));
    if (spec.candidate === 'jsquash-png-oxipng') {
      const png = new Uint8Array(await mods[0].default(timg, {}));
      return new Uint8Array(await mods[1].default(png, spec.options));
    }
    if (spec.candidate === 'gkzlabs-resize') {
      const r = await mods[0].resizeRgba(gimg, spec.options);
      return { rgba: r.rgba, width: r.width, height: r.height };
    }
    if (spec.candidate === 'jsquash-resize') {
      const r = await mods[0].default(timg, spec.options);
      return { rgba: new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), width: r.width, height: r.height };
    }
    throw new Error(`unknown browser candidate ${spec.candidate}`);
  };

  // first encode (cold) + one warm-up for the timing loop
  t = performance.now();
  let last = await encodeOnce();
  out.phases.firstEncodeMs = performance.now() - t;
  await encodeOnce(); // warm-up
  for (let i = 0; i < spec.rounds; i++) {
    t = performance.now();
    last = await encodeOnce();
    out.rounds.push(performance.now() - t);
  }
  if (spec.format === 'rgba') {
    out.outputKind = 'rgba';
    out.outputWidth = last.width;
    out.outputHeight = last.height;
    const bytes = last.rgba;
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    out.outputSha256 = [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    const bytes = last instanceof Uint8Array ? last : new Uint8Array(last);
    out.outputKind = 'bytes';
    out.outputBytes = bytes.length;
    out.outputWidth = W;
    out.outputHeight = H;
    out.outputSha256 = await sha256hex(bytes);
    out.quality = await decodeAndQuality(bytes);
  }
  out.phases.totalWallMs = performance.now() - tAll;
  return out;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

async function main() {
  const jq = getJpegQualities();
  const { url, close } = await startServer();
  const browser = await launchChromium();
  const browserVersion = browser.version();
  const specs = [
    {
      candidate: 'gkzlabs-jpeg', task: 'jpeg', family: 'gkzlabs', format: 'jpeg', mime: 'image/jpeg',
      options: { quality: jq['gkzlabs-jpeg'], progressive: true }, rounds: 7, width: 1920, height: 1080,
      inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/dist/jpeg.js', wasm: '/dist/wasm/jpeg/jpeg_bg.wasm', initName: 'init' }],
    },
    {
      candidate: 'jsquash-jpeg', task: 'jpeg', family: 'jsquash', format: 'jpeg', mime: 'image/jpeg',
      options: { quality: jq['jsquash-jpeg'], progressive: true }, rounds: 7, width: 1920, height: 1080,
      inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/bench/compare/node_modules/@jsquash/jpeg/encode.js', wasm: '/bench/compare/node_modules/@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm', initName: 'init' }],
    },
    {
      candidate: 'canvas-jpeg', task: 'jpeg', family: 'canvas', format: 'jpeg', mime: 'image/jpeg',
      rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      canvas: { type: 'image/jpeg', tuneTarget: TARGET_SSIM },
    },
    {
      candidate: 'gkzlabs-png-l1', task: 'png', family: 'gkzlabs', format: 'png', mime: 'image/png',
      options: { level: 1 }, rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/dist/png.js', wasm: '/dist/wasm/png/png_bg.wasm', initName: 'init' }],
    },
    {
      candidate: 'jsquash-png', task: 'png', family: 'jsquash', format: 'png', mime: 'image/png',
      options: {}, rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/bench/compare/node_modules/@jsquash/png/encode.js', wasm: '/bench/compare/node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm', initName: 'init' }],
    },
    {
      candidate: 'jsquash-png-oxipng', task: 'png', family: 'jsquash', format: 'png', mime: 'image/png',
      options: { level: 2 }, rounds: 3, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [
        { entry: '/bench/compare/node_modules/@jsquash/png/encode.js', wasm: '/bench/compare/node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm', initName: 'init' },
        { entry: '/bench/compare/node_modules/@jsquash/oxipng/optimise.js', wasm: '/bench/compare/node_modules/@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm', initName: 'init' },
      ],
    },
    {
      candidate: 'canvas-png', task: 'png', family: 'canvas', format: 'png', mime: 'image/png',
      rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      canvas: { type: 'image/png' },
    },
    {
      candidate: 'gkzlabs-resize', task: 'resize', family: 'gkzlabs', format: 'rgba',
      options: { width: 1280, height: 720, filter: 'lanczos3' }, rounds: 7, width: 1920, height: 1080,
      inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/dist/resize.js', wasm: '/dist/wasm/resize/resize_bg.wasm', initName: 'init' }],
    },
    {
      candidate: 'jsquash-resize', task: 'resize', family: 'jsquash', format: 'rgba',
      options: { width: 1280, height: 720, method: 'lanczos3', fitMethod: 'stretch', premultiply: true, linearRGB: false },
      rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      components: [{ entry: '/bench/compare/node_modules/@jsquash/resize/index.js', wasm: '/bench/compare/node_modules/@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm', initName: 'initResize' }],
    },
    {
      candidate: 'canvas-resize', task: 'resize', family: 'canvas', format: 'rgba',
      rounds: 7, width: 1920, height: 1080, inputUrl: '/bench/compare/corpus/.cache/photo-1920x1080.rgba',
      canvas: { resize: true, width: 1280, height: 720, imageSmoothingQuality: 'high' },
    },
  ];

  const rows = [];
  try {
    for (const spec of specs) {
      const context = await browser.newContext({ viewport: { width: 640, height: 360 }, bypassCSP: true, serviceWorkers: 'block' });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.goto(url + '/__harness', { waitUntil: 'load' });
      const before = (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null;
      let res;
      try {
        res = await page.evaluate(benchInPage, spec);
      } catch (err) {
        rows.push({ candidate: spec.candidate, task: spec.task, family: spec.family, error: String(err?.stack ?? err).slice(0, 800) });
        await context.close();
        continue;
      }
      const after = (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null;
      const sorted = [...res.rounds].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
      const totalMedian = median(res.rounds);
      const row = {
        candidate: spec.candidate,
        task: spec.task,
        family: spec.family,
        options: spec.canvas?.resize ? { ...spec.canvas } : spec.options ?? (spec.canvas ? { type: spec.canvas.type } : {}),
        chosenQuality: res.chosenQuality,
        outputBytes: res.outputBytes ?? null,
        outputWidth: res.outputWidth,
        outputHeight: res.outputHeight,
        outputSha256: res.outputSha256 ?? null,
        quality: res.quality ?? null,
        medianMs: totalMedian,
        p95Ms: p95,
        rounds: res.rounds,
        uploadMsMedian: res.uploadMs?.length ? median(res.uploadMs) : null,
        encodeMsMedian: res.encodeMs?.length ? median(res.encodeMs) : null,
        setupMs: res.phases?.importCompileMs ?? null,
        cold: res.phases,
        jsHeapDeltaBytes: before !== null && after !== null ? after - before : null,
        crossOriginIsolated: res.crossOriginIsolated,
        error: null,
      };
      rows.push(row);
      console.log(
        `[browser-full] ${row.candidate.padEnd(22)} median ${row.medianMs.toFixed(1)} ms  bytes ${row.outputBytes ?? '-'}  ssim ${row.quality ? row.quality.ssim.toFixed(4) : '-'}`,
      );
      await context.close();
    }
  } finally {
    await browser.close();
    await close();
  }
  const report = {
    runner: 'browser',
    browserVersion,
    input: { id: 'photo-1920x1080', width: 1920, height: 1080 },
    qualityTarget: TARGET_SSIM,
    rows,
  };
  mkdirSync(join(here, 'results'), { recursive: true });
  writeFileSync(join(here, 'results', 'full-browser.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('[full-browser] wrote results/full-browser.json');
}

await main();
