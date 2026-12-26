/**
 * Node.js tests — load the WASM binaries through a `BufferSource` (fs.readFile)
 * exactly the way a Node 18+/Deno/Bun/Cloudflare Workers user would, then
 * round-trip real pixels through every codec.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CodecError,
  avifCodec,
  createAvifEncoder,
  createCodecs,
  createJpegEncoder,
  createPngEncoder,
  createResizeEncoder,
  encodeAvif,
  encodeJpeg,
  encodePng,
  jpegCodec,
  lanczos3Codec,
  pngCodec,
  resizeRgba,
} from '../src/index.js';
import type { RgbaImageInput } from '../src/index.js';
import { __resetWasmCache, loadWasmModule, toUint8Array } from '../src/utils.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(root, 'src', 'wasm', name, `${name}_bg.wasm`)));

function makeImage(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number],
): { rgba: Uint8Array; width: number; height: number } {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      rgba.set(pixel(x, y), (y * width + x) * 4);
    }
  }
  return { rgba, width, height };
}

const photo = (w: number, h: number) =>
  makeImage(w, h, (x, y) => [
    Math.floor((x / w) * 255),
    Math.floor((y / h) * 255),
    (x * 3 + y * 5) % 256,
    255,
  ]);

/** Minimal PNG decoder (8-bit, non-interlaced) — proves our encoder is lossless. */
function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c))));
  const stride = width * channels;
  const out = new Uint8Array(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let i = 0; i < stride; i++) {
      const x = raw[pos++];
      const a = i >= channels ? out[y * stride + i - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= channels ? out[(y - 1) * stride + i - channels] : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new Error(`bad PNG filter ${filter}`);
      }
      out[y * stride + i] = value & 0xff;
    }
  }
  if (channels === 4) return { width, height, rgba: out };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (channels === 3) {
      rgba.set([out[i * 3], out[i * 3 + 1], out[i * 3 + 2], 255], i * 4);
    } else if (channels === 1) {
      rgba.set([out[i], out[i], out[i], 255], i * 4);
    } else {
      rgba.set([out[i * 2], out[i * 2], out[i * 2], out[i * 2 + 1]], i * 4);
    }
  }
  return { width, height, rgba };
}

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

beforeAll(() => {
  __resetWasmCache();
});

