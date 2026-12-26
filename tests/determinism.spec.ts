/**
 * v1.0.0 output contract lock — every codec/op/pipeline output for fixed inputs
 * has a SHA-256 recorded in `tests/fixtures/golden-hashes-v1.0.json`. Any change
 * to these hashes is a breaking change and requires a major version bump.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  blurRgba,
  compositeRgba,
  convertIccToSrgb,
  cropRgba,
  encodeAvif,
  encodeJpeg,
  encodePng,
  encodePngIndexed,
  flipRgba,
  fromRgba,
  grayscaleRgba,
  quantizeRgba,
  rasterizeSvg,
  resizeRgba,
  rotateRgba,
  sharpenRgba,
  trimRgba,
} from '../src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const golden = JSON.parse(readFileSync(join(root, 'tests', 'fixtures', 'golden-hashes-v1.0.json'), 'utf8')) as {
  outputs: Record<string, { sha256: string; length: number }>;
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function photo(w: number, h: number) {
  const rgba = new Uint8Array(w * h * 4);
  let seed = 0x9e3779b9;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const grain = (seed >>> 24) % 21;
      const i = (y * w + x) * 4;
      rgba[i] = Math.min(255, Math.floor((x / w) * 200) + grain);
      rgba[i + 1] = Math.min(255, Math.floor((y / h) * 180) + ((x + y) % 40));
      rgba[i + 2] = (x * 3 + y * 5) % 201;
      rgba[i + 3] = 255;
    }
  }
  return { rgba, width: w, height: h };
}

describe('v1.0.0 deterministic output contract', () => {
  const img = photo(64, 48);
  const alphaImg = (() => {
    const copy = photo(64, 48);
    const rgba = copy.rgba.slice();
    for (let i = 0; i < rgba.length; i += 4) rgba[i + 3] = 40 + ((i * 7) % 216);
    return { rgba, width: 64, height: 48 };
  })();
  const overlay = {
    rgba: new Uint8Array(16 * 12 * 4).map((_, i) => (i % 4 === 3 ? 180 : (i * 9) % 256)),
    width: 16,
    height: 12,
  };
  const bordered = (() => {
    const rgba = new Uint8Array(32 * 24 * 4);
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 32; x++) {
        const i = (y * 32 + x) * 4;
        const inner = x >= 4 && x < 28 && y >= 4 && y < 20;
        rgba[i] = inner ? 200 : 0;
        rgba[i + 1] = inner ? 120 : 0;
        rgba[i + 2] = inner ? 40 : 0;
        rgba[i + 3] = inner ? 255 : 0;
      }
    }
    return { rgba, width: 32, height: 24 };
  })();
  const icc = new Uint8Array(readFileSync(join(root, 'tests', 'fixtures', 'srgb.icc')));

  const cases: Record<string, () => Promise<Uint8Array>> = {
    'avif-q60-s8': () => encodeAvif(img, { quality: 60, speed: 8 }),
    'jpeg-q82-progressive': () => encodeJpeg(img, { quality: 82, progressive: true }),
    'jpeg-q82-420': () => encodeJpeg(img, { quality: 82, progressive: true, chromaSubsampling: '4:2:0' }),
    'png-l0': () => encodePng(img, { level: 0 }),
    'png-l1': () => encodePng(img, { level: 1 }),
    'png-l2': () => encodePng(img, { level: 2 }),
    'png-l1-alpha': () => encodePng(alphaImg, { level: 1 }),
    'quantize-256-floyd': async () => {
      const q = await quantizeRgba(alphaImg, { colors: 64, dither: 'floyd-steinberg' });
      return Buffer.concat([Buffer.from(q.indices), Buffer.from(q.palette)]);
    },
    'png-indexed-l1': async () => {
      const q = await quantizeRgba(alphaImg, { colors: 64, dither: 'ordered' });
      return encodePngIndexed(q, { level: 1 });
    },
    'resize-lanczos3-srgb': async () => (await resizeRgba(img, { width: 40, height: 30, filter: 'lanczos3' })).rgba,
    'resize-mitchell-srgb': async () => (await resizeRgba(img, { width: 40, height: 30, filter: 'mitchell' })).rgba,
    'resize-bilinear-srgb': async () => (await resizeRgba(img, { width: 40, height: 30, filter: 'bilinear' })).rgba,
    'resize-lanczos3-linear': async () =>
      (await resizeRgba(alphaImg, { width: 40, height: 30, filter: 'lanczos3', linearLight: true })).rgba,
    'ops-crop': async () => (await cropRgba(img, { x: 4, y: 6, width: 40, height: 30 })).rgba,
    'ops-trim': async () => (await trimRgba(bordered, {})).rgba,
    'ops-rotate-90': async () => (await rotateRgba(img, { degrees: 90 })).rgba,
    'ops-flip-h': async () => (await flipRgba(img, { axis: 'horizontal' })).rgba,
    'ops-composite': async () => (await compositeRgba(img, overlay, { x: 10, y: 8, opacity: 0.7 })).rgba,
    'ops-blur-sigma2': async () => (await blurRgba(img, { sigma: 2 })).rgba,
    'ops-sharpen-1-1': async () => (await sharpenRgba(img, { sigma: 1, amount: 1 })).rgba,
    'ops-grayscale': async () => (await grayscaleRgba(img, {})).rgba,
    'ops-icc-srgb': async () => (await convertIccToSrgb(alphaImg, icc)).rgba,
    'svg-red-rect': async () =>
      (await rasterizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="18"><rect width="32" height="18" fill="#ff0000"/></svg>',
        { width: 32, height: 18 },
      )).rgba,
    'pipeline-resize-quantize-png': () =>
      fromRgba(img).resize({ width: 40, height: 30, filter: 'lanczos3' }).quantize({ colors: 32, dither: 'floyd-steinberg' }).encode('png', { level: 1 }),
  };

  it('covers every codec/op family in the fixture', () => {
    expect(Object.keys(golden.outputs)).toEqual(expect.arrayContaining(Object.keys(cases)));
  });

  it('matches every locked v1.0.0 golden SHA-256', async () => {
    const results: Record<string, { sha256: string; length: number }> = {};
    for (const [name, run] of Object.entries(cases)) {
      const out = await run();
      results[name] = { sha256: sha256(out), length: out.length };
    }
    expect(results).toEqual(golden.outputs);
  });
});
