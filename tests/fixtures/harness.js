// Browser-side test harness. Loaded as a classic script by the Playwright page,
// so everything here runs natively in the browser (no bundler, no transform):
// dynamic `import()` of the built ESM modules, native WebAssembly, native
// decoders, real Web Workers.

const lib = () => import('/dist/index.js');

function makeCanvasImage(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, '#ff0055');
  gradient.addColorStop(0.5, '#00ccff');
  gradient.addColorStop(1, '#ffee00');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000';
  ctx.fillRect(8, 8, 16, 16);
  return ctx.getImageData(0, 0, width, height);
}

async function decodeSize(bytes, type) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

function makeNoisyPhoto(width, height) {
  // Deterministic "photo-like" pixels: smooth base + grain, which PNG cannot
  // trivially compress (unlike a flat canvas gradient).
  let seed = 0x9e3779b9;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const imageData = new ImageData(width, height);
  const data = imageData.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const nx = x / width;
      const ny = y / height;
      const base = Math.sin(nx * 9.4) * 0.5 + Math.cos(ny * 7.1) * 0.5;
      const grain = (rand() - 0.5) * 0.35;
      data[o] = Math.round((base * 0.35 + 0.55 + grain + nx * 0.3) * 255);
      data[o + 1] = Math.round((base * 0.25 + 0.45 + grain + ny * 0.35) * 255);
      data[o + 2] = Math.round((0.35 + base * 0.4 + grain) * 255);
      data[o + 3] = 255;
    }
  }
  return imageData;
}