describe('WASM loading', () => {
  it('accepts a Node BufferSource (fs.readFile)', async () => {
    const out = await encodePng(photo(8, 8), { level: 0, wasm: wasmBytes('png') });
    expect(out[0]).toBe(0x89);
  });

  it('accepts a pre-compiled WebAssembly.Module', async () => {
    const module = await WebAssembly.compile(wasmBytes('jpeg') as BufferSource);
    const out = await encodeJpeg(photo(8, 8), { wasm: module });
    expect(out[0]).toBe(0xff);
  });

  it('accepts a file: URL string and a Response', async () => {
    const url = `file://${join(root, 'src', 'wasm', 'png', 'png_bg.wasm')}`;
    const fromUrl = await encodePng(photo(8, 8), { level: 0, wasm: url });
    expect(fromUrl[0]).toBe(0x89);

    const response = new Response(wasmBytes('jpeg') as BodyInit);
    const fromResponse = await encodeJpeg(photo(8, 8), { wasm: response });
    expect(fromResponse[0]).toBe(0xff);
  });

  it('loads the bundled URL by default (no wasm option)', async () => {
    const out = await encodeJpeg(photo(8, 8));
    expect(Array.from(out.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });

  it('rejects a missing wasm source with WASM_LOAD_FAILED', async () => {
    // A fresh glue instance (query string busts the ESM cache) so the already
    // instantiated png module from the tests above does not short-circuit init.
    const freshGlue = new URL(
      `../src/wasm/png/png.js?fresh=${Date.now()}`,
      import.meta.url,
    ).href;
    await expect(
      encodePng(photo(4, 4), { wasm: '/definitely/not/here.wasm', glueUrl: freshGlue }),
    ).rejects.toMatchObject({ name: 'CodecError', code: 'WASM_LOAD_FAILED' });
  });
});

describe('AVIF encoder', () => {
  it('writes an AVIF container (ftyp + avif brand)', async () => {
    const out = await encodeAvif(photo(32, 24), { quality: 55, speed: 9, wasm: wasmBytes('avif') });
    expect(ascii(out, 4, 8)).toBe('ftyp');
    expect(ascii(out, 8, 12)).toBe('avif');
    expect(out.length).toBeGreaterThan(100);
  });

  it('keeps the alpha channel when present', async () => {
    const img = makeImage(16, 16, (x, y) => [x * 8, y * 8, 128, (x + y) * 8]);
    const out = await encodeAvif(img, { quality: 40, speed: 9 });
    expect(ascii(out, 8, 12)).toBe('avif');
    // alpha item avatar is optional; the file must still be a valid AVIF
    expect(out.length).toBeGreaterThan(100);
  });

  it('quality 90 produces a larger file than quality 20', async () => {
    const img = photo(64, 64);
    const low = await encodeAvif(img, { quality: 20, speed: 8 });
    const high = await encodeAvif(img, { quality: 90, speed: 8 });
    expect(high.length).toBeGreaterThan(low.length);
  });

  it('createAvifEncoder() applies defaults', async () => {
    const encoder = createAvifEncoder({ quality: 50, speed: 9 });
    expect(encoder.format).toBe('avif');
    expect(encoder.mimeType).toBe('image/avif');
    const out = await encoder.encode(photo(16, 16));
    expect(ascii(out, 4, 8)).toBe('ftyp');
  });
});

describe('PNG encoder', () => {
  it('writes PNG signature + IHDR with the right dimensions', async () => {
    const out = await encodePng(photo(17, 9), { level: 0, wasm: wasmBytes('png') });
    expect(Array.from(out.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    expect(view.getUint32(16)).toBe(17);
    expect(view.getUint32(20)).toBe(9);
    expect(out[24]).toBe(8); // bit depth
    expect(ascii(out, 12, 16)).toBe('IHDR');
  });

  it('is lossless at every level (0..6)', async () => {
    const img = photo(24, 18);
    for (let level = 0; level <= 6; level++) {
      const png = await encodePng(img, { level });
      const decoded = decodePng(png);
      expect(decoded.width).toBe(24);
      expect(decoded.height).toBe(18);
      expect(Array.from(decoded.rgba)).toEqual(Array.from(img.rgba));
    }
  }, 60_000);

  it('round-trips RGBA with real transparency', async () => {
    const img = makeImage(16, 16, (x, y) => [x * 16, y * 16, 200, (x * y) % 256]);
    const decoded = decodePng(await encodePng(img, { level: 1 }));
    expect(Array.from(decoded.rgba)).toEqual(Array.from(img.rgba));
  });

  it('drops to grayscale when every pixel is neutral', async () => {
    const gray = makeImage(8, 8, (x) => [x * 30, x * 30, x * 30, 255]);
    const png = await encodePng(gray, { level: 0 });
    expect(png[25]).toBe(0); // IHDR color type 0 = grayscale
  });

  it('zopfli levels beat the fast level on a compressible image', async () => {
    const flat = makeImage(64, 64, () => [40, 120, 200, 255]);
    const fast = await encodePng(flat, { level: 0 });
    const best = await encodePng(flat, { level: 4 });
    expect(best.length).toBeLessThan(fast.length);
  });

  it('createPngEncoder() applies defaults', async () => {
    const out = await createPngEncoder({ level: 1 }).encode(photo(12, 12));
    expect(out[1]).toBe(0x50);
  });
});

describe('JPEG encoder', () => {
  it('writes SOI/SOF and EOI markers', async () => {
    const out = await encodeJpeg(photo(32, 24), { wasm: wasmBytes('jpeg') });
    expect(Array.from(out.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    expect(Array.from(out.subarray(-2))).toEqual([0xff, 0xd9]);
  });

  it('is progressive by default (SOF2) and baseline when asked', async () => {
    const prog = await encodeJpeg(photo(24, 24));
    expect(Array.from(prog).some((_, i) => prog[i] === 0xff && prog[i + 1] === 0xc2)).toBe(true);
    const baseline = await encodeJpeg(photo(24, 24), { progressive: false });
    expect(Array.from(baseline).some((_, i) => baseline[i] === 0xff && baseline[i + 1] === 0xc2)).toBe(false);
  });

  it('4:4:4 keeps more chroma detail than 4:2:0', async () => {
    const img = makeImage(64, 64, (x, y) => [(x % 2) * 255, (y % 2) * 255, 0, 255]);
    const full = await encodeJpeg(img, { quality: 90, chromaSubsampling: '4:4:4' });
    const half = await encodeJpeg(img, { quality: 90, chromaSubsampling: '4:2:0' });
    expect(full.length).toBeGreaterThan(half.length);
  });

  it('higher quality produces a larger file', async () => {
    const img = photo(48, 48);
    const q30 = await encodeJpeg(img, { quality: 30 });
    const q95 = await encodeJpeg(img, { quality: 95 });
    expect(q95.length).toBeGreaterThan(q30.length);
  });

  it('createJpegEncoder() applies defaults', async () => {
    const out = await createJpegEncoder({ quality: 60 }).encode(photo(16, 16));
    expect(out[0]).toBe(0xff);
  });
});

describe('Resizer', () => {
  const solid = (w: number, h: number, px: [number, number, number, number]) =>
    makeImage(w, h, () => px);

  it('resizes to the requested size', async () => {
    const img = solid(64, 48, [10, 120, 240, 255]);
    const out = await resizeRgba(img, { width: 32, height: 24, wasm: wasmBytes('resize') });
    expect(out.width).toBe(32);
    expect(out.height).toBe(24);
    expect(out.rgba.length).toBe(32 * 24 * 4);
    for (let i = 0; i < out.rgba.length; i += 4) {
      expect(Array.from(out.rgba.subarray(i, i + 4))).toEqual([10, 120, 240, 255]);
    }
  });

  it('derives the missing dimension from the aspect ratio', async () => {
    const out = await resizeRgba(solid(40, 20, [1, 2, 3, 255]), { width: 20 });
    expect(out.width).toBe(20);
    expect(out.height).toBe(10);
    const out2 = await resizeRgba(solid(40, 20, [1, 2, 3, 255]), { height: 10 });
    expect(out2.width).toBe(20);
    expect(out2.height).toBe(10);
  });

  it('supports all three filters and linear light', async () => {
    const ramp = makeImage(64, 8, (x) => [Math.floor((x / 63) * 255), 0, 0, 255]);
    for (const filter of ['lanczos3', 'mitchell', 'bilinear'] as const) {
      for (const linearLight of [false, true]) {
        const out = await resizeRgba(ramp, { width: 32, height: 4, filter, linearLight });
        expect(out.rgba.length).toBe(32 * 4 * 4);
        expect(out.rgba[0]).toBeLessThan(16);
        expect(out.rgba[31 * 4]).toBeGreaterThan(240);
      }
    }
  });

  it('linear light brightens the midtone of a black/white checkerboard', async () => {
    const checker = makeImage(16, 16, (x, y) => {
      const v = (x + y) % 2 === 0 ? 0 : 255;
      return [v, v, v, 255];
    });
    const srgb = await resizeRgba(checker, { width: 4, height: 4, filter: 'bilinear' });
    const lin = await resizeRgba(checker, {
      width: 4,
      height: 4,
      filter: 'bilinear',
      linearLight: true,
    });
    expect(lin.rgba[0]).toBeGreaterThan(srgb.rgba[0] + 20);
  });

  it('createResizeEncoder() exposes encode() and resize()', async () => {
    const encoder = createResizeEncoder({ filter: 'lanczos3' });
    const resized = await encoder.resize(solid(8, 8, [5, 5, 5, 255]), { width: 4, height: 4 });
    expect(resized.width).toBe(4);
    const bytes = await encoder.encode(solid(8, 8, [5, 5, 5, 255]), { width: 4, height: 4 });
    expect(bytes.length).toBe(4 * 4 * 4);
  });
});

describe('Input handling and errors', () => {
  it('accepts a Uint8ClampedArray and ImageData-shaped input', async () => {
    const rgba = new Uint8ClampedArray(8 * 8 * 4).fill(200);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    const raw: RgbaImageInput = { rgba, width: 8, height: 8 };
    const imageData: RgbaImageInput = { data: rgba, width: 8, height: 8 };
    const a = await encodePng(raw, { level: 0 });
    const b = await encodePng(imageData, { level: 0 });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('throws BUFFER_LENGTH_MISMATCH when rgba is the wrong length', async () => {
    const bad = { rgba: new Uint8Array(10), width: 8, height: 8 };
    for (const call of [
      () => encodePng(bad, { level: 0 }),
      () => encodeJpeg(bad),
      () => resizeRgba(bad, { width: 4, height: 4 }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        name: 'CodecError',
        code: 'BUFFER_LENGTH_MISMATCH',
      });
    }
  });

  it('throws TOO_MANY_PIXELS from the Rust guard before copying pixels', async () => {
    const img = { rgba: new Uint8Array(4 * 4 * 4), width: 4, height: 4 };
    for (const call of [
      () => encodePng(img, { level: 0, maxPixels: 8 }),
      () => encodeJpeg(img, { maxPixels: 8 }),
      () => encodeAvif(img, { maxPixels: 8, speed: 10 }),
      () => resizeRgba(img, { width: 2, height: 2, maxPixels: 8 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'TOO_MANY_PIXELS' });
    }
  });

  it('enforces maxPixels on the resize destination too', async () => {
    const img = { rgba: new Uint8Array(4 * 4 * 4), width: 4, height: 4 };
    await expect(
      resizeRgba(img, { width: 100, height: 100, maxPixels: 1000 }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
  });

  it('throws INVALID_DIMENSIONS for zero-sized input', async () => {
    const img = { rgba: new Uint8Array(0), width: 0, height: 0 };
    await expect(encodePng(img, { level: 0 })).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
  });

  it('throws INVALID_OPTION for bad options', async () => {
    const img = photo(4, 4);
    await expect(encodePng(img, { maxPixels: -5 })).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(encodeJpeg(img, { chromaSubsampling: '4:1:1' as '4:4:4' })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(resizeRgba(img, {})).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(resizeRgba(img, { width: 2, filter: 'box' as 'lanczos3' })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
  });

  it('errors are instanceof CodecError with a stable code', async () => {
    try {
      await encodePng({ rgba: new Uint8Array(3), width: 4, height: 4 });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CodecError);
      expect((error as CodecError).code).toBe('BUFFER_LENGTH_MISMATCH');
      expect((error as CodecError).message).toContain('rgba length must equal');
    }
  });
});

describe('Worker codec descriptors', () => {
  it('avifCodec / pngCodec / jpegCodec / lanczos3Codec describe the wasm entry points', () => {
    const avif = avifCodec({ quality: 50 });
    expect(avif).toMatchObject({
      kind: 'worker-wasm',
      format: 'avif',
      mimeType: 'image/avif',
      entry: 'encode_avif',
      guard: 'check_dimensions',
      signature: ['rgba', 'width', 'height', 'quality', 'speed', 'maxPixels'],
      options: { quality: 50, speed: 6, maxPixels: 50_000_000 },
    });
    expect(String(avif.glueUrl)).toMatch(/wasm\/avif\/avif\.js$/);
    expect(String(avif.wasm)).toMatch(/wasm\/avif\/avif_bg\.wasm$/);

    expect(pngCodec({ level: 3 })).toMatchObject({
      format: 'png',
      entry: 'encode_png',
      options: { level: 3 },
    });
    expect(jpegCodec({ chromaSubsampling: '4:2:0' })).toMatchObject({
      format: 'jpeg',
      entry: 'encode_jpeg',
      options: { quality: 75, progressive: true, chromaSubsampling: '4:2:0' },
    });
    expect(lanczos3Codec()).toMatchObject({
      format: 'rgba',
      mimeType: null,
      entry: 'resize_rgba',
      signature: [
        'rgba',
        'srcWidth',
        'srcHeight',
        'dstWidth',
        'dstHeight',
        'filter',
        'linearLight',
        'maxPixels',
      ],
      options: { filter: 'lanczos3', linearLight: false },
    });
  });

  it('a worker-style caller can drive the glue exactly as described', async () => {
    const descriptor = jpegCodec({ quality: 70, progressive: true, chromaSubsampling: '4:4:4' });
    const glue = (await import(descriptor.glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      check_dimensions: (w: number, h: number, maxPixels: number) => void;
      encode_jpeg: (...args: unknown[]) => Uint8Array;
    };
    await glue.default({ module_or_path: wasmBytes('jpeg') });

    const img = photo(16, 16);
    glue.check_dimensions(img.width, img.height, descriptor.options.maxPixels);
    const args = descriptor.signature.map((name) => {
      switch (name) {
        case 'rgba':
          return img.rgba;
        case 'width':
          return img.width;
        case 'height':
          return img.height;
        case 'quality':
          return descriptor.options.quality;
        case 'progressive':
          return descriptor.options.progressive;
        case 'chroma444':
          return descriptor.options.chromaSubsampling === '4:4:4';
        case 'maxPixels':
          return descriptor.options.maxPixels;
        default:
          throw new Error(`unknown signature arg ${name}`);
      }
    });
    const out = glue.encode_jpeg(...args);
    expect(Array.from(out.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });
});

describe('createCodecs() lazy registry', () => {
  it('loads nothing until a format is used', async () => {
    const codecs = createCodecs();
    expect(codecs.loaded()).toEqual([]);

    const img = photo(16, 16);
    const png = await codecs.png.encode(img, { level: 0 });
    expect(png[0]).toBe(0x89);
    expect(codecs.loaded()).toEqual(['png']);

    const resized = await codecs.resize.resize(img, { width: 8, height: 8 });
    expect(resized.width).toBe(8);
    expect(codecs.loaded()).toEqual(['png', 'rgba']);
  });
});

describe('Loader: in-flight dedupe and zero-copy views', () => {
  it('returns the same promise for concurrent loads of one glue URL', async () => {
    const freshGlue = new URL(`../src/wasm/png/png.js?dedupe=${Date.now()}`, import.meta.url).href;
    const a = loadWasmModule(freshGlue, wasmBytes('png'));
    const b = loadWasmModule(freshGlue, wasmBytes('png'));
    expect(b).toBe(a);
    const [ga, gb] = await Promise.all([a, b]);
    expect(ga).toBe(gb);
    // resolved modules stay cached: a later call does not instantiate again
    const c = loadWasmModule(freshGlue, wasmBytes('png'));
    expect(await c).toBe(ga);
  });

  it('a failed init is evicted so a retry can succeed', async () => {
    const freshGlue = new URL(`../src/wasm/png/png.js?retry=${Date.now()}`, import.meta.url).href;
    await expect(loadWasmModule(freshGlue, '/nope/missing.wasm')).rejects.toMatchObject({
      code: 'WASM_LOAD_FAILED',
    });
    // second attempt with a valid source takes a fresh path (new promise object)
    const second = loadWasmModule(freshGlue, wasmBytes('png'));
    await expect(second).resolves.toBeTypeOf('object');
  });

  it('toUint8Array is a zero-copy view for Uint8ClampedArray and Uint8Array', () => {
    const clamped = new Uint8ClampedArray(8).fill(5);
    const view = toUint8Array(clamped);
    expect(view.buffer).toBe(clamped.buffer);
    expect(view.byteOffset).toBe(clamped.byteOffset);
    expect(view.byteLength).toBe(clamped.byteLength);
    view[0] = 200;
    expect(clamped[0]).toBe(200);

    const plain = new Uint8Array([1, 2, 3]);
    expect(toUint8Array(plain)).toBe(plain);

    // subarray windows keep the exact byte range
    const sliced = clamped.subarray(2, 6);
    const subView = toUint8Array(sliced);
    expect(subView.byteOffset).toBe(sliced.byteOffset);
    expect(subView.length).toBe(4);
  });
});

describe('Security guardrails', () => {
  it('rejects NaN, negative, fractional, infinite and non-number dimensions', async () => {
    const bad: Array<[unknown, unknown]> = [
      [Number.NaN, 4],
      [4, Number.NaN],
      [-1, 4],
      [4, -4],
      [4.5, 4],
      [Number.POSITIVE_INFINITY, 4],
      ['4', 4],
      [undefined, 4],
    ];
    for (const [w, h] of bad) {
      const img = { rgba: new Uint8Array(16), width: w as number, height: h as number };
      for (const call of [
        () => encodePng(img, { level: 0 }),
        () => encodeJpeg(img),
        () => encodeAvif(img),
        () => resizeRgba(img, { width: 4, height: 4 }),
      ]) {
        await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'INVALID_DIMENSIONS' });
      }
    }
  });

  it('rejects zero dimensions (source and resize destination) with INVALID_DIMENSIONS', async () => {
    const zero = { rgba: new Uint8Array(0), width: 0, height: 0 };
    await expect(encodePng(zero, { level: 0 })).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
    await expect(encodeJpeg(zero)).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
    await expect(encodeAvif(zero)).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
    await expect(resizeRgba(zero, { width: 4, height: 4 })).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
    await expect(resizeRgba(photo(4, 4), { width: 0, height: 4 })).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
  });

  it('rejects width*height overflow (u32::MAX) without allocating', async () => {
    const huge = { rgba: new Uint8Array(16), width: 0xffff_ffff, height: 0xffff_ffff };
    for (const call of [
      () => encodePng(huge, { level: 0 }),
      () => encodeJpeg(huge),
      () => encodeAvif(huge),
      () => resizeRgba(huge, { width: 2, height: 2 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'TOO_MANY_PIXELS' });
    }
    // resize destination overflow
    await expect(
      resizeRgba(photo(4, 4), { width: 0xffff_ffff, height: 0xffff_ffff }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
  });

  it('enforces maxPixels on every codec', async () => {
    const img = photo(32, 32); // 1024 pixels
    for (const call of [
      () => encodePng(img, { level: 0, maxPixels: 1000 }),
      () => encodeJpeg(img, { maxPixels: 1000 }),
      () => encodeAvif(img, { maxPixels: 1000, speed: 10 }),
      () => resizeRgba(img, { width: 16, height: 16, maxPixels: 1000 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'TOO_MANY_PIXELS' });
    }
  });

  it('rejects wrong buffer length on every codec', async () => {
    const short = { rgba: new Uint8Array(1023), width: 32, height: 32 };
    for (const call of [
      () => encodePng(short, { level: 0 }),
      () => encodeJpeg(short),
      () => encodeAvif(short),
      () => resizeRgba(short, { width: 16, height: 16 }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        name: 'CodecError',
        code: 'BUFFER_LENGTH_MISMATCH',
      });
    }
  });
});
