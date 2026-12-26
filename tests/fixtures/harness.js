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

  // --- Phase 3: ops + SVG rasterizer in the browser ------------------------

  async svgPipeline() {
    const pipeline = await import('/dist/pipeline.js');
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="48" viewBox="0 0 96 48">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#ff0055"/><stop offset="1" stop-color="#00ccff"/>' +
      '</linearGradient></defs>' +
      '<rect width="96" height="48" fill="url(#g)"/>' +
      '<circle cx="24" cy="24" r="14" fill="#ffee00"/></svg>';

    const overlay = new ImageData(8, 8);
    for (let i = 0; i < overlay.data.length; i += 4) {
      overlay.data[i] = 0;
      overlay.data[i + 1] = 128;
      overlay.data[i + 2] = 255;
      overlay.data[i + 3] = 255;
    }

    const chain = pipeline
      .fromSvg(svg, { width: 96, height: 48, fitTo: 'contain', background: [10, 20, 30, 255] })
      .resize({ width: 64, height: 32 })
      .composite(overlay, { gravity: 'bottom-right', opacity: 1 })
      .sharpen({ sigma: 1, amount: 1 });

    const png = await chain.encode('png');
    const avif = await chain.encode('avif', { quality: 50, speed: 10 });
    const jpeg = await chain.encode('jpeg', { quality: 80 });

    const dims = {
      png: await decodeSize(png, 'image/png'),
      avif: await decodeSize(avif, 'image/avif'),
      jpeg: await decodeSize(jpeg, 'image/jpeg'),
    };

    // Read back the PNG through the browser decoder: bottom-right 8x8 is the
    // blue overlay, top-left still shows the SVG gradient.
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(64, 32);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const back = ctx.getImageData(0, 0, 64, 32).data;
    bitmap.close();
    const at = (x, y) => Array.from(back.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4));

    const direct = await pipeline
      .fromSvg(svg, { width: 40 })
      .toRgba();

    return {
      magic: {
        png: Array.from(png.subarray(0, 4)),
        avif: Array.from(avif.subarray(4, 12)),
        jpeg: Array.from(jpeg.subarray(0, 3)),
      },
      pngColorType: png[25],
      dims,
      sizes: { png: png.length, avif: avif.length, jpeg: jpeg.length },
      overlayPixel: at(60, 28),
      svgPixel: at(4, 4),
      steps: chain.steps.length,
      directDims: { width: direct.width, height: direct.height }, // 40x20 (aspect kept)
    };
  },

  async opsAndSvg() {
    const L = await lib();
    const ops = await import('/dist/ops.js');
    const svg = await import('/dist/svg.js');

    const icon = makeNoisyPhoto(32, 32);
    const gray = await ops.grayscaleRgba(icon);
    const blurred = await ops.blurRgba(icon, { sigma: 2 });
    const trimmed = await ops.trimRgba(
      new ImageData(
        (() => {
          const img = new ImageData(16, 16);
          for (let y = 4; y < 12; y++) {
            for (let x = 4; x < 12; x++) {
              const o = (y * 16 + x) * 4;
              img.data[o] = 200;
              img.data[o + 1] = 30;
              img.data[o + 2] = 90;
              img.data[o + 3] = 255;
            }
          }
          return img.data;
        })(),
        16,
        16,
      ),
    );

    const iccBytes = new Uint8Array(
      await (await fetch('/tests/fixtures/srgb.icc')).arrayBuffer(),
    );
    const iccOut = await ops.convertIccToSrgb(icon, iccBytes);

    const svgText =
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#00ff00"/></svg>';
    const raster = await svg.rasterizeSvg(svgText, { width: 10 });
    let svgError = null;
    try {
      await svg.rasterizeSvg('<svg');
    } catch (error) {
      svgError = error.code;
    }

    let grayDiff = 0;
    for (let i = 0; i < icon.data.length; i += 4) {
      grayDiff += Math.abs(gray.rgba[i] - gray.rgba[i + 1]) + Math.abs(gray.rgba[i + 1] - gray.rgba[i + 2]);
    }

    return {
      grayChannelsEqual: grayDiff === 0,
      graySize: gray.rgba.length,
      blurredDiffers: !blurred.rgba.every((v, i) => v === icon.data[i]),
      trimmed: { x: trimmed.x, y: trimmed.y, width: trimmed.width, height: trimmed.height },
      iccLength: iccBytes.length,
      iccMatches: iccOut.rgba.every((v, i) => Math.abs(v - icon.data[i]) <= 1),
      rasterDims: { width: raster.width, height: raster.height },
      rasterPixel: Array.from(raster.rgba.subarray(0, 4)),
      svgError,
      wrappersOk: typeof L.cropRgba === 'function' && typeof L.rasterizeSvg === 'function',
    };
  },
};
