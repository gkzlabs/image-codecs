import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCompressionCodecs, createHeicDecoder } from '../src/image-compression.js';
import { loadHeic2Any } from '../src/heic-heic2any.js';
import { loadLibheif } from '../src/heic-libheif.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as { ImageDecoder?: unknown }).ImageDecoder;
  delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
});

describe('image-compression adapter', () => {
  it('creates neutral encoder codecs with data-only worker descriptors', async () => {
    const bundle = await createCompressionCodecs({
      avif: { quality: 55, speed: 8 },
      png: true,
      jpeg: true,
    });
    expect(bundle.codecs.map((c) => c.id)).toEqual([
      'image-codecs-avif',
      'image-codecs-jpeg',
      'image-codecs-png',
    ]);
    for (const codec of bundle.codecs) {
      expect('mimeType' in codec).toBe(true);
      const encoder = codec as {
        execution?: string;
        workerDescriptor?: { glueUrl: string; wasmUrl?: string; id: string; entryExport: string };
      };
      expect(encoder.execution).toBe('worker');
      expect(encoder.workerDescriptor?.id).toMatch(/^image-codecs:/);
      expect(encoder.workerDescriptor?.entryExport).toMatch(/^encode_/);
      expect(new URL(encoder.workerDescriptor!.glueUrl)).toBeInstanceOf(URL);
      expect(new URL(encoder.workerDescriptor!.wasmUrl!)).toBeInstanceOf(URL);
    }
    const disposeSymbol = (Symbol as { dispose?: symbol }).dispose ?? Symbol.for('Symbol.dispose');
    expect(typeof (bundle as unknown as Record<symbol, unknown>)[disposeSymbol]).toBe('function');
    bundle.dispose();
    expect(() => bundle.dispose()).not.toThrow();
  });

  it('applies fast preset to AVIF/PNG/JPEG descriptors', async () => {
    const bundle = await createCompressionCodecs({
      preset: 'fast',
      avif: true,
      png: true,
      jpeg: true,
    });
    const desc = (id: string) => {
      const codec = bundle.codecs.find((c) => c.id === id) as {
        workerDescriptor?: { defaultOptions?: Record<string, unknown> };
      };
      return codec.workerDescriptor?.defaultOptions ?? {};
    };
    expect(desc('image-codecs-avif')['speed']).toBe(10);
    expect(desc('image-codecs-png')['level']).toBe(0);
    expect(desc('image-codecs-jpeg')).toMatchObject({
      progressive: false,
      chromaSubsampling: '4:2:0',
    });
  });

  it('applies small preset to AVIF/PNG/JPEG descriptors', async () => {
    const bundle = await createCompressionCodecs({
      preset: 'small',
      avif: true,
      png: true,
      jpeg: true,
    });
    const desc = (id: string) => {
      const codec = bundle.codecs.find((c) => c.id === id) as {
        workerDescriptor?: { defaultOptions?: Record<string, unknown> };
      };
      return codec.workerDescriptor?.defaultOptions ?? {};
    };
    expect(desc('image-codecs-avif')['speed']).toBe(1);
    expect(desc('image-codecs-png')['level']).toBe(6);
    expect(desc('image-codecs-jpeg')).toMatchObject({
      progressive: false,
      chromaSubsampling: '4:2:0',
    });
  });

  it('balanced preset keeps codec defaults and explicit options override a preset', async () => {
    const balanced = await createCompressionCodecs({
      preset: 'balanced',
      avif: true,
      png: true,
      jpeg: true,
    });
    const opts = (bundle: typeof balanced, id: string) => {
      const codec = bundle.codecs.find((c) => c.id === id) as {
        workerDescriptor?: { defaultOptions?: Record<string, unknown> };
      };
      return codec.workerDescriptor?.defaultOptions ?? {};
    };
    expect(opts(balanced, 'image-codecs-avif')['speed']).toBe(6);
    expect(opts(balanced, 'image-codecs-png')['level']).toBe(1);
    expect(opts(balanced, 'image-codecs-jpeg')).toMatchObject({
      progressive: true,
      chromaSubsampling: '4:4:4',
    });

    const overridden = await createCompressionCodecs({
      preset: 'fast',
      avif: { speed: 3 },
      png: { level: 2 },
      jpeg: { progressive: true, chromaSubsampling: '4:2:0' },
    });
    expect(opts(overridden, 'image-codecs-avif')['speed']).toBe(3);
    expect(opts(overridden, 'image-codecs-png')['level']).toBe(2);
    expect(opts(overridden, 'image-codecs-jpeg')).toMatchObject({
      progressive: true,
      chromaSubsampling: '4:2:0',
    });
  });

  it('rejects an unknown preset', async () => {
    await expect(
      createCompressionCodecs({ preset: 'turbo' as never, avif: true }),
    ).rejects.toThrow('Unknown compression preset');
  });

  it('precompile: true compiles enabled wasm and attaches the shared module', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), {
        headers: { 'content-type': 'application/wasm' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bundle = await createCompressionCodecs({
      preset: 'fast',
      avif: true,
      png: true,
      jpeg: true,
      precompile: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const codec of bundle.codecs) {
      const descriptor = (codec as { workerDescriptor?: { wasmModule?: unknown; wasmUrl?: string } })
        .workerDescriptor;
      expect(descriptor?.wasmUrl).toBeTruthy();
      expect(descriptor?.wasmModule).toBeInstanceOf(WebAssembly.Module);
    }
  });

  it('returns an empty bundle when no codec is enabled', async () => {
    const bundle = await createCompressionCodecs();
    expect(bundle.codecs).toEqual([]);
    expect(bundle.accelerator).toBeUndefined();
    expect(typeof bundle.dispose).toBe('function');
  });

  it('skips the HEIC decoder when native ImageDecoder supports image/heic', async () => {
    vi.stubGlobal(
      'ImageDecoder',
      class {
        static isTypeSupported = vi.fn().mockResolvedValue(true);
      },
    );
    const loader = vi.fn().mockResolvedValue({});
    const bundle = await createCompressionCodecs({
      heic: { engine: 'heic2any', loader },
    });
    expect(bundle.codecs).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });

  it('registers the HEIC decoder when native support is unavailable', async () => {
    const loader = vi.fn().mockResolvedValue({});
    const bundle = await createCompressionCodecs({
      heic: { engine: 'heic2any', loader },
    });
    expect(bundle.codecs).toHaveLength(1);
    expect(bundle.codecs[0]).toMatchObject({
      id: 'heic2any',
      execution: 'main',
      mimeTypes: ['image/heic', 'image/heif'],
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it('force: true registers the HEIC decoder even with native support', async () => {
    vi.stubGlobal(
      'ImageDecoder',
      class {
        static isTypeSupported = vi.fn().mockResolvedValue(true);
      },
    );
    const bundle = await createCompressionCodecs({
      heic: { engine: 'libheif', loader: async () => ({}), force: true },
    });
    expect(bundle.codecs).toHaveLength(1);
    expect(bundle.codecs[0]).toMatchObject({ id: 'libheif', execution: 'main' });
  });

  it('heic2any decoder loads lazily and returns an ImageBitmap', async () => {
    const loader = vi
      .fn()
      .mockResolvedValue({ default: vi.fn().mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })) });
    const bitmap = { width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap;
    const createImageBitmapMock = vi.fn().mockResolvedValue(bitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);

    const decoder = createHeicDecoder({ engine: 'heic2any', loader });
    expect(loader).not.toHaveBeenCalled();
    const out = await decoder.decode(new Uint8Array([0, 1, 2]), 'image/heic');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    expect(out).toBe(bitmap);
  });

  it('libheif decoder returns RGBA and frees every frame', async () => {
    const free = vi.fn();
    const display = vi.fn((target: { data: Uint8ClampedArray }, cb: (d: unknown) => void) => {
      target.data.fill(42);
      cb(target);
    });
    const frame = { get_width: () => 2, get_height: () => 2, display, free };
    const loader = vi.fn().mockResolvedValue({
      default: () => ({ HeifDecoder: class { decode() { return [frame]; } } }),
    });
    const decoder = createHeicDecoder({ engine: 'libheif', loader });
    expect(loader).not.toHaveBeenCalled();
    const out = await decoder.decode(new Uint8Array([0, 1, 2]), 'image/heic');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ width: 2, height: 2 });
    expect((out as { data: Uint8ClampedArray }).data).toHaveLength(16);
    expect((out as { data: Uint8ClampedArray }).data[0]).toBe(42);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('reports a clear error when an optional peer cannot be loaded', async () => {
    const decoder = createHeicDecoder({
      engine: 'heic2any',
      loader: async () => {
        throw new Error('Cannot find package');
      },
    });
    await expect(decoder.decode(new Uint8Array([1]), 'image/heic')).rejects.toThrow(
      /Cannot load heic2any.*loadHeic2Any/,
    );
  });

  it('exposes only the expected public adapter and loader exports', async () => {
    expect(typeof loadHeic2Any).toBe('function');
    expect(typeof loadLibheif).toBe('function');
    const adapter = await import('../src/image-compression.js');
    expect(Object.keys(adapter).sort()).toEqual(['COMPRESSION_PRESET_DEFAULTS', 'createCompressionCodecs', 'createHeicDecoder']);
    expect(Object.keys(await import('../src/heic-heic2any.js'))).toEqual(['loadHeic2Any']);
    expect(Object.keys(await import('../src/heic-libheif.js'))).toEqual(['loadLibheif']);
  });
});