window.harness = {
  async roundTrip() {
    const L = await lib();
    const imageData = makeCanvasImage(64, 48);
    const encoded = {
      avif: await L.encodeAvif(imageData, { quality: 50, speed: 8 }),
      png: await L.encodePng(imageData, { level: 1 }),
      jpeg: await L.encodeJpeg(imageData, { quality: 80 }),
    };
    const mimes = { avif: 'image/avif', png: 'image/png', jpeg: 'image/jpeg' };

    const outputs = {};
    const decoded = {};
    for (const [name, data] of Object.entries(encoded)) {
      outputs[name] = { bytes: Array.from(data.subarray(0, 12)), size: data.length };
      decoded[name] = await decodeSize(data, mimes[name]);
    }

    // PNG must be pixel-identical after a canvas round-trip
    const pngBitmap = await createImageBitmap(new Blob([encoded.png], { type: 'image/png' }));
    const check = new OffscreenCanvas(imageData.width, imageData.height);
    const cctx = check.getContext('2d');
    cctx.drawImage(pngBitmap, 0, 0);
    const back = cctx.getImageData(0, 0, imageData.width, imageData.height).data;
    let pngMaxDiff = 0;
    for (let i = 0; i < back.length; i++) {
      pngMaxDiff = Math.max(pngMaxDiff, Math.abs(back[i] - imageData.data[i]));
    }
    pngBitmap.close();

    return {
      outputs,
      decoded,
      pngMaxDiff,
      source: { width: imageData.width, height: imageData.height },
    };
  },

  async resize() {
    const L = await lib();
    const width = 80;
    const height = 40;
    const imageData = new ImageData(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        imageData.data[o] = Math.round((x / (width - 1)) * 255);
        imageData.data[o + 1] = Math.round((y / (height - 1)) * 255);
        imageData.data[o + 2] = 128;
        imageData.data[o + 3] = 255;
      }
    }
    const srgb = await L.resizeRgba(imageData, { width: 40, height: 20 });
    const linear = await L.resizeRgba(imageData, { width: 40, height: 20, linearLight: true });
    const lastIndex = (40 * 20 - 1) * 4;
    return {
      srgb: {
        width: srgb.width,
        height: srgb.height,
        bytes: srgb.rgba.length,
        firstPixel: Array.from(srgb.rgba.subarray(0, 4)),
        lastPixel: Array.from(srgb.rgba.subarray(lastIndex, lastIndex + 4)),
      },
      linear: { width: linear.width, height: linear.height, bytes: linear.rgba.length },
      linearFirst: Array.from(linear.rgba.subarray(0, 4)),
    };
  },

  async worker() {
    const L = await lib();
    const width = 32;
    const height = 24;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = (i / 4) % 256;
      data[i + 1] = 128;
      data[i + 2] = 64;
      data[i + 3] = 255;
    }

    const descriptor = L.jpegCodec({ quality: 70 });
    const module = await WebAssembly.compile(
      await (await fetch(descriptor.wasm)).arrayBuffer(),
    );

    const workerCode = `
      self.onmessage = async (event) => {
        try {
          const { module, buffer, width, height } = event.data;
          const lib = await import(self.location.origin + '/dist/jpeg.js');
          const out = await lib.encodeJpeg(
            { rgba: new Uint8Array(buffer), width, height },
            { wasm: module }
          );
          self.postMessage({ magic: Array.from(out.subarray(0, 3)), size: out.length });
        } catch (error) {
          self.postMessage({ error: String((error && error.message) || error) });
        }
      };
    `;
    const url = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    const worker = new Worker(url, { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message));
        const buffer = data.buffer.slice(0);
        worker.postMessage({ module, buffer, width, height }, [buffer]);
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  },

  async guard() {
    const L = await lib();
    const imageData = new ImageData(16, 16);
    try {
      await L.encodeJpeg(imageData, { maxPixels: 100 });
      return { ok: true };
    } catch (error) {
      return { ok: false, name: error.name, code: error.code };
    }
  },

  async lazyRegistry() {
    const L = await lib();
    const codecs = L.createCodecs();
    const before = codecs.loaded();
    const imageData = new ImageData(16, 16);
    imageData.data.fill(180);
    await codecs.png.encode(imageData, { level: 0 });
    const afterPng = codecs.loaded();
    await codecs.resize.resize(imageData, { width: 8, height: 8 });
    return { before, afterPng, afterResize: codecs.loaded() };
  },

  async standaloneEncoder() {
    const L = await lib();
    const imageData = makeCanvasImage(32, 32);
    const encoder = L.createJpegEncoder({ quality: 60, progressive: true });
    const out = await encoder.encode(imageData);
    return { format: encoder.format, mimeType: encoder.mimeType, magic: Array.from(out.subarray(0, 3)) };
  },

  // --- Phase 2: lossy palette PNG (quantize + indexed PNG) ------------------

  async lossyPng() {
    const L = await lib();
    const width = 96;
    const height = 64;
    const imageData = makeNoisyPhoto(width, height);
    const lossless = await L.encodePng(imageData, { level: 1 });
    const lossy = await L.encodePng(imageData, { colors: 64, level: 1 });
    const lossyDither = await L.encodePng(imageData, { colors: 64, level: 1, dither: 'floyd-steinberg' });

    const losslessDims = await decodeSize(lossless, 'image/png');
    const lossyDims = await decodeSize(lossy, 'image/png');

    // Decode the lossy PNG back through the browser's own PNG decoder.
    const bitmap = await createImageBitmap(new Blob([lossy], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const back = ctx.getImageData(0, 0, width, height).data;
    bitmap.close();
    let maxDiff = 0;
    let sumDiff = 0;
    for (let i = 0; i < back.length; i++) {
      const d = Math.abs(back[i] - imageData.data[i]);
      maxDiff = Math.max(maxDiff, d);
      sumDiff += d;
    }

    const quantized = await L.quantizeRgba(imageData, { colors: 64 });
    return {
      losslessSize: lossless.length,
      lossySize: lossy.length,
      lossyDitherSize: lossyDither.length,
      lossyColorType: lossy[25],
      losslessDims,
      lossyDims,
      meanDiff: sumDiff / back.length,
      maxDiff,
      colors: quantized.colors,
      indices: quantized.indices.length,
      paletteBytes: quantized.palette.length,
      hasAlpha: quantized.hasAlpha,
    };
  },

  async transparentLossyPng() {
    const L = await lib();
    const width = 64;
    const height = 64;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#ff0044');
    gradient.addColorStop(1, '#00ddff');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    // Punch a fully transparent hole on the left half.
    ctx.clearRect(0, 0, width / 2, height);
    const imageData = ctx.getImageData(0, 0, width, height);

    const png = await L.encodePng(imageData, { colors: 32, dither: 'none', level: 1 });
    const chunks = [];
    {
      let offset = 8;
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      while (offset < png.length) {
        const len = view.getUint32(offset);
        chunks.push(String.fromCharCode(...png.subarray(offset + 4, offset + 8)));
        offset += 12 + len;
      }
    }
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const check = new OffscreenCanvas(width, height);
    const cctx = check.getContext('2d');
    cctx.drawImage(bitmap, 0, 0);
    const back = cctx.getImageData(0, 0, width, height).data;
    bitmap.close();
    return {
      colorType: png[25],
      chunks,
      leftAlpha: back[(10 * width + 10) * 4 + 3],
      rightAlpha: back[(10 * width + 50) * 4 + 3],
      rightRed: back[(10 * width + 50) * 4],
      size: png.length,
    };
  },

  async pipelineEncode() {
    const L = await lib();
    const pipeline = await import('/dist/pipeline.js');
    const imageData = makeNoisyPhoto(96, 64);

    const png = await pipeline
      .fromRgba(imageData)
      .resize({ width: 48, height: 32 })
      .quantize({ colors: 32, dither: 'ordered' })
      .encode('png', { level: 1 });

    // Same resize + lossless encode for a size comparison.
    const resized = await L.resizeRgba(imageData, { width: 48, height: 32 });
    const losslessPng = await L.encodePng(resized, { level: 1 });

    const dims = await decodeSize(png, 'image/png');
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const dimsFromCanvas = { width: bitmap.width, height: bitmap.height };
    bitmap.close();

    const chain = pipeline.fromRgba(imageData).resize({ width: 16 }).quantize({ colors: 8 });
    const indexed = await chain.toIndexed();
    return {
      pipelineSize: png.length,
      losslessSize: losslessPng.length,
      colorType: png[25],
      dims,
      dimsFromCanvas,
      steps: chain.steps.length,
      indexedColors: indexed.colors,
      indexedLength: indexed.indices.length,
      indexedWidth: indexed.width,
    };
  },
};
