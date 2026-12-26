/**
 * v0.6.2 — `init(source?)` on every WASM subpath + package exports for the
 * `.wasm` / glue files. Runs in its own Vitest file so no codec module has been
 * instantiated by earlier tests (module graph is isolated per test file).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { encodeAvif, init as initAvif } from '../src/avif.js';
import { encodeJpeg, init as initJpeg } from '../src/jpeg.js';
import { init as initOps, blurRgba } from '../src/ops.js';
import { encodePng, init as initPng } from '../src/png.js';
import { init as initQuantize, quantizeRgba } from '../src/quantize.js';
import { init as initResize, resizeRgba } from '../src/resize.js';
import { init as initSvg, rasterizeSvg } from '../src/svg.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmPath = (name: string): string => join(root, 'src', 'wasm', name, `${name}_bg.wasm`);
const wasmBytes = (name: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(readFileSync(wasmPath(name))) as Uint8Array<ArrayBuffer>;
const freshGlue = (name: string): string =>
  new URL(`../src/wasm/${name}/${name}.js?fresh=${Date.now()}-${Math.random()}`, import.meta.url).href;

function photo(width: number, height: number) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = (x * 255) / width;
      rgba[o + 1] = (y * 255) / height;
      rgba[o + 2] = (x * 3 + y * 5) % 256;
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

const XMLNS = 'http://www.w3.org/2000/svg';
const RED_RECT = `<svg xmlns="${XMLNS}" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>`;

describe('init(WebAssembly.Module) — shared module, idempotent + concurrent dedupe', () => {
  it('instantiates the module exactly once across concurrent and repeated init() calls; output is bit-identical to auto-init', async () => {
    const module = await WebAssembly.compile(wasmBytes('png'));
    const instantiate = vi.spyOn(WebAssembly, 'instantiate');
    try {
      await Promise.all([initPng(module), initPng(module), initPng(module)]);
      await initPng(module);
      await initPng(module);
      expect(instantiate).toHaveBeenCalledTimes(1);
    } finally {
      instantiate.mockRestore();
    }

    const img = photo(24, 16);
    const viaInit = await encodePng(img, { level: 1 });
    // fresh glue instance = the auto-init path with BufferSource, independent of the cached module
    const reference = await encodePng(img, {
      level: 1,
      wasm: wasmBytes('png'),
      glueUrl: freshGlue('png'),
    });
    expect(viaInit).toEqual(reference);
  }, 60_000);

  it('works for avif and jpeg too — bit-identical to auto-init', async () => {
    const img = photo(24, 16);

    await initAvif(await WebAssembly.compile(wasmBytes('avif')));
    const avifViaInit = await encodeAvif(img, { quality: 55, speed: 10 });
    const avifReference = await encodeAvif(img, {
      quality: 55,
      speed: 10,
      wasm: wasmBytes('avif'),
      glueUrl: freshGlue('avif'),
    });
    expect(avifViaInit).toEqual(avifReference);

    await initJpeg(await WebAssembly.compile(wasmBytes('jpeg')));
    const jpegViaInit = await encodeJpeg(img, { quality: 75 });
    const jpegReference = await encodeJpeg(img, {
      quality: 75,
      wasm: wasmBytes('jpeg'),
      glueUrl: freshGlue('jpeg'),
    });
    expect(jpegViaInit).toEqual(jpegReference);
  }, 60_000);

  it('accepts Module, Response, file URL string, BufferSource and no argument across the other subpaths', async () => {
    const img = photo(16, 16);

    await initResize(await WebAssembly.compile(wasmBytes('resize')));
    expect((await resizeRgba(img, { width: 8, height: 8 })).rgba.length).toBe(8 * 8 * 4);

    await initQuantize(new Response(wasmBytes('quantize') as BodyInit));
    const q = await quantizeRgba(img, { colors: 4, dither: 'none' });
    expect(q.colors).toBeLessThanOrEqual(4);

    await initOps(`file://${wasmPath('ops')}`);
    expect((await blurRgba(img, { sigma: 0 })).rgba.length).toBe(img.rgba.length);

    await initSvg(wasmBytes('svg'));
    expect((await rasterizeSvg(RED_RECT)).rgba.length).toBe(64);

    // no-arg form is accepted (bundled default; resolves immediately when already initialised)
    await expect(initPng()).resolves.toBeUndefined();
  }, 60_000);

  it('package exports expose the wasm binaries and glue modules', () => {
    for (const name of ['avif', 'png', 'jpeg', 'resize', 'quantize', 'ops', 'svg']) {
      for (const spec of [
        `@gkzlabs/image-codecs/wasm/${name}/${name}_bg.wasm`,
        `@gkzlabs/image-codecs/dist/wasm/${name}/${name}_bg.wasm`,
      ]) {
        const url = import.meta.resolve(spec);
        expect(url).toMatch(new RegExp(`/dist/wasm/${name}/${name}_bg\\.wasm$`));
        expect(existsSync(fileURLToPath(url))).toBe(true);
      }
      const glueUrl = import.meta.resolve(`@gkzlabs/image-codecs/wasm/${name}/${name}.js`);
      expect(glueUrl).toMatch(new RegExp(`/dist/wasm/${name}/${name}\\.js$`));
      expect(existsSync(fileURLToPath(glueUrl))).toBe(true);
    }
  });
});
