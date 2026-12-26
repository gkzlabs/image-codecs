/**
 * Browser tests — a real browser loads `dist/` over HTTP as native ES modules
 * (no bundler in the way), encodes a canvas `ImageData`, and decodes the result
 * back with `createImageBitmap`.
 *
 * The page also exercises:
 * * CSP: only `script-src 'self' 'wasm-unsafe-eval'` — no `'unsafe-eval'`, so
 *   any glue that used `new Function` (Emscripten) would fail here.
 * * Web Worker: a `WebAssembly.Module` compiled on the main thread is handed to
 *   a worker and used for encoding there (the `WorkerPool` contract).
 *
 * Page-side code lives in `tests/fixtures/harness.js` (plain JS, loaded as a
 * classic script) so nothing in it is touched by the test runner's transform.
 *
 * Run: `npm run test:browser` (builds first). Browser selection:
 *   PW_BROWSER=chromium|firefox|webkit   (default chromium)
 *   PW_CHANNEL=chrome                    (optional, use an installed Chrome)
 */

import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

const PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self' blob:"
    />
    <title>image-codecs browser test</title>
  </head>
  <body>
    <p id="status">ready</p>
    <script src="/tests/fixtures/harness.js"></script>
  </body>
</html>`;

let server: Server;
let baseUrl = '';
let browser: Browser;
let page: Page;
const pageErrors: string[] = [];

function startServer(): Promise<string> {
  return new Promise((resolveUrl) => {
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const pathname = decodeURIComponent(url.pathname);
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
          res.end(PAGE);
          return;
        }
        if (pathname === '/favicon.ico') {
          res.writeHead(204).end();
          return;
        }
        const file = join(root, normalize(pathname));
        if (!file.startsWith(root)) {
          res.writeHead(403).end('forbidden');
          return;
        }
        const data = await readFile(file);
        res.writeHead(200, {
          'content-type': MIME[extname(file)] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(data);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolveUrl(`http://127.0.0.1:${port}`);
    });
  });
}

