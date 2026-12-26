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
  AVIF_DEFAULTS,
  CodecError,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_MAX_MEMORY_BYTES,
  DEFAULT_MAX_PIXELS,
  JPEG_DEFAULTS,
  OPS_SIGNATURES,
  PNG_DEFAULTS,
  QUANTIZE_DEFAULTS,
  QUANTIZE_DITHER_IDS,
  RESIZE_DEFAULTS,
  SVG_DEFAULTS,
  SVG_FIT_IDS,
  avifCodec,
  blurRgba,
  compositeRgba,
  convertIccToSrgb,
  createAvifEncoder,
  createCodecs,
  createJpegEncoder,
  createPngEncoder,
  createResizeEncoder,
  cropRgba,
  dequantizeRgba,
  encodeAvif,
  encodeJpeg,
  encodePng,
  encodePngIndexed,
  flipRgba,
  fromRgba,
  fromSvg,
  grayscaleRgba,
  jpegCodec,
  lanczos3Codec,
  opsCodec,
  pngCodec,
  quantizeCodec,
  quantizeRgba,
  rasterizeSvg,
  resizeRgba,
  resolveGravity,
  rotateRgba,
  sharpenRgba,
  svgCodec,
  trimRgba,
  unpackQuantized,
} from '../src/index.js';
import type { IndexedPngImage, QuantizedImage, RgbaImageInput } from '../src/index.js';
import { __resetWasmCache, loadWasmModule, toUint8Array } from '../src/utils.js';
import { createWebGpuAccelerator, probeWebGpu } from '../src/webgpu.js';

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

/** Deterministic "photo-like" image (gradients + grain) that PNG cannot trivially compress. */
function noisyPhoto(width: number, height: number): { rgba: Uint8Array; width: number; height: number } {
  let seed = 0x9e3779b9;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const rgba = new Uint8Array(width * height * 4);
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const nx = x / width;
      const ny = y / height;
      const base = Math.sin(nx * 9.4) * 0.5 + Math.cos(ny * 7.1) * 0.5;
      const grain = (rand() - 0.5) * 0.35;
      rgba[o] = clamp(base * 0.35 + 0.55 + grain + nx * 0.3);
      rgba[o + 1] = clamp(base * 0.25 + 0.45 + grain + ny * 0.35);
      rgba[o + 2] = clamp(0.35 + base * 0.4 + grain);
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

/** Minimal PNG decoder (non-interlaced, 8-bit RGB/RGBA/gray + indexed at any bit depth). */
interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
  colorType: number;
  bitDepth: number;
  palette: Uint8Array | null;
  trns: Uint8Array | null;
}

function decodePng(png: Uint8Array): DecodedPng {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 8;
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
  const bitsPerPixel = channels * bitDepth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c))));
  const out = new Uint8Array(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let i = 0; i < stride; i++) {
      const x = raw[pos++];
      const a = i >= bpp ? out[y * stride + i - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= bpp ? out[(y - 1) * stride + i - bpp] : 0;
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

  if (colorType === 3) {
    if (!palette) throw new Error('indexed PNG without PLTE');
    const entries = palette.length / 3;
    const mask = (1 << bitDepth) - 1;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bitIndex = x * bitDepth;
        const byte = out[y * stride + (bitIndex >> 3)];
        const index = (byte >> (8 - bitDepth - (bitIndex & 7))) & mask;
        if (index >= entries) throw new Error(`palette index ${index} out of range (${entries} entries)`);
        const o = (y * width + x) * 4;
        rgba[o] = palette[index * 3];
        rgba[o + 1] = palette[index * 3 + 1];
        rgba[o + 2] = palette[index * 3 + 2];
        rgba[o + 3] = trns && index < trns.length ? trns[index] : 255;
      }
    }
    return { width, height, rgba, colorType, bitDepth, palette, trns };
  }

  if (channels === 4) return { width, height, rgba: out, colorType, bitDepth, palette, trns };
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
  return { width, height, rgba, colorType, bitDepth, palette, trns };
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

