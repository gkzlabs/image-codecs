/**
 * WebGPU browser tests — a real browser loads `dist/` over HTTP (secure
 * context on localhost) and exercises `@gkzlabs/image-codecs/webgpu`.
 *
 * - Chromium: launched with `--enable-unsafe-webgpu` (hardware WebGPU where
 *   available, SwiftShader on CI). Parity tests allow the software adapter so
 *   CI still compiles and runs every WGSL shader. `probeWebGpu()` with the
 *   default policy must still reject that software adapter and fall back to
 *   WASM cleanly.
 * - Firefox / WebKit: no WebGPU → the auto-fallback path is verified.
 *
 * Run: `npm run test:webgpu` (builds first). `PW_BROWSER=chromium|firefox|webkit`.
 * `PW_CHANNEL=chrome` forces an installed Chrome.
 */

import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

const PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:"
    />
    <title>image-codecs webgpu test</title>
  </head>
  <body><p id="status">ready</p></body>
</html>`;

let server: Server;
let baseUrl = '';
let browser: Browser;
let context: BrowserContext;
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
          'content-type': MIME[extname(pathname)] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(data);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolveUrl(`http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`);
    });
  });
}

async function launchBrowser(): Promise<Browser> {
  const wanted = (process.env.PW_BROWSER ?? 'chromium').toLowerCase();
  const engines = { chromium, firefox, webkit } as const;
  const engine = engines[wanted as keyof typeof engines] ?? chromium;
  const attempts: Array<Record<string, unknown>> = [];
  if (wanted === 'chromium') {
    const args = [
      '--enable-unsafe-webgpu',
      '--enable-features=Vulkan',
      '--use-angle=swiftshader',
      '--use-gl=angle',
    ];
    if (process.env.PW_CHANNEL) attempts.push({ channel: process.env.PW_CHANNEL, args });
    attempts.push({ args });
    attempts.push({ channel: 'chrome', args });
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
  const built =
    existsSync(join(root, 'dist', 'webgpu.js')) && existsSync(join(root, 'dist', 'pipeline.js'));
  if (!built) {
    throw new Error('dist/ is missing — run `npm run build` first (test:webgpu does it)');
  }
  probeScript = await readFile(join(root, 'tests', 'fixtures', 'webgpu-probe.js'), 'utf8');
  baseUrl = await startServer();
  browser = await launchBrowser();
  context = await browser.newContext();
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon')) {
      pageErrors.push(message.text());
    }
  });
  await page.goto(baseUrl, { waitUntil: 'load' });
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

interface CaseResult {
  name: string;
  max: number;
  width: number;
  height: number;
  error?: string;
}

interface ProbeLike {
  supported: boolean;
  isFallbackAdapter: boolean;
  reason?: string;
  limits: { maxStorageBufferBindingSize: number; maxBufferSize: number; maxComputeWorkgroupSizeX: number } | null;
}

interface WebGpuResult {
  probeDefault: ProbeLike;
  probeAllowSoftware: ProbeLike;
  defaultAccel: { available: boolean; limits: { maxDimension: number; maxBufferSize: number } | null; reasons: Array<[string, string | undefined]> };
  strictError: string | null;
  fallbackParity: number;
  gpu: null | {
    ops: CaseResult[];
    resizeDefaultParity: number;
    chain: CaseResult;
    fullChain: CaseResult;
    png: { size: number; magic: number[]; decoded: { width: number; height: number } };
    fallbackReasonsDuringGpu: string[];
    gpuResidentSteps: number;
    dispose: { availableAfter: boolean; fallbackParityAfterDispose: number; disposeTwiceSafe: boolean };
  };
}

let probeScript = '';

const runAll = (): Promise<WebGpuResult> => page.evaluate(probeScript) as Promise<WebGpuResult>;

describe('webgpu: probe, default policy and auto-fallback', () => {
  it('probeWebGpu() and the default accelerator reject software adapters, others fall back cleanly', async () => {
    const r = await runAll();
    expect(r.probeAllowSoftware.isFallbackAdapter === false || r.probeAllowSoftware.supported).toBe(
      true,
    );
    // No navigator.gpu → no-navigator-gpu; adapter present but software → software-adapter
    if (!r.probeAllowSoftware.supported) {
      expect(['no-navigator-gpu', 'no-adapter']).toContain(r.probeAllowSoftware.reason);
      expect(r.probeDefault.supported).toBe(false);
      expect(r.defaultAccel.available).toBe(false);
      expect(r.defaultAccel.limits).toBeNull();
      expect(r.defaultAccel.reasons[0]?.[0]).toBe('unsupported');
      expect(r.strictError).toBe('CodecError:WEBGPU_UNAVAILABLE');
    } else if (r.probeAllowSoftware.isFallbackAdapter) {
      // SwiftShader / software adapter (CI): default policy rejects it
      expect(r.probeDefault).toMatchObject({
        supported: false,
        isFallbackAdapter: true,
        reason: 'software-adapter',
        limits: null,
      });
      expect(r.defaultAccel.available).toBe(false);
      expect(r.defaultAccel.reasons[0]?.[0]).toBe('software-adapter');
      expect(r.strictError).toBe('CodecError:WEBGPU_UNAVAILABLE');
    } else {
      // Hardware WebGPU adapter: default policy accepts it
      expect(r.probeDefault.supported).toBe(true);
      expect(r.defaultAccel.available).toBe(true);
      expect(r.defaultAccel.limits?.maxBufferSize).toBeGreaterThan(0);
      expect(r.strictError).toBeNull();
    }
    expect(r.fallbackParity).toBe(0);
  });

  it('GPU parity + GPU-resident chain (when an adapter is available; software allowed)', async () => {
    const r = await runAll();
    if (!r.gpu) {
      // Browser without WebGPU (Firefox/WebKit, or CI without SwiftShader):
      // fallback already verified above, nothing else to run here.
      expect(r.probeAllowSoftware.supported).toBe(false);
      return;
    }
    const { ops, chain, fullChain, png, dispose } = r.gpu;
    for (const o of ops) {
      expect(o.error, o.name).toBeUndefined();
      expect(o.max, `${o.name} maxAbsDiff`).toBeLessThanOrEqual(1);
    }
    // ops that should be bit-exact (copies / pure integer ops)
    for (const name of ['flipH', 'flipV', 'rot90', 'rot180', 'rot270', 'crop', 'composite']) {
      expect(ops.find((o) => o.name === name)?.max, name).toBe(0);
    }
    expect(ops.find((o) => o.name === 'blur2')?.max).toBeLessThanOrEqual(1);
    expect(ops.find((o) => o.name === 'sharp1')?.max).toBeLessThanOrEqual(1);
    expect(r.gpu.resizeDefaultParity).toBe(0);
    expect(chain.error).toBeUndefined();
    expect(chain.max).toBeLessThanOrEqual(1);
    expect(fullChain.error).toBeUndefined();
    expect(fullChain.max).toBeLessThanOrEqual(1);
    // GPU readback feeds the WASM PNG encoder
    expect(png.magic).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.decoded).toEqual({ width: 32, height: 24 });
    expect(png.size).toBeGreaterThan(50);
    // no unexpected fallbacks during GPU runs (resize default fallback is the
    // only expected one and it runs in a separate pipeline call)
    // the only fallback is the intentional default-sRGB-resize test (not a GPU op)
    expect(r.gpu.fallbackReasonsDuringGpu).toEqual(['unsupported-op']);
    // dispose() releases the accelerator; later pipelines fall back cleanly (byte-identical)
    expect(dispose.availableAfter).toBe(false);
    expect(dispose.disposeTwiceSafe).toBe(true);
    expect(dispose.fallbackParityAfterDispose).toBe(0);
  });

  it('ran without any page errors (CSP compliant, no eval)', () => {
    expect(pageErrors).toEqual([]);
  });
});