async function launchBrowser(): Promise<Browser> {
  const wanted = (process.env.PW_BROWSER ?? 'chromium').toLowerCase();
  const engines = { chromium, firefox, webkit } as const;
  const engine = engines[wanted as keyof typeof engines] ?? chromium;
  const attempts: Array<Record<string, unknown>> = [];
  if (wanted === 'chromium') {
    if (process.env.PW_CHANNEL) attempts.push({ channel: process.env.PW_CHANNEL });
    attempts.push({});
    attempts.push({ channel: 'chrome' });
  } else {
    attempts.push({});
  }
  let lastError: unknown;
  for (const options of attempts) {
    try {
      return await engine.launch(options);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`could not launch ${wanted}: ${String(lastError)}`);
}

beforeAll(async () => {
  const built = existsSync(join(root, 'dist', 'index.js')) &&
    existsSync(join(root, 'dist', 'wasm', 'avif', 'avif_bg.wasm'));
  if (!built) {
    throw new Error('dist/ is missing — run `npm run build` first (test:browser does it)');
  }
  baseUrl = await startServer();
  browser = await launchBrowser();
  page = await browser.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof (window as { harness?: unknown }).harness === 'object');
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

/** Call a method on `window.harness` in the page. */
function harness<T>(method: string): Promise<T> {
  return page.evaluate(`window.harness.${method}()`) as Promise<T>;
}

describe('browser: encode → decode round-trip', () => {
  it('encodes ImageData to AVIF, PNG and JPEG and decodes them back', async () => {
    const result = await harness<{
      outputs: Record<string, { bytes: number[]; size: number }>;
      decoded: Record<string, { width: number; height: number }>;
      pngMaxDiff: number;
      source: { width: number; height: number };
    }>('roundTrip');

    expect(Buffer.from(result.outputs.avif.bytes).subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect(Buffer.from(result.outputs.avif.bytes).subarray(8, 12).toString('latin1')).toBe('avif');
    expect(result.outputs.png.bytes.slice(0, 8)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(result.outputs.jpeg.bytes.slice(0, 3)).toEqual([0xff, 0xd8, 0xff]);

    for (const name of ['avif', 'png', 'jpeg']) {
      expect(result.decoded[name]).toEqual(result.source);
      expect(result.outputs[name].size).toBeGreaterThan(100);
    }
    expect(result.pngMaxDiff).toBe(0);
  }, 120_000);

  it('resizes ImageData with Lanczos3 (sRGB and linear light)', async () => {
    const result = await harness<{
      srgb: { width: number; height: number; bytes: number; firstPixel: number[]; lastPixel: number[] };
      linear: { width: number; height: number; bytes: number };
      linearFirst: number[];
    }>('resize');

    expect(result.srgb).toMatchObject({ width: 40, height: 20, bytes: 40 * 20 * 4 });
    expect(result.linear).toMatchObject({ width: 40, height: 20, bytes: 40 * 20 * 4 });
    expect(result.srgb.firstPixel[0]).toBeLessThan(12);
    expect(result.srgb.lastPixel[0]).toBeGreaterThan(243);
    expect(result.srgb.lastPixel[1]).toBeGreaterThan(243);
    expect(result.srgb.lastPixel[3]).toBe(255);
  }, 60_000);

  it('runs inside a Web Worker with a shared WebAssembly.Module', async () => {
    const result = await harness<{ magic?: number[]; size?: number; error?: string }>('worker');
    expect(result.error).toBeUndefined();
    expect(result.magic).toEqual([0xff, 0xd8, 0xff]);
    expect(result.size).toBeGreaterThan(50);
  }, 60_000);
});

describe('browser: API contracts', () => {
  it('rejects oversized images with TOO_MANY_PIXELS', async () => {
    const result = await harness<{ ok: boolean; name?: string; code?: string }>('guard');
    expect(result).toEqual({ ok: false, name: 'CodecError', code: 'TOO_MANY_PIXELS' });
  });

  it('createCodecs() is lazy and standalone encoders keep their metadata', async () => {
    const lazy = await harness<{ before: string[]; afterPng: string[]; afterResize: string[] }>('lazyRegistry');
    expect(lazy.before).toEqual([]);
    expect(lazy.afterPng).toEqual(['png']);
    expect(lazy.afterResize).toEqual(['png', 'rgba']);

    const standalone = await harness<{ format: string; mimeType: string; magic: number[] }>('standaloneEncoder');
    expect(standalone).toMatchObject({ format: 'jpeg', mimeType: 'image/jpeg' });
    expect(standalone.magic).toEqual([0xff, 0xd8, 0xff]);
  });

  it('ran without any page errors (CSP compliant)', () => {
    expect(pageErrors).toEqual([]);
  });
});

describe('browser: lossy palette PNG + pipeline', () => {
  it('writes a lossy 8-bit palette PNG much smaller than the 32-bit PNG and decodes it back', async () => {
    const result = await harness<{
      losslessSize: number;
      lossySize: number;
      lossyDitherSize: number;
      lossyColorType: number;
      losslessDims: { width: number; height: number };
      lossyDims: { width: number; height: number };
      meanDiff: number;
      maxDiff: number;
      colors: number;
      indices: number;
      paletteBytes: number;
      hasAlpha: boolean;
    }>('lossyPng');

    expect(result.lossyColorType).toBe(3); // indexed PNG
    expect(result.losslessDims).toEqual({ width: 96, height: 64 });
    expect(result.lossyDims).toEqual({ width: 96, height: 64 });
    expect(result.colors).toBeLessThanOrEqual(64);
    expect(result.indices).toBe(96 * 64);
    expect(result.paletteBytes).toBe(result.colors * 4);
    expect(result.hasAlpha).toBe(false);
    // Clearly smaller than the lossless RGBA PNG
    expect(result.lossySize).toBeLessThan(result.losslessSize * 0.6);
    expect(result.lossyDitherSize).toBeLessThan(result.losslessSize * 0.7);
    // Decoded pixels stay visually close to the source
    expect(result.meanDiff).toBeLessThan(24);
    expect(result.maxDiff).toBeLessThan(110);
  }, 60_000);

  it('keeps transparency in a palette PNG (tRNS) through the browser decoder', async () => {
    const result = await harness<{
      colorType: number;
      chunks: string[];
      leftAlpha: number;
      rightAlpha: number;
      rightRed: number;
      size: number;
    }>('transparentLossyPng');

    expect(result.colorType).toBe(3);
    expect(result.chunks).toContain('PLTE');
    expect(result.chunks).toContain('tRNS');
    expect(result.leftAlpha).toBe(0); // cleared area stays fully transparent
    expect(result.rightAlpha).toBe(255); // painted area stays opaque
    expect(result.rightRed).toBeGreaterThan(50);
    expect(result.size).toBeGreaterThan(100);
  }, 60_000);

  it('runs resize → quantize → encode in the pipeline (one buffer, indexed PNG out)', async () => {
    const result = await harness<{
      pipelineSize: number;
      losslessSize: number;
      colorType: number;
      dims: { width: number; height: number };
      dimsFromCanvas: { width: number; height: number };
      steps: number;
      indexedColors: number;
      indexedLength: number;
      indexedWidth: number;
    }>('pipelineEncode');

    expect(result.colorType).toBe(3);
    expect(result.dims).toEqual({ width: 48, height: 32 });
    expect(result.dimsFromCanvas).toEqual({ width: 48, height: 32 });
    expect(result.pipelineSize).toBeLessThan(result.losslessSize);
    expect(result.steps).toBe(2);
    expect(result.indexedColors).toBeLessThanOrEqual(8);
    // resize({ width: 16 }) on 96x64 → 16x11 (aspect ratio kept)
    expect(result.indexedLength).toBe(16 * 11);
    expect(result.indexedWidth).toBe(16);
  }, 60_000);
});

describe('browser: ops + SVG rasterizer + full pipeline', () => {
  it('rasterizes SVG → resize → composite → sharpen → PNG/AVIF/JPEG in the browser', async () => {
    const result = await harness<{
      magic: { png: number[]; avif: number[]; jpeg: number[] };
      pngColorType: number;
      dims: Record<'png' | 'avif' | 'jpeg', { width: number; height: number }>;
      sizes: Record<'png' | 'avif' | 'jpeg', number>;
      overlayPixel: number[];
      svgPixel: number[];
      steps: number;
      directDims: { width: number; height: number };
    }>('svgPipeline');

    expect(result.magic.png).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(Buffer.from(result.magic.avif).toString('latin1')).toBe('ftypavif');
    expect(result.magic.jpeg).toEqual([0xff, 0xd8, 0xff]);
    expect(result.pngColorType).toBe(2);
    for (const format of ['png', 'avif', 'jpeg'] as const) {
      expect(result.dims[format]).toEqual({ width: 64, height: 32 });
      expect(result.sizes[format]).toBeGreaterThan(50);
    }
    // bottom-right 8×8 block is the opaque blue overlay (0,128,255)
    expect(result.overlayPixel).toEqual([0, 128, 255, 255]);
    // top-left still shows the SVG gradient + dark background paint
    expect(result.svgPixel[3]).toBe(255);
    expect(result.svgPixel[0]).toBeGreaterThan(150); // pinkish start of #ff0055 → #00ccff
    expect(result.svgPixel[2]).toBeGreaterThan(30);
    expect(result.steps).toBe(3);
    expect(result.directDims).toEqual({ width: 40, height: 20 });
  }, 120_000);

  it('runs ops + svg subpaths in the browser (grayscale, blur, trim, ICC, rasterize)', async () => {
    const result = await harness<{
      grayChannelsEqual: boolean;
      graySize: number;
      blurredDiffers: boolean;
      trimmed: { x: number; y: number; width: number; height: number };
      iccLength: number;
      iccMatches: boolean;
      rasterDims: { width: number; height: number };
      rasterPixel: number[];
      svgError: string | null;
      wrappersOk: boolean;
    }>('opsAndSvg');

    expect(result.wrappersOk).toBe(true);
    expect(result.grayChannelsEqual).toBe(true);
    expect(result.graySize).toBe(32 * 32 * 4);
    expect(result.blurredDiffers).toBe(true);
    expect(result.trimmed).toEqual({ x: 4, y: 4, width: 8, height: 8 });
    expect(result.iccLength).toBe(616);
    expect(result.iccMatches).toBe(true);
    expect(result.rasterDims).toEqual({ width: 10, height: 5 });
    expect(result.rasterPixel).toEqual([0, 255, 0, 255]);
    expect(result.svgError).toBe('DECODE_FAILED');
  }, 60_000);
});