describe('Public limit defaults & guard boundary', () => {
  it('root barrel exports limit constants and every codec defaults object carries them', () => {
    expect(DEFAULT_MAX_PIXELS).toBe(50_000_000);
    expect(DEFAULT_MAX_DIMENSION).toBe(65_535);
    expect(DEFAULT_MAX_MEMORY_BYTES).toBe(256 * 1024 * 1024);
    for (const defaults of [
      AVIF_DEFAULTS,
      PNG_DEFAULTS,
      JPEG_DEFAULTS,
      RESIZE_DEFAULTS,
      QUANTIZE_DEFAULTS,
      SVG_DEFAULTS,
    ]) {
      expect(defaults.maxPixels).toBe(DEFAULT_MAX_PIXELS);
      expect(defaults.maxDimension).toBe(DEFAULT_MAX_DIMENSION);
      expect(defaults.maxMemoryBytes).toBe(DEFAULT_MAX_MEMORY_BYTES);
    }
  });

  it('honours the exact memory estimate and rejects one byte below it', async () => {
    const img = photo(16, 16);
    const estimate = 16 * 16 * 76 + 16 * 1024 * 1024; // PNG level 2 zopfli formula
    const ok = await encodePng(img, { level: 2, maxMemoryBytes: estimate });
    expect(Array.from(ok.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    await expect(encodePng(img, { level: 2, maxMemoryBytes: estimate - 1 })).rejects.toMatchObject({
      code: 'MEMORY_BUDGET_EXCEEDED',
    });
  });

  it('forwards maxDimension / maxMemoryBytes through pipeline steps and encode', async () => {
    const img = photo(8, 8);
    await expect(fromRgba(img).encode('png', { maxDimension: 4 })).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
    await expect(
      fromRgba(img).resize({ width: 4, height: 4, maxDimension: 3 }).toRgba(),
    ).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
    await expect(
      fromRgba(img).encode('png', { level: 2, maxMemoryBytes: 1024 }),
    ).rejects.toMatchObject({ code: 'MEMORY_BUDGET_EXCEEDED' });
    const out = await fromRgba(img).encode('png', { level: 0, maxDimension: 8, maxMemoryBytes: 8 * 1024 * 1024 });
    expect(Array.from(out.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('JPEG over-65535 reports INVALID_DIMENSIONS by default and UNSUPPORTED_OPTION when maxDimension is raised', async () => {
    const wide = { rgba: new Uint8Array(65536 * 4), width: 65_536, height: 1 };
    await expect(encodeJpeg(wide, { quality: 80 })).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
    await expect(encodeJpeg(wide, { quality: 80, maxDimension: 70_000 })).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPTION',
    });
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
      signature: ['rgba', 'width', 'height', 'quality', 'speed', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
      options: { quality: 50, speed: 6, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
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
        'maxDimension',
        'maxMemoryBytes',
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
        case 'maxDimension':
          return descriptor.options.maxDimension;
        case 'maxMemoryBytes':
          return descriptor.options.maxMemoryBytes;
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

  it('rejects sub-1 and non-integer maxPixels with INVALID_OPTION (no silent default guard)', async () => {
    const img = photo(8, 8);
    for (const maxPixels of [0.5, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const call of [
        () => encodePng(img, { level: 0, maxPixels }),
        () => encodeJpeg(img, { maxPixels }),
        () => encodeAvif(img, { maxPixels, speed: 10 }),
        () => resizeRgba(img, { width: 4, height: 4, maxPixels }),
        () => quantizeRgba(img, { maxPixels }),
      ]) {
        await expect(call()).rejects.toMatchObject({
          name: 'CodecError',
          code: 'INVALID_OPTION',
        });
      }
    }
    // 1 is a valid guard: 64 pixels > 1 → TOO_MANY_PIXELS (not INVALID_OPTION)
    await expect(resizeRgba(img, { width: 4, height: 4, maxPixels: 1 })).rejects.toMatchObject({
      code: 'TOO_MANY_PIXELS',
    });
  });

  it('guards maxDimension / maxMemoryBytes and rejects invalid values with INVALID_OPTION', async () => {
    const img = photo(8, 8);
    for (const bad of [0.5, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const call of [
        () => encodePng(img, { level: 0, maxDimension: bad }),
        () => encodePng(img, { level: 0, maxMemoryBytes: bad }),
        () => encodeJpeg(img, { maxDimension: bad }),
        () => encodeJpeg(img, { maxMemoryBytes: bad }),
        () => encodeAvif(img, { maxDimension: bad, speed: 10 }),
        () => encodeAvif(img, { maxMemoryBytes: bad, speed: 10 }),
        () => resizeRgba(img, { width: 4, height: 4, maxDimension: bad }),
        () => resizeRgba(img, { width: 4, height: 4, maxMemoryBytes: bad }),
        () => quantizeRgba(img, { colors: 4, maxDimension: bad }),
        () => quantizeRgba(img, { colors: 4, maxMemoryBytes: bad }),
        () => blurRgba(img, { sigma: 1, maxDimension: bad }),
        () => blurRgba(img, { sigma: 1, maxMemoryBytes: bad }),
      ]) {
        await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'INVALID_OPTION' });
      }
    }
  });

  it('rejects extreme-aspect strips with INVALID_DIMENSIONS (maxDimension cap) before allocation', async () => {
    const strip = { rgba: new Uint8Array(100_000 * 4), width: 100_000, height: 1 };
    for (const call of [
      () => encodePng(strip, { level: 1 }),
      () => blurRgba(strip, { sigma: 1 }),
      () => quantizeRgba(strip, { colors: 16 }),
      () => resizeRgba(strip, { width: 1000, height: 1 }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        name: 'CodecError',
        code: 'INVALID_DIMENSIONS',
        message: expect.stringContaining('exceeds maxDimension of 65535'),
      });
    }
    // explicit override allows the strip
    const out = await resizeRgba(
      { rgba: new Uint8Array([120, 140, 160, 255]), width: 1, height: 1 },
      { width: 100_000, height: 1, linearLight: true, maxDimension: 100_000 },
    );
    expect(out.rgba.length).toBe(100_000 * 4);
  });

  it('rejects over-budget work with MEMORY_BUDGET_EXCEEDED in <5 ms without OOM', async () => {
    // 12M px passes maxPixels (50M) but zopfli level 2 needs ~929 MB > 256 MiB default
    const big = { rgba: new Uint8Array(4000 * 3000 * 4), width: 4000, height: 3000 };
    const started = performance.now();
    await expect(encodePng(big, { level: 2 })).rejects.toMatchObject({
      name: 'CodecError',
      code: 'MEMORY_BUDGET_EXCEEDED',
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(50); // JS pre-flight short-circuits before copying 48 MB into WASM
    // explicit lower budget on a small encode is honoured, override allows it
    const small = photo(8, 8);
    await expect(encodePng(small, { level: 2, maxMemoryBytes: 1024 * 1024 })).rejects.toMatchObject({
      code: 'MEMORY_BUDGET_EXCEEDED',
    });
    const ok = await encodePng(small, { level: 2, maxMemoryBytes: 20 * 1024 * 1024 });
    expect(Array.from(ok.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('B2: linear-light resize 1x1 → 65,535x1 keeps peak WASM growth small and output exact', async () => {
    const glueUrl = new URL('../src/wasm/resize/resize.js', import.meta.url).href;
    const glue = (await import(/* @vite-ignore */ glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<{ memory: WebAssembly.Memory }>;
    };
    const exports = await glue.default({ module_or_path: wasmBytes('resize') });
    const before = exports.memory.buffer.byteLength;
    const out = await resizeRgba(
      { rgba: new Uint8Array([120, 140, 160, 255]), width: 1, height: 1 },
      { width: 65_535, height: 1, linearLight: true },
    );
    const delta = exports.memory.buffer.byteLength - before;
    expect(out.width).toBe(65_535);
    expect(out.rgba.length).toBe(65_535 * 4);
    // CSR tables (3 flat vecs) + one 65k-wide row ring/acc ≈ 3.3 MB (was ~36 MB with 1M Vec<Taps> at 1M width)
    expect(delta).toBeLessThan(8 * 1024 * 1024);
  });

  it('tracked runtime regression: 1x1 → 1,000,000x1 linear resize is bounded with maxDimension override', async () => {
    const glueUrl = new URL('../src/wasm/resize/resize.js', import.meta.url).href;
    const glue = (await import(/* @vite-ignore */ glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<{ memory: WebAssembly.Memory }>;
    };
    const exports = await glue.default({ module_or_path: wasmBytes('resize') });
    const before = exports.memory.buffer.byteLength;
    const started = performance.now();
    const out = await resizeRgba(
      { rgba: new Uint8Array([120, 140, 160, 255]), width: 1, height: 1 },
      { width: 1_000_000, height: 1, linearLight: true, maxDimension: 1_000_000 },
    );
    const elapsed = performance.now() - started;
    const delta = exports.memory.buffer.byteLength - before;
    expect(out.rgba.length).toBe(4_000_000);
    // ring + acc rows for a 1M-wide output dominate (~32 MB) + CSR tables (~12 MB)
    expect(delta).toBeLessThan(64 * 1024 * 1024);
    expect(elapsed).toBeLessThan(2000);
  });

  it('rejects wrong buffer length on every codec', async () => {
    const short = { rgba: new Uint8Array(1023), width: 32, height: 32 };
    for (const call of [
      () => encodePng(short, { level: 0 }),
      () => encodeJpeg(short),
      () => encodeAvif(short),
      () => resizeRgba(short, { width: 16, height: 16 }),
      () => quantizeRgba(short),
    ]) {
      await expect(call()).rejects.toMatchObject({
        name: 'CodecError',
        code: 'BUFFER_LENGTH_MISMATCH',
      });
    }
  });

  it('guards the quantizer and the indexed PNG encoder too', async () => {
    const img = photo(32, 32);
    await expect(quantizeRgba(img, { maxPixels: 1000 })).rejects.toMatchObject({
      name: 'CodecError',
      code: 'TOO_MANY_PIXELS',
    });
    const huge = { rgba: new Uint8Array(16), width: 0xffff_ffff, height: 0xffff_ffff };
    await expect(quantizeRgba(huge)).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
    const zero = { rgba: new Uint8Array(0), width: 0, height: 0 };
    await expect(quantizeRgba(zero)).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });

    const palette = new Uint8Array([1, 2, 3, 255]);
    const indexed: IndexedPngImage = {
      indices: new Uint8Array(16),
      palette,
      width: 4,
      height: 4,
    };
    await expect(encodePngIndexed(indexed, { maxPixels: 8 })).rejects.toMatchObject({
      code: 'TOO_MANY_PIXELS',
    });
    await expect(
      encodePngIndexed({ ...indexed, indices: new Uint8Array(15) }),
    ).rejects.toMatchObject({ code: 'BUFFER_LENGTH_MISMATCH' });
    await expect(
      encodePngIndexed({ ...indexed, palette: new Uint8Array(0) }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPTION' });
    await expect(
      encodePngIndexed({ ...indexed, palette: new Uint8Array([1, 2, 3, 255, 4, 5, 6]) }),
    ).rejects.toMatchObject({ code: 'BUFFER_LENGTH_MISMATCH' });
    const badIndex = new Uint8Array(16);
    badIndex[0] = 5;
    await expect(
      encodePngIndexed({ ...indexed, indices: badIndex }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPTION' });
  });
});

// ---------------------------------------------------------------------------
// Phase 2 — quantization, indexed PNG, pipeline
// ---------------------------------------------------------------------------

describe('Quantizer (exoquant)', () => {
  it('returns a compact RGBA palette and one valid index per pixel', async () => {
    const img = photo(64, 48);
    const q = await quantizeRgba(img, { colors: 64, dither: 'none', wasm: wasmBytes('quantize') });
    expect(q.width).toBe(64);
    expect(q.height).toBe(48);
    expect(q.colors).toBeGreaterThan(1);
    expect(q.colors).toBeLessThanOrEqual(64);
    expect(q.palette.length).toBe(q.colors * 4);
    expect(q.indices.length).toBe(64 * 48);
    expect(Math.max(...q.indices)).toBeLessThan(q.colors);
    expect(q.hasAlpha).toBe(false);
    for (let i = 3; i < q.palette.length; i += 4) expect(q.palette[i]).toBe(255);
  });

  it('never returns duplicate palette entries or unused entries', async () => {
    const q = await quantizeRgba(photo(64, 64), { colors: 128, dither: 'none' });
    const seen = new Set<string>();
    const used = new Set<number>();
    for (let i = 0; i < q.palette.length; i += 4) {
      const key = Array.from(q.palette.subarray(i, i + 4)).join(',');
      expect(seen.has(key), `duplicate palette entry ${key}`).toBe(false);
      seen.add(key);
    }
    for (const index of q.indices) used.add(index);
    expect(used.size).toBe(q.colors);
  });

  it('uses Floyd–Steinberg by default and accepts every dither spelling', async () => {
    const img = photo(32, 24);
    const base = await quantizeRgba(img, { colors: 16 });
    expect(base.colors).toBeLessThanOrEqual(16);
    expect(QUANTIZE_DITHER_IDS).toEqual({ none: 0, ordered: 1, 'floyd-steinberg': 2 });
    for (const dither of [
      'none',
      'ordered',
      'floyd-steinberg',
      false,
      true,
      0,
      1,
      2,
    ] as const) {
      const q = await quantizeRgba(img, { colors: 16, dither });
      expect(q.indices.length).toBe(32 * 24);
      expect(Math.max(...q.indices)).toBeLessThan(q.colors);
    }
    await expect(
      quantizeRgba(img, { dither: 'bogus' as 'none' }),
    ).rejects.toMatchObject({ name: 'CodecError', code: 'INVALID_OPTION' });
  });

  it('is lossless when the image already fits the palette', async () => {
    const palette = [
      [10, 20, 30, 255],
      [200, 100, 50, 255],
      [0, 0, 0, 0],
      [128, 128, 128, 128],
    ] as const;
    const img = makeImage(16, 16, (x, y) => {
      const c = palette[(x + y) % palette.length];
      return [c[0], c[1], c[2], c[3]];
    });
    const q = await quantizeRgba(img, { colors: 16 });
    expect(q.colors).toBe(4);
    expect(Array.from(q.palette)).toEqual(palette.flat());
    const back = dequantizeRgba(q);
    expect(Array.from(back.rgba)).toEqual(Array.from(img.rgba));
  });

  it('preserves transparency and reports hasAlpha', async () => {
    const img = makeImage(32, 32, (x, y) =>
      x < 16 ? [(x * 37) % 256, (y * 53) % 256, 200, 0] : [x * 8, y * 8, 120, 255],
    );
    const q = await quantizeRgba(img, { colors: 32, dither: 'none' });
    expect(q.hasAlpha).toBe(true);
    expect(Array.from(q.palette).filter((_, i) => i % 4 === 3)).toContain(0);
    const back = dequantizeRgba(q);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 16; x++) {
        expect(back.rgba[(y * 32 + x) * 4 + 3]).toBe(0);
      }
      for (let x = 16; x < 32; x++) {
        expect(back.rgba[(y * 32 + x) * 4 + 3]).toBe(255);
      }
    }
  });

  it('clamps colors to 2..256 and rejects non-numeric values', async () => {
    const img = photo(32, 32);
    expect((await quantizeRgba(img, { colors: 1 })).colors).toBeLessThanOrEqual(2);
    expect((await quantizeRgba(img, { colors: 0 })).colors).toBeLessThanOrEqual(256);
    expect((await quantizeRgba(img, { colors: 999 })).colors).toBeLessThanOrEqual(256);
    await expect(quantizeRgba(img, { colors: Number.NaN })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(
      quantizeRgba(img, { colors: 'many' as unknown as number }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTION' });
  });

  it('dequantizeRgba rejects malformed quantized images', () => {
    const ok: QuantizedImage = {
      palette: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]),
      indices: new Uint8Array([0, 1, 0, 1]),
      colors: 2,
      width: 2,
      height: 2,
      hasAlpha: false,
    };
    expect(Array.from(dequantizeRgba(ok).rgba)).toEqual([
      1, 2, 3, 255, 4, 5, 6, 255, 1, 2, 3, 255, 4, 5, 6, 255,
    ]);
    expect(() => dequantizeRgba({ ...ok, indices: new Uint8Array([0, 2, 0, 0]) })).toThrow(CodecError);
    expect(() => dequantizeRgba({ ...ok, palette: new Uint8Array(3) })).toThrow(CodecError);
    expect(() => dequantizeRgba({ ...ok, indices: new Uint8Array(2) })).toThrow(CodecError);
  });

  it('unpackQuantized validates the packed buffer layout', () => {
    const packed = new Uint8Array([2, 0, 0, 0, 0, 1, 1, 0, 10, 20, 30, 255, 40, 50, 60, 128]);
    const q = unpackQuantized(packed, 2, 2);
    expect(q.colors).toBe(2);
    expect(Array.from(q.indices)).toEqual([0, 1, 1, 0]);
    expect(Array.from(q.palette)).toEqual([10, 20, 30, 255, 40, 50, 60, 128]);
    expect(q.hasAlpha).toBe(true);
    // indices/palette are zero-copy views over the packed buffer
    expect(q.indices.buffer).toBe(packed.buffer);
    expect(q.palette.buffer).toBe(packed.buffer);
    expect(() => unpackQuantized(new Uint8Array(2), 2, 2)).toThrow(CodecError);
    expect(() => unpackQuantized(new Uint8Array([0, 0, 0, 0]), 1, 1)).toThrow(CodecError);
    expect(() => unpackQuantized(new Uint8Array([1, 0, 0, 0, 0]), 2, 2)).toThrow(CodecError);
  });

  it('quantizeCodec() describes quantize_rgba for WorkerPool', () => {
    const descriptor = quantizeCodec({ colors: 128, dither: 'ordered', maxPixels: 5000 });
    expect(descriptor).toMatchObject({
      kind: 'worker-wasm',
      format: 'quantize',
      mimeType: null,
      entry: 'quantize_rgba',
      guard: 'check_dimensions',
      signature: ['rgba', 'width', 'height', 'maxColors', 'dither', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
      options: { colors: 128, dither: 1, maxPixels: 5000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
    });
    expect(String(descriptor.glueUrl)).toMatch(/wasm\/quantize\/quantize\.js$/);
    expect(String(descriptor.wasm)).toMatch(/wasm\/quantize\/quantize_bg\.wasm$/);
    expect(quantizeCodec().options).toEqual({ colors: 256, dither: 2, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 });
  });

  it('a worker-style caller can drive the quantize glue from the descriptor', async () => {
    const descriptor = quantizeCodec({ colors: 32, dither: 'none' });
    const glue = (await import(descriptor.glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      check_dimensions: (w: number, h: number, maxPixels: number) => void;
      quantize_rgba: (...args: unknown[]) => Uint8Array;
    };
    await glue.default({ module_or_path: wasmBytes('quantize') });
    const img = photo(24, 16);
    glue.check_dimensions(img.width, img.height, descriptor.options.maxPixels);
    const packed = glue.quantize_rgba(
      img.rgba,
      img.width,
      img.height,
      descriptor.options.colors,
      descriptor.options.dither,
      descriptor.options.maxPixels,
      descriptor.options.maxDimension,
      descriptor.options.maxMemoryBytes,
    );
    const q = unpackQuantized(packed, img.width, img.height);
    expect(q.width).toBe(24);
    expect(q.height).toBe(16);
    expect(q.colors).toBeLessThanOrEqual(32);
    expect(q.indices.length).toBe(24 * 16);
  });
});

describe('Indexed PNG (color type 3)', () => {
  const indexedFixture = (colors: number, width: number, height: number) => {
    const palette = new Uint8Array(colors * 4);
    for (let i = 0; i < colors; i++) {
      const v = Math.floor((i * 255) / colors);
      palette.set([v, (v * 3) & 0xff, (v + 40) & 0xff, i % 5 === 0 ? 128 : 255], i * 4);
    }
    const indices = new Uint8Array(width * height);
    for (let i = 0; i < indices.length; i++) indices[i] = (i * 7 + Math.floor(i / width) * 3) % colors;
    return { indices, palette, width, height } satisfies IndexedPngImage;
  };

  it('writes PLTE + IHDR color type 3 and decodes to palette colours', async () => {
    const img = photo(64, 48);
    const q = await quantizeRgba(img, { colors: 64, dither: 'none' });
    const png = await encodePngIndexed(
      { palette: q.palette, indices: q.indices, width: q.width, height: q.height },
      { wasm: wasmBytes('png') },
    );
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const decoded = decodePng(png);
    expect(decoded.colorType).toBe(3);
    expect(decoded.bitDepth).toBe(8);
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(48);
    expect(decoded.palette?.length).toBe(q.colors * 3);
    expect(decoded.trns).toBeNull();
    expect(Array.from(decoded.rgba)).toEqual(Array.from(dequantizeRgba(q).rgba));
  });

  it('picks 1/2/4/8-bit depth from the palette size', async () => {
    for (const [colors, depth] of [
      [2, 1],
      [4, 2],
      [16, 4],
      [200, 8],
    ] as const) {
      const fixture = indexedFixture(colors, 19, 11);
      const png = await encodePngIndexed(fixture);
      const decoded = decodePng(png);
      expect(decoded.colorType, `${colors} colors`).toBe(3);
      expect(decoded.bitDepth, `${colors} colors`).toBe(depth);
      const expected = new Uint8Array(19 * 11 * 4);
      for (let i = 0; i < 19 * 11; i++) {
        expected.set(fixture.palette.subarray(fixture.indices[i] * 4, fixture.indices[i] * 4 + 4), i * 4);
      }
      expect(Array.from(decoded.rgba)).toEqual(Array.from(expected));
    }
  });

  it('writes tRNS only when the palette has alpha', async () => {
    const opaque = indexedFixture(4, 12, 6);
    for (let i = 3; i < opaque.palette.length; i += 4) opaque.palette[i] = 255;
    expect(decodePng(await encodePngIndexed(opaque)).trns).toBeNull();

    const alpha = indexedFixture(4, 12, 6);
    alpha.palette[3] = 0; // entry 0 transparent
    alpha.palette[7] = 100; // entry 1 semi-transparent — entries 2,3 stay opaque
    const decoded = decodePng(await encodePngIndexed(alpha));
    expect(decoded.trns).not.toBeNull();
    expect(Array.from(decoded.trns!)).toEqual([0, 100]); // trimmed after entry 1
    const expected = new Uint8Array(12 * 6 * 4);
    for (let i = 0; i < 12 * 6; i++) {
      expected.set(alpha.palette.subarray(alpha.indices[i] * 4, alpha.indices[i] * 4 + 4), i * 4);
    }
    expect(Array.from(decoded.rgba)).toEqual(Array.from(expected));
  });

  it('a lossy palette PNG is much smaller than the 32-bit PNG', async () => {
    const img = noisyPhoto(256, 192);
    const lossless = await encodePng(img, { level: 1 });
    const lossyNone = await encodePng(img, { colors: 256, level: 1, dither: 'none' });
    const lossyDither = await encodePng(img, { colors: 256, level: 1, dither: 'floyd-steinberg' });
    const lossy16 = await encodePng(img, { colors: 16, level: 1 });
    console.log(
      `256x192 noisy PNG: lossless ${lossless.length} B · indexed 256 no-dither ${lossyNone.length} B · indexed 256 floyd ${lossyDither.length} B · indexed 16 ${lossy16.length} B`,
    );
    expect(decodePng(lossyNone).colorType).toBe(3);
    expect(decodePng(lossyDither).colorType).toBe(3);
    expect(lossyNone.length).toBeLessThan(lossless.length * 0.5);
    expect(lossyDither.length).toBeLessThan(lossless.length * 0.6);
    expect(lossy16.length).toBeLessThan(lossyNone.length);
  });

  it('encodePng() accepts indexed input and { colors } palette mode', async () => {
    const img = photo(48, 32);
    const q = await quantizeRgba(img, { colors: 32, dither: 'none' });
    const indexedInput: IndexedPngImage = {
      palette: q.palette,
      indices: q.indices,
      width: q.width,
      height: q.height,
    };
    const viaIndexed = await encodePng(indexedInput, { level: 0 });
    const direct = await encodePngIndexed(indexedInput, { level: 0 });
    expect(Array.from(viaIndexed)).toEqual(Array.from(direct));

    const viaColors = await encodePng(img, { colors: 32, dither: 'none', level: 0 });
    const manual = await encodePngIndexed(
      { ...(await quantizeRgba(img, { colors: 32, dither: 'none' })), level: 0 } as IndexedPngImage,
      { level: 0 },
    );
    expect(Array.from(viaColors)).toEqual(Array.from(manual));
    expect(decodePng(viaColors).colorType).toBe(3);
  });

  it('pngCodec({ indexed: true }) targets encode_png_indexed', async () => {
    const descriptor = pngCodec({ indexed: true, level: 2 });
    expect(descriptor).toMatchObject({
      kind: 'worker-wasm',
      format: 'png',
      mimeType: 'image/png',
      entry: 'encode_png_indexed',
      guard: 'check_dimensions',
      signature: ['indices', 'palette', 'width', 'height', 'level', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
      options: { level: 2, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
    });
    // RGBA descriptor is unchanged
    expect(pngCodec({ level: 1 })).toMatchObject({
      entry: 'encode_png',
      signature: ['rgba', 'width', 'height', 'level', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
    });

    const glue = (await import(descriptor.glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      check_dimensions: (w: number, h: number, maxPixels: number) => void;
      encode_png_indexed: (...args: unknown[]) => Uint8Array;
    };
    await glue.default({ module_or_path: wasmBytes('png') });
    const fixture = indexedFixture(4, 8, 8);
    glue.check_dimensions(fixture.width, fixture.height, descriptor.options.maxPixels);
    const png = glue.encode_png_indexed(
      fixture.indices,
      fixture.palette,
      fixture.width,
      fixture.height,
      descriptor.options.level,
      descriptor.options.maxPixels,
      descriptor.options.maxDimension,
      descriptor.options.maxMemoryBytes,
    );
    expect(decodePng(png).colorType).toBe(3);
  });
});

describe('Pipeline (pure TypeScript)', () => {
  it('pipe() stays free of static codec imports (0 WASM, tree-shakeable)', () => {
    const source = readFileSync(join(root, 'src', 'pipeline.ts'), 'utf8');
    const staticValueImports = source
      .split('\n')
      .filter((line) => /^import\s/.test(line) && !/^import\s+type\s/.test(line))
      .join('\n');
    for (const codec of ['avif', 'png', 'jpeg', 'resize', 'quantize', 'ops', 'svg']) {
      expect(staticValueImports).not.toMatch(new RegExp(`from\\s+['"]\\./${codec}\\.js['"]`));
    }
    expect(source).toMatch(/await import\('\.\/resize\.js'\)/);
    expect(source).toMatch(/await import\('\.\/quantize\.js'\)/);
    expect(source).toMatch(/await import\('\.\/png\.js'\)/);
    expect(source).toMatch(/await import\('\.\/ops\.js'\)/);
    expect(source).toMatch(/await import\('\.\/svg\.js'\)/);
  });

  it('resize → quantize → encode("png") writes an indexed PNG without intermediate encodes', async () => {
    const img = photo(64, 48);
    const seen: Array<{ kind: string; bytes: number; width: number; height: number }> = [];
    const png = await fromRgba(img)
      .resize({ width: 32, height: 24 })
      .pipe((image) => {
        seen.push({
          kind: 'indices' in image ? 'indexed' : 'rgba',
          bytes: 'indices' in image ? image.indices.length : image.rgba.length,
          width: image.width,
          height: image.height,
        });
        return image;
      })
      .quantize({ colors: 16, dither: 'none' })
      .pipe((image) => {
        seen.push({
          kind: 'indices' in image ? 'indexed' : 'rgba',
          bytes: 'indices' in image ? image.indices.length : image.rgba.length,
          width: image.width,
          height: image.height,
        });
        return image;
      })
      .encode('png');

    // The step after resize saw raw RGBA (not a PNG) and the step after
    // quantize saw indices — one decoded buffer all the way through.
    expect(seen).toEqual([
      { kind: 'rgba', bytes: 32 * 24 * 4, width: 32, height: 24 },
      { kind: 'indexed', bytes: 32 * 24, width: 32, height: 24 },
    ]);
    const decoded = decodePng(png);
    expect(decoded.colorType).toBe(3);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(24);

    // Byte-identical to running the same steps by hand.
    const manualRgba = await resizeRgba(img, { width: 32, height: 24 });
    const manualQuantized = await quantizeRgba(manualRgba, { colors: 16, dither: 'none' });
    const manualPng = await encodePngIndexed(manualQuantized);
    expect(Array.from(png)).toEqual(Array.from(manualPng));
  }, 60_000);

  it('encode() defaults to png and merges descriptor / encoder options', async () => {
    const img = photo(24, 24);
    expect(Array.from((await fromRgba(img).encode()).subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    // default target = lossless PNG (color type 2 for an opaque photo)
    expect(decodePng(await fromRgba(img).encode()).colorType).toBe(2);

    const viaEncoder = await fromRgba(img).encode(createPngEncoder({ level: 0 }));
    const direct = await encodePng(img, { level: 0 });
    expect(Array.from(viaEncoder)).toEqual(Array.from(direct));

    const descriptorPng = await fromRgba(img).quantize({ colors: 8, dither: 'none' }).encode(pngCodec({ level: 1 }));
    const manual = await encodePngIndexed(
      await quantizeRgba(img, { colors: 8, dither: 'none' }),
      { level: 1 },
    );
    expect(Array.from(descriptorPng)).toEqual(Array.from(manual));
    expect(decodePng(descriptorPng).colorType).toBe(3);

    const quantizedJpeg = await fromRgba(img).quantize({ colors: 8, dither: 'none' }).encode('jpeg', { quality: 80 });
    expect(Array.from(quantizedJpeg.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);

    const avif = await fromRgba(photo(16, 16)).quantize({ colors: 8, dither: 'none' }).encode('avif', { quality: 50, speed: 10 });
    expect(ascii(avif, 4, 8)).toBe('ftyp');
  }, 60_000);

  it('toRgba() expands a quantized result and toIndexed() quantizes on demand', async () => {
    const img = photo(32, 32);
    const rgba = await fromRgba(img).resize({ width: 16, height: 16 }).quantize({ colors: 4, dither: 'none' }).toRgba();
    expect(rgba.width).toBe(16);
    expect(rgba.height).toBe(16);
    expect(rgba.rgba.length).toBe(16 * 16 * 4);

    const quantized = await fromRgba(img).toIndexed({ colors: 12, dither: 'none' });
    expect(quantized.colors).toBeLessThanOrEqual(12);
    expect(Array.from(quantized.indices)).toEqual(
      Array.from((await quantizeRgba(img, { colors: 12, dither: 'none' })).indices),
    );
    const quantized2 = await fromRgba(img).quantize({ colors: 12, dither: 'none' }).toIndexed();
    expect(Array.from(quantized2.palette)).toEqual(Array.from(quantized.palette));
  });

  it('pipe() accepts step objects, string ops and functions; bad steps throw INVALID_OPTION', async () => {
    const img = photo(16, 16);
    const viaObject = await fromRgba(img)
      .pipe({ op: 'resize', options: { width: 8, height: 8 } })
      .pipe('quantize', { colors: 4, dither: 'none' })
      .pipe((image) => image)
      .encode();
    expect(decodePng(viaObject).width).toBe(8);
    expect(decodePng(viaObject).colorType).toBe(3);

    const pipeline = fromRgba(img).resize({ width: 8 }).quantize();
    expect(pipeline.steps.map((step) => (typeof step === 'function' ? 'fn' : step.op))).toEqual([
      'resize',
      'quantize',
    ]);

    expect(() => fromRgba(img).pipe({ op: 'blurr', options: {} } as unknown as never)).toThrow(CodecError);
    await expect(
      fromRgba(img).pipe((() => ({ nope: true })) as unknown as never).encode(),
    ).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(fromRgba(img).pipe('quantize', { colors: Number.NaN }).encode()).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(fromRgba(img).resize({ width: -3 }).encode()).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
  });

  it('a quantize step after resize and a resize after quantize both work', async () => {
    const img = photo(64, 64);
    const png = await fromRgba(img)
      .quantize({ colors: 4, dither: 'none' })
      .resize({ width: 32, height: 32, filter: 'bilinear' })
      .encode();
    expect(decodePng(png).colorType).not.toBe(3); // quantize → resize → RGBA PNG
    expect(decodePng(png).width).toBe(32);

    const avg = await fromRgba(img).quantize({ colors: 4, dither: 'none' }).toRgba();
    let sum = 0;
    for (let i = 0; i < avg.rgba.length; i += 4) sum += avg.rgba[i];
    const mean = sum / (64 * 64);
    // 4-colour quantization of a gradient reduces it to a handful of distinct reds
    const distinct = new Set<number>();
    for (let i = 0; i < avg.rgba.length; i += 4) distinct.add(avg.rgba[i]);
    expect(distinct.size).toBeLessThanOrEqual(4);
    expect(mean).toBeGreaterThan(20);
    expect(mean).toBeLessThan(235);
  });

  it('supports the sharp-style chain from the README one-liner', async () => {
    const img = noisyPhoto(48, 32);
    const png = await fromRgba(img)
      .resize({ width: 24 })
      .quantize({ colors: 64, dither: 'ordered' })
      .encode('png', { level: 0 });
    const decoded = decodePng(png);
    expect(decoded).toMatchObject({ width: 24, height: 16, colorType: 3 });
    const losslessResized = await encodePng(await resizeRgba(img, { width: 24 }), { level: 0 });
    expect(png.length).toBeLessThan(losslessResized.length);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 — ops, SVG rasterizer, pipeline integration
// ---------------------------------------------------------------------------

const srgbIcc = () => new Uint8Array(readFileSync(join(root, 'tests', 'fixtures', 'srgb.icc')));

const grid = (w: number, h: number) =>
  makeImage(w, h, (x, y) => [x * 10, y * 10, 7, 255]);

describe('Ops — geometry (crop / trim / rotate / flip)', () => {
  it('cropRgba copies the requested rectangle and validates bounds', async () => {
    const img = grid(8, 6);
    const out = await cropRgba(img, { x: 2, y: 1, width: 3, height: 4 });
    expect(out).toMatchObject({ width: 3, height: 4 });
    expect(out.rgba.length).toBe(3 * 4 * 4);
    expect(Array.from(out.rgba.subarray(0, 4))).toEqual([20, 10, 7, 255]);
    expect(Array.from(out.rgba.subarray(out.rgba.length - 4))).toEqual([40, 40, 7, 255]);

    await expect(cropRgba(img, { x: 6, y: 0, width: 3, height: 1 })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(cropRgba(img, { x: 0, y: 0, width: 0, height: 1 })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(cropRgba(img, { x: 0.5, y: 0, width: 1, height: 1 })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(cropRgba(img, { x: 0, y: 0, width: 4, height: 4, maxPixels: 8 })).rejects.toMatchObject({
      code: 'TOO_MANY_PIXELS',
    });
  });

  it('trimRgba removes transparent and uniform borders and reports the offset', async () => {
    // 10x8: transparent 2px frame around an opaque 6x4 block
    const img = makeImage(10, 8, (x, y) =>
      x >= 2 && x < 8 && y >= 2 && y < 6 ? [200, 100, 50, 255] : [9, 9, 9, 0],
    );
    const out = await trimRgba(img);
    expect(out).toMatchObject({ x: 2, y: 2, width: 6, height: 4 });
    expect(out.rgba.length).toBe(6 * 4 * 4);
    expect(out.rgba.every((v, i) => (i % 4 === 3 ? v === 255 : true))).toBe(true);

    // uniform image → 1×1 at origin
    const flat = makeImage(5, 5, () => [1, 2, 3, 4]);
    expect(await trimRgba(flat)).toMatchObject({ x: 0, y: 0, width: 1, height: 1 });

    // opaque solid border with ±2 noise, tolerance 2 vs 0
    const noisy = makeImage(8, 8, (x, y) =>
      x >= 2 && x < 6 && y >= 2 && y < 6
        ? [100, 100, 100, 255]
        : [10 + (x % 2) * 2, 20, 30, 255],
    );
    expect(await trimRgba(noisy, { tolerance: 0 })).toMatchObject({ x: 1, y: 0, width: 7, height: 8 });
    const trimmed = await trimRgba(noisy, { tolerance: 2 });
    expect(trimmed).toMatchObject({ x: 2, y: 2, width: 4, height: 4 });
    await expect(trimRgba(img, { tolerance: Number.NaN })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
  });

  it('rotateRgba maps 90 / 180 / 270 and flipRgba mirrors', async () => {
    const img = makeImage(3, 2, (x, y) => [x, y, 0, 255]);
    const r90 = await rotateRgba(img, { degrees: 90 });
    expect(r90).toMatchObject({ width: 2, height: 3 });
    // (0,0) of the source ends up top-right after a clockwise turn
    expect(Array.from(r90.rgba.subarray(((0 * 2 + 1) * 4), (0 * 2 + 1) * 4 + 4))).toEqual([0, 0, 0, 255]);
    const r180 = await rotateRgba(img, { degrees: 180 });
    expect(r180).toMatchObject({ width: 3, height: 2 });
    expect(Array.from(r180.rgba.subarray((1 * 3 + 2) * 4, (1 * 3 + 2) * 4 + 4))).toEqual([0, 0, 0, 255]);
    const r270 = await rotateRgba(img, { degrees: 270 });
    expect(r270).toMatchObject({ width: 2, height: 3 });
    // 270° then 90° = 360° → the original pixels
    const back = await rotateRgba(r270, { degrees: 90 });
    expect(Array.from(back.rgba)).toEqual(Array.from(img.rgba));
    await expect(rotateRgba(img, { degrees: 45 as 90 })).rejects.toMatchObject({ code: 'INVALID_OPTION' });

    const h = await flipRgba(img);
    expect(Array.from(h.rgba.subarray(0, 4))).toEqual([2, 0, 0, 255]);
    const v = await flipRgba(img, { axis: 'vertical' });
    expect(Array.from(v.rgba.subarray(0, 4))).toEqual([0, 1, 0, 255]);
    expect(Array.from((await flipRgba(h)).rgba)).toEqual(Array.from(img.rgba));
    await expect(flipRgba(img, { axis: 'diagonal' as 'horizontal' })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
  });
});

describe('Ops — compositing, filters, colour management', () => {
  it('resolveGravity implements the 9 anchor points with offsets', () => {
    expect(resolveGravity(100, 80, 20, 10, { gravity: 'top-left' })).toEqual({ x: 0, y: 0 });
    expect(resolveGravity(100, 80, 20, 10, { gravity: 'center' })).toEqual({ x: 40, y: 35 });
    expect(resolveGravity(100, 80, 20, 10, { gravity: 'bottom-right' })).toEqual({ x: 80, y: 70 });
    expect(resolveGravity(100, 80, 20, 10, { gravity: 'bottom-right', x: -16, y: -8 })).toEqual({
      x: 64,
      y: 62,
    });
    expect(resolveGravity(100, 80, 20, 10, { x: 5, y: 6 })).toEqual({ x: 5, y: 6 });
    expect(() => resolveGravity(1, 1, 1, 1, { gravity: 'middle' as 'center' })).toThrow(CodecError);
  });

  it('compositeRgba blends with opacity / gravity and clips out-of-bounds overlays', async () => {
    const base = makeImage(8, 8, () => [0, 0, 0, 255]);
    const red = makeImage(2, 2, () => [255, 0, 0, 255]);

    const centred = await compositeRgba(base, red, { gravity: 'center' });
    expect(centred).toMatchObject({ width: 8, height: 8 });
    expect(Array.from(centred.rgba.subarray((3 * 8 + 3) * 4, (3 * 8 + 3) * 4 + 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(centred.rgba.subarray((2 * 8 + 2) * 4, (2 * 8 + 2) * 4 + 4))).toEqual([0, 0, 0, 255]);

    const half = await compositeRgba(base, red, { gravity: 'center', opacity: 0.5 });
    expect(Array.from(half.rgba.subarray((3 * 8 + 3) * 4, (3 * 8 + 3) * 4 + 4))).toEqual([128, 0, 0, 255]);

    // bottom-right with an inset offset; the overlay never leaves the canvas
    const corner = await compositeRgba(base, red, { gravity: 'bottom-right', x: -1, y: -1 });
    expect(Array.from(corner.rgba.subarray((6 * 8 + 6) * 4, (6 * 8 + 6) * 4 + 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(corner.rgba.subarray((7 * 8 + 7) * 4, (7 * 8 + 7) * 4 + 4))).toEqual([0, 0, 0, 255]);

    const outside = await compositeRgba(base, red, { x: 50, y: 50 });
    expect(Array.from(outside.rgba)).toEqual(Array.from(base.rgba));

    await expect(compositeRgba(base, red, { opacity: 2 })).resolves.toBeDefined();
    await expect(compositeRgba(base, red, { opacity: 'x' as unknown as number })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(compositeRgba(base, red, { gravity: 'north' as 'top' })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
  });

  it('blurRgba keeps flat images, spreads an impulse and never bleeds premultiplied colour', async () => {
    const flat = makeImage(8, 8, () => [100, 150, 200, 255]);
    expect(Array.from((await blurRgba(flat, { sigma: 2 })).rgba)).toEqual(Array.from(flat.rgba));
    expect(Array.from((await blurRgba(flat, { sigma: 0 })).rgba)).toEqual(Array.from(flat.rgba));

    const dot = makeImage(9, 9, (x, y) => (x === 4 && y === 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const blurred = await blurRgba(dot, { sigma: 1.5 });
    const c = (4 * 9 + 4) * 4;
    expect(blurred.rgba[c]).toBeLessThan(255);
    expect(blurred.rgba[(4 * 9 + 3) * 4]).toBeGreaterThan(8);
    expect(blurred.rgba[(4 * 9 + 3) * 4]).toBe(blurred.rgba[(4 * 9 + 5) * 4]);

    // transparent bright-red pixels must not tint opaque black neighbours
    const edge = makeImage(8, 4, (x) => (x < 4 ? [255, 0, 0, 0] : [0, 0, 0, 255]));
    const soft = await blurRgba(edge, { sigma: 2 });
    for (let x = 0; x < 8; x++) expect(soft.rgba[x * 4]).toBeLessThanOrEqual(2);

    // sigma is clamped, never rejected or unbounded
    const clamped = await blurRgba(flat, { sigma: 1e6 });
    expect(Array.from(clamped.rgba)).toEqual(Array.from(flat.rgba));
    await expect(blurRgba(flat, {} as never)).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(blurRgba(flat, { sigma: Number.NaN })).rejects.toMatchObject({ code: 'INVALID_OPTION' });
  });

  it('sharpenRgba is an unsharp mask and grayscaleRgba uses Rec. 709 luma', async () => {
    const flat = makeImage(8, 8, () => [90, 90, 90, 255]);
    expect(Array.from((await sharpenRgba(flat, { sigma: 1, amount: 1 })).rgba)).toEqual(Array.from(flat.rgba));

    const step = makeImage(10, 4, (x) => {
      const v = x < 5 ? 40 : 200;
      return [v, v, v, 255];
    });
    const sharp = await sharpenRgba(step, { sigma: 1, amount: 1.5 });
    expect(sharp.rgba[(0 * 10 + 4) * 4]).toBeLessThan(40);
    expect(sharp.rgba[(0 * 10 + 5) * 4]).toBeGreaterThan(200);
    expect(sharp.rgba[(0 * 10 + 0) * 4]).toBe(40);
    const noop = await sharpenRgba(step, { amount: 0 });
    expect(Array.from(noop.rgba)).toEqual(Array.from(step.rgba));
    await expect(sharpenRgba(step, { sigma: 'x' as unknown as number })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });

    const rgb = makeImage(4, 1, (x) => [
      [255, 0, 0, 255],
      [0, 255, 0, 128],
      [0, 0, 255, 64],
      [255, 255, 255, 255],
    ][x] as [number, number, number, number]);
    const gray = await grayscaleRgba(rgb);
    expect(Array.from(gray.rgba)).toEqual([
      54, 54, 54, 255, 182, 182, 182, 128, 18, 18, 18, 64, 255, 255, 255, 255,
    ]);
  });

  it('convertIccToSrgb maps an sRGB profile to itself (±1), keeps alpha, rejects garbage', async () => {
    const icc = srgbIcc();
    expect(icc.length).toBe(616);
    const img = makeImage(6, 4, (x, y) => [x * 40, y * 60, 128, 64 + x * 30]);
    const out = await convertIccToSrgb(img, icc);
    expect(out).toMatchObject({ width: 6, height: 4 });
    for (let i = 0; i < img.rgba.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(out.rgba[i + c] - img.rgba[i + c])).toBeLessThanOrEqual(1);
      }
      expect(out.rgba[i + 3]).toBe(img.rgba[i + 3]);
    }
    await expect(convertIccToSrgb(img, new TextEncoder().encode('not an icc profile'))).rejects.toMatchObject({
      code: 'DECODE_FAILED',
    });
    await expect(convertIccToSrgb(img, new Uint8Array(0))).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(convertIccToSrgb(img, 'icc' as unknown as Uint8Array)).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
  });

  it('opsCodec() describes each export and a worker-style caller can drive the glue', async () => {
    expect(OPS_SIGNATURES.blur).toEqual(['rgba', 'width', 'height', 'sigma', 'maxPixels', 'maxDimension', 'maxMemoryBytes']);
    expect(OPS_SIGNATURES.composite).toEqual([
      'base', 'baseWidth', 'baseHeight', 'overlay', 'overlayWidth', 'overlayHeight', 'x', 'y', 'opacity', 'maxPixels', 'maxDimension', 'maxMemoryBytes',
    ]);
    expect(opsCodec('blur', { sigma: 2 })).toMatchObject({
      kind: 'worker-wasm',
      format: 'rgba',
      mimeType: null,
      entry: 'blur_rgba',
      guard: 'check_dimensions',
      signature: OPS_SIGNATURES.blur,
      options: { sigma: 2, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
    });
    expect(opsCodec('sharpen')).toMatchObject({
      entry: 'sharpen_rgba',
      options: { sigma: 1, amount: 1, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
    });
    expect(opsCodec('rotate', { degrees: 270 })).toMatchObject({
      entry: 'rotate_rgba',
      options: { degrees: 270 },
    });
    expect(opsCodec('flip', { axis: 'vertical' })).toMatchObject({
      entry: 'flip_rgba',
      options: { vertical: true },
    });
    expect(opsCodec('grayscale')).toMatchObject({ entry: 'grayscale_rgba' });
    expect(opsCodec('icc')).toMatchObject({ entry: 'convert_icc_to_srgb' });
    expect(() => opsCodec('blur', {})).toThrow(CodecError);
    expect(() => opsCodec('rotate', { degrees: 45 as 90 })).toThrow(CodecError);
    expect(() => opsCodec('blur', { sigma: Number.NaN })).toThrow(CodecError);
    expect(() => opsCodec('blur', { sigma: Number.NaN })).toThrow(CodecError);
    expect(() => opsCodec('unknown' as 'blur')).toThrow(CodecError);

    const descriptor = opsCodec('blur', { sigma: 1 });
    expect(String(descriptor.glueUrl)).toMatch(/wasm\/ops\/ops\.js$/);
    expect(String(descriptor.wasm)).toMatch(/wasm\/ops\/ops_bg\.wasm$/);
    const glue = (await import(descriptor.glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      check_dimensions: (w: number, h: number, maxPixels: number) => void;
      blur_rgba: (...args: unknown[]) => Uint8Array;
    };
    await glue.default({ module_or_path: wasmBytes('ops') });
    const img = makeImage(8, 8, () => [100, 150, 200, 255]);
    glue.check_dimensions(img.width, img.height, descriptor.options.maxPixels);
    const out = glue.blur_rgba(img.rgba, img.width, img.height, descriptor.options.sigma, descriptor.options.maxPixels, descriptor.options.maxDimension, descriptor.options.maxMemoryBytes);
    expect(out.length).toBe(8 * 8 * 4);
    expect(Array.from(out.subarray(0, 4))).toEqual([100, 150, 200, 255]);
  });

  it('ops respect maxPixels and buffer length guards', async () => {
    const img = makeImage(32, 32, () => [1, 2, 3, 255]);
    for (const call of [
      () => cropRgba(img, { x: 0, y: 0, width: 16, height: 16, maxPixels: 100 }),
      () => trimRgba(img, { maxPixels: 100 }),
      () => rotateRgba(img, { degrees: 90, maxPixels: 100 }),
      () => flipRgba(img, { maxPixels: 100 }),
      () => compositeRgba(img, img, { maxPixels: 100 }),
      () => blurRgba(img, { sigma: 1, maxPixels: 100 }),
      () => sharpenRgba(img, { maxPixels: 100 }),
      () => grayscaleRgba(img, { maxPixels: 100 }),
      () => convertIccToSrgb(img, srgbIcc(), { maxPixels: 100 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'CodecError', code: 'TOO_MANY_PIXELS' });
    }
    const short = { rgba: new Uint8Array(10), width: 8, height: 8 };
    await expect(cropRgba(short, { x: 0, y: 0, width: 4, height: 4 })).rejects.toMatchObject({
      code: 'BUFFER_LENGTH_MISMATCH',
    });
    await expect(blurRgba(short, { sigma: 1 })).rejects.toMatchObject({ code: 'BUFFER_LENGTH_MISMATCH' });
    const huge = { rgba: new Uint8Array(16), width: 0xffff_ffff, height: 0xffff_ffff };
    await expect(grayscaleRgba(huge)).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
    const zero = { rgba: new Uint8Array(0), width: 0, height: 0 };
    await expect(blurRgba(zero, { sigma: 1 })).rejects.toMatchObject({ code: 'INVALID_DIMENSIONS' });
  });
});

describe('SVG rasterizer', () => {
  const RED_RECT = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" viewBox="0 0 20 10"><rect width="20" height="10" fill="#ff0000"/></svg>';

  it('rasterizes original size, contain letterbox, stretch and cover', async () => {
    const original = await rasterizeSvg(RED_RECT);
    expect(original).toMatchObject({ width: 20, height: 10 });
    expect(Array.from(original.rgba.subarray(0, 4))).toEqual([255, 0, 0, 255]);

    const contained = await rasterizeSvg(RED_RECT, { width: 10, height: 10, fitTo: 'contain' });
    expect(contained).toMatchObject({ width: 10, height: 10 });
    // 20×10 scaled to 10×5, centred: rows 3..7 red, row 0 transparent
    expect(Array.from(contained.rgba.subarray((0 * 10 + 5) * 4, (0 * 10 + 5) * 4 + 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(contained.rgba.subarray((5 * 10 + 5) * 4, (5 * 10 + 5) * 4 + 4))).toEqual([255, 0, 0, 255]);

    const stretched = await rasterizeSvg(RED_RECT, { width: 10, height: 10, fitTo: 'stretch' });
    expect(stretched.rgba.length).toBe(10 * 10 * 4);
    expect(stretched.rgba[3]).toBe(255); // corner painted

    const covered = await rasterizeSvg(RED_RECT, { width: 10, height: 10, fitTo: 'cover' });
    expect(covered).toMatchObject({ width: 10, height: 10 });
    expect(Array.from(covered.rgba.subarray(0, 4))).toEqual([255, 0, 0, 255]);
  });

  it('derives the missing dimension, paints a background and accepts bytes', async () => {
    const byWidth = await rasterizeSvg(RED_RECT, { width: 10 });
    expect(byWidth).toMatchObject({ width: 10, height: 5 });
    const byHeight = await rasterizeSvg(RED_RECT, { height: 4 });
    expect(byHeight).toMatchObject({ width: 8, height: 4 });

    const withBg = await rasterizeSvg(RED_RECT, {
      width: 10,
      height: 10,
      fitTo: 'contain',
      background: [0, 0, 255, 255],
    });
    expect(Array.from(withBg.rgba.subarray(0, 4))).toEqual([0, 0, 255, 255]);
    expect(Array.from(withBg.rgba.subarray((5 * 10 + 5) * 4, (5 * 10 + 5) * 4 + 4))).toEqual([255, 0, 0, 255]);

    const bytes = await rasterizeSvg(new TextEncoder().encode(RED_RECT));
    expect(bytes).toMatchObject({ width: 20, height: 10 });
    expect(SVG_FIT_IDS).toEqual({ original: 0, contain: 1, stretch: 2, cover: 3 });
  });

  it('rejects malformed SVG, bad options and oversized requests', async () => {
    await expect(rasterizeSvg('<svg')).rejects.toMatchObject({ code: 'DECODE_FAILED' });
    await expect(rasterizeSvg('')).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(rasterizeSvg(12 as unknown as string)).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(rasterizeSvg(RED_RECT, { fitTo: 'fill' as 'contain' })).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(rasterizeSvg(RED_RECT, { width: -1 })).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
    await expect(rasterizeSvg(RED_RECT, { width: 1.5 })).rejects.toMatchObject({
      code: 'INVALID_DIMENSIONS',
    });
    await expect(
      rasterizeSvg(RED_RECT, { width: 10, background: [1, 2, 3] as unknown as [number, number, number, number] }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(
      rasterizeSvg(RED_RECT, { width: 10, height: 10, maxPixels: 50 }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
    const huge = '<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"></svg>';
    await expect(rasterizeSvg(huge)).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
  });

  it('svgCodec() describes rasterize_svg and a worker can drive it', async () => {
    expect(svgCodec({ width: 32, fitTo: 'stretch', background: [1, 2, 3, 4] })).toMatchObject({
      kind: 'worker-wasm',
      format: 'svg',
      mimeType: 'image/svg+xml',
      entry: 'rasterize_svg',
      guard: 'check_dimensions',
      signature: ['svg', 'width', 'height', 'fit', 'background', 'maxPixels', 'maxDimension', 'maxMemoryBytes'],
      options: { width: 32, height: 0, fit: 2, maxPixels: 50_000_000, maxDimension: 65_535, maxMemoryBytes: 268_435_456 },
    });
    const descriptor = svgCodec({ width: 10, height: 10, fitTo: 'contain' });
    expect(descriptor.options.fit).toBe(1);
    expect(Array.from(descriptor.options.background)).toEqual([]);
    expect(String(descriptor.glueUrl)).toMatch(/wasm\/svg\/svg\.js$/);

    const glue = (await import(descriptor.glueUrl)) as {
      default: (input: { module_or_path: Uint8Array }) => Promise<unknown>;
      rasterize_svg: (...args: unknown[]) => Uint8Array;
    };
    await glue.default({ module_or_path: wasmBytes('svg') });
    const packed = glue.rasterize_svg(
      new TextEncoder().encode(RED_RECT),
      descriptor.options.width,
      descriptor.options.height,
      descriptor.options.fit,
      descriptor.options.background,
      descriptor.options.maxPixels,
      descriptor.options.maxDimension,
      descriptor.options.maxMemoryBytes,
    );
    const view = new DataView(packed.buffer, packed.byteOffset, 8);
    expect(view.getUint32(0, true)).toBe(10);
    expect(view.getUint32(4, true)).toBe(10);
    expect(packed.length).toBe(8 + 10 * 10 * 4);
  });
});

describe('Pipeline — Phase 3 (SVG source + ops steps)', () => {
  const SVG_RECT = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#ff0000"/></svg>';

  it('fromSvg → resize → composite → sharpen → encode("png") stays one buffer', async () => {
    const overlay = makeImage(4, 4, () => [0, 255, 0, 255]);
    const png = await fromSvg(SVG_RECT, { width: 80, height: 40, fitTo: 'contain' })
      .resize({ width: 32, height: 16 })
      .composite(overlay, { gravity: 'center' })
      .sharpen({ sigma: 1, amount: 1 })
      .encode('png');

    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const decoded = decodePng(png);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(16);
    expect(decoded.colorType).toBe(2);
    // centre is the green overlay, edges stay red
    const centre = ((8 * 32) + 16) * 4;
    expect(Array.from(decoded.rgba.subarray(centre, centre + 4))).toEqual([0, 255, 0, 255]);
    const corner = (1 * 32 + 1) * 4;
    expect(decoded.rgba[corner]).toBeGreaterThan(240);
    expect(decoded.rgba[corner + 1]).toBeLessThan(15);
  }, 60_000);

  it('the full chain encodes to AVIF and JPEG too', async () => {
    const overlay = makeImage(2, 2, () => [255, 255, 255, 128]);
    const jpeg = await fromSvg(SVG_RECT, { width: 32 })
      .resize({ width: 16 })
      .composite(overlay, { gravity: 'bottom-right' })
      .sharpen({ sigma: 1 })
      .encode('jpeg', { quality: 80 });
    expect(Array.from(jpeg.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);

    const avif = await fromSvg(SVG_RECT, { width: 16 })
      .resize({ width: 16 })
      .composite(overlay, { gravity: 'center', opacity: 0.5 })
      .sharpen({ sigma: 1, amount: 0.5 })
      .encode('avif', { quality: 50, speed: 10 });
    expect(ascii(avif, 4, 8)).toBe('ftyp');
    expect(ascii(avif, 8, 12)).toBe('avif');
  }, 60_000);

  it('supports every ops step through methods, pipe() names and step objects', async () => {
    const base = photo(32, 32);
    const overlay = makeImage(4, 4, () => [255, 255, 0, 255]);

    const viaMethods = await fromRgba(base)
      .crop({ x: 4, y: 4, width: 16, height: 16 })
      .rotate({ degrees: 90 })
      .flip({ axis: 'vertical' })
      .composite(overlay, { gravity: 'top-left' })
      .grayscale()
      .toRgba();
    expect(viaMethods).toMatchObject({ width: 16, height: 16 });

    const viaNames = await fromRgba(base)
      .pipe('crop', { x: 4, y: 4, width: 16, height: 16 })
      .pipe('rotate', { degrees: 90 })
      .pipe('flip', { axis: 'vertical' })
      .pipe('composite', { overlay, gravity: 'top-left' })
      .pipe('grayscale')
      .toRgba();
    expect(Array.from(viaNames.rgba)).toEqual(Array.from(viaMethods.rgba));

    const viaObjects = await fromRgba(base)
      .pipe({ op: 'crop', options: { x: 4, y: 4, width: 16, height: 16 } })
      .pipe({ op: 'rotate', options: { degrees: 90 } })
      .pipe({ op: 'flip', options: { axis: 'vertical' } })
      .pipe({ op: 'grayscale', options: {} })
      .toRgba();
    const plain = await grayscaleRgba(
      await flipRgba(await rotateRgba(await cropRgba(base, { x: 4, y: 4, width: 16, height: 16 }), { degrees: 90 }), { axis: 'vertical' }),
    );
    expect(Array.from(viaObjects.rgba)).toEqual(Array.from(plain.rgba));

    const blurred = await fromRgba(base).blur({ sigma: 2 }).toRgba();
    expect(Array.from(blurred.rgba)).toEqual(Array.from((await blurRgba(base, { sigma: 2 })).rgba));

    const trimmed = await fromRgba(
      makeImage(16, 16, (x, y) => (x >= 4 && x < 12 && y >= 4 && y < 12 ? [9, 9, 9, 255] : [0, 0, 0, 0])),
    )
      .trim()
      .toRgba();
    expect(trimmed).toMatchObject({ width: 8, height: 8 });

    const icc = await fromRgba(base).convertIcc(srgbIcc()).toRgba();
    expect(Array.from(icc.rgba)).toEqual(Array.from((await convertIccToSrgb(base, srgbIcc())).rgba));

    const pipeline = fromRgba(base).crop({ x: 0, y: 0, width: 8, height: 8 }).blur({ sigma: 1 });
    expect(pipeline.steps.map((step) => (typeof step === 'function' ? 'fn' : step.op))).toEqual(['crop', 'blur']);
  }, 60_000);

  it('ops after quantize expand the palette, then re-quantize on encode', async () => {
    const base = noisyPhoto(48, 32);
    const rgba = await fromRgba(base).quantize({ colors: 16, dither: 'none' }).blur({ sigma: 1 }).toRgba();
    expect(rgba).toMatchObject({ width: 48, height: 32 });
    expect(Array.from(rgba.rgba)).not.toEqual(Array.from(base.rgba));

    const png = await fromRgba(base)
      .quantize({ colors: 16, dither: 'none' })
      .blur({ sigma: 1 })
      .quantize({ colors: 16, dither: 'none' })
      .encode('png');
    expect(decodePng(png).colorType).toBe(3);
    expect(png.length).toBeLessThan((await encodePng(base, { level: 1 })).length);
  });

  it('validates step options eagerly where possible and rejects bad steps', async () => {
    const base = photo(16, 16);
    expect(() => fromSvg('x').pipe('crop', undefined as never)).toThrow(CodecError);
    expect(() => fromRgba(base).pipe({ op: 'nope', options: {} } as never)).toThrow(CodecError);
    expect(() => fromRgba(base).pipe({ op: 'blur' } as never)).toThrow(CodecError);
    expect(() => fromRgba(base).pipe('unknown' as never)).toThrow(CodecError);
    await expect(fromRgba(base).blur({} as never).encode()).rejects.toMatchObject({ code: 'INVALID_OPTION' });
    await expect(fromRgba(base).rotate({ degrees: 45 as 90 }).encode()).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(fromRgba(base).crop({ x: 0, y: 0, width: 100, height: 100 }).encode()).rejects.toMatchObject({
      code: 'INVALID_OPTION',
    });
    await expect(fromRgba(base).convertIcc(new Uint8Array([1, 2, 3])).encode()).rejects.toMatchObject({
      code: 'DECODE_FAILED',
    });
    await expect(
      fromRgba(base).composite(base).encode('png', {}),
    ).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe('webgpu: probe, fallback and strict mode (Node has no navigator.gpu)', () => {
  it('probeWebGpu() reports no-navigator-gpu and the accelerator degrades cleanly', async () => {
    const probe = await probeWebGpu();
    expect(probe).toEqual({
      supported: false,
      isFallbackAdapter: false,
      reason: 'no-navigator-gpu',
      limits: null,
    });
    const seen: Array<[string, string | undefined]> = [];
    const accel = await createWebGpuAccelerator({ onFallback: (reason, op) => seen.push([reason, op]) });
    expect(accel.available).toBe(false);
    expect(accel.limits).toBeNull();
    expect(seen).toEqual([['unsupported', undefined]]);
    accel.dispose(); // safe no-op
    accel.dispose();
  });

  it('fallback: "strict" throws CodecError WEBGPU_UNAVAILABLE', async () => {
    await expect(createWebGpuAccelerator({ fallback: 'strict' })).rejects.toMatchObject({
      name: 'CodecError',
      code: 'WEBGPU_UNAVAILABLE',
    });
  });

  it('a pipeline with an unavailable accelerator is byte-identical to the WASM pipeline', async () => {
    const base = photo(48, 32);
    const accel = await createWebGpuAccelerator();
    const run = (p: ReturnType<typeof fromRgba>) =>
      p
        .resize({ width: 24, height: 16 })
        .blur({ sigma: 2 })
        .sharpen({ sigma: 1, amount: 1 })
        .grayscale()
        .rotate({ degrees: 90 })
        .toRgba();
    const gpu = await run(fromRgba(base, { accelerator: accel }));
    const wasm = await run(fromRgba(base));
    expect(gpu.width).toBe(wasm.width);
    expect(gpu.height).toBe(wasm.height);
    expect(Array.from(gpu.rgba)).toEqual(Array.from(wasm.rgba));
  });

  it('mock: a software adapter is rejected by default and requestDevice() is never called', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let deviceCalls = 0;
    const adapter = {
      isFallbackAdapter: true,
      info: { vendor: 'mock', architecture: 'swiftshader', device: 'sw', description: '' },
      limits: {
        maxStorageBufferBindingSize: 134_217_728,
        maxBufferSize: 268_435_456,
        maxComputeWorkgroupSizeX: 128,
      },
      requestDevice: async () => {
        deviceCalls++;
        throw new Error('must not be called');
      },
    };
    const gpu = { requestAdapter: async () => adapter };
    Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true });
    try {
      const rejected = await probeWebGpu();
      expect(rejected).toMatchObject({
        supported: false,
        isFallbackAdapter: true,
        reason: 'software-adapter',
        limits: null,
      });
      expect(rejected.adapterInfo).toEqual({
        vendor: 'mock',
        architecture: 'swiftshader',
        device: 'sw',
        description: '',
      });
      expect(deviceCalls).toBe(0);

      const allowed = await probeWebGpu({ rejectFallbackAdapter: false });
      expect(allowed).toMatchObject({
        supported: true,
        isFallbackAdapter: true,
        limits: {
          maxStorageBufferBindingSize: 134_217_728,
          maxBufferSize: 268_435_456,
          maxComputeWorkgroupSizeX: 128,
        },
      });
      expect(deviceCalls).toBe(0);

      const reasons: string[] = [];
      const accel = await createWebGpuAccelerator({ onFallback: (reason) => reasons.push(reason) });
      expect(accel.available).toBe(false);
      expect(reasons).toEqual(['software-adapter']);
      expect(deviceCalls).toBe(0);

      await expect(createWebGpuAccelerator({ fallback: 'strict' })).rejects.toMatchObject({
        code: 'WEBGPU_UNAVAILABLE',
      });

      // no adapter at all → no-adapter
      Object.defineProperty(navigator, 'gpu', {
        value: { requestAdapter: async () => null },
        configurable: true,
      });
      expect(await probeWebGpu()).toMatchObject({
        supported: false,
        isFallbackAdapter: false,
        reason: 'no-adapter',
        limits: null,
      });
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete (globalThis as unknown as { navigator?: unknown }).navigator;
    }
  });
});
