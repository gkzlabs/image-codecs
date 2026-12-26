// Page-side harness for tests/webgpu.browser.spec.ts (plain JS, evaluated as a
// string so the test runner never rewrites the dynamic imports).
(async () => {
  const wgUrl = '/dist/webgpu.js';
  const pipeUrl = '/dist/pipeline.js';
  const { createWebGpuAccelerator, probeWebGpu } = await import(wgUrl);
  const { fromRgba } = await import(pipeUrl);

  const probeDefault = await probeWebGpu();
  const probeAllowSoftware = await probeWebGpu({ rejectFallbackAdapter: false });

  const reasons = [];
  const defaultAccel = await createWebGpuAccelerator({
    onFallback: (reason, op) => reasons.push([reason, op]),
  });

  let strictError = null;
  if (!probeDefault.supported) {
    try {
      await createWebGpuAccelerator({ fallback: 'strict' });
    } catch (e) {
      strictError = (e.name || '') + ':' + (e.code || '');
    }
  }

  // deterministic test image 64x48 (gradient + alpha edge)
  const w = 64;
  const h = 48;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      rgba[o] = (x * 4 + y * 2) % 256;
      rgba[o + 1] = (y * 5) % 256;
      rgba[o + 2] = ((x + y) * 3) % 256;
      rgba[o + 3] = x < 8 ? 128 : 255;
    }
  }
  const img = { rgba, width: w, height: h };
  const opaque = new Uint8Array(rgba);
  for (let i = 3; i < opaque.length; i += 4) opaque[i] = 255;
  const imgOpaque = { rgba: opaque, width: w, height: h };
  const ov = new Uint8Array(10 * 8 * 4);
  for (let i = 0; i < ov.length; i += 4) {
    ov[i] = 250;
    ov[i + 1] = 10;
    ov[i + 2] = 10;
    ov[i + 3] = 160;
  }
  const overlay = { rgba: ov, width: 10, height: 8 };

  const diff = (a, b) => {
    if (a.width !== b.width || a.height !== b.height) return 999;
    let max = 0;
    for (let i = 0; i < a.rgba.length; i++) {
      const d = Math.abs(a.rgba[i] - b.rgba[i]);
      if (d > max) max = d;
    }
    return max;
  };

  // fallback parity (works in every browser: WASM path must be byte-identical)
  const fallbackChain = (p) =>
    p
      .crop({ x: 2, y: 2, width: 60, height: 44 })
      .flip({ axis: 'horizontal' })
      .rotate({ degrees: 90 })
      .grayscale()
      .blur({ sigma: 1.5 })
      .sharpen({ sigma: 1, amount: 0.7 })
      .toRgba();
  const fallbackParity = diff(
    await fallbackChain(fromRgba(img, { accelerator: defaultAccel })),
    await fallbackChain(fromRgba(img)),
  );

  let gpu = null;
  if (probeAllowSoftware.supported) {
    const gpuReasons = [];
    const accel = await createWebGpuAccelerator({
      rejectFallbackAdapter: false,
      minPixelsSingleOp: 0,
      minPixelsChained: 0,
      onFallback: (reason, op) => gpuReasons.push([reason, op]),
    });
    const runCase = async (name, build, source) => {
      try {
        const a = await build(fromRgba(source || img, { accelerator: accel })).toRgba();
        const b = await build(fromRgba(source || img)).toRgba();
        return { name, max: diff(a, b), width: a.width, height: a.height };
      } catch (e) {
        return { name, max: 999, width: 0, height: 0, error: String(e) };
      }
    };
    const ops = [];
    ops.push(await runCase('gray', (p) => p.grayscale(), imgOpaque));
    ops.push(await runCase('flipH', (p) => p.flip({ axis: 'horizontal' })));
    ops.push(await runCase('flipV', (p) => p.flip({ axis: 'vertical' })));
    ops.push(await runCase('rot90', (p) => p.rotate({ degrees: 90 })));
    ops.push(await runCase('rot180', (p) => p.rotate({ degrees: 180 })));
    ops.push(await runCase('rot270', (p) => p.rotate({ degrees: 270 })));
    ops.push(await runCase('crop', (p) => p.crop({ x: 4, y: 3, width: 32, height: 20 })));
    ops.push(await runCase('blur2', (p) => p.blur({ sigma: 2 })));
    ops.push(await runCase('sharp1', (p) => p.sharpen({ sigma: 1, amount: 1 })));
    ops.push(
      await runCase(
        'composite',
        (p) => p.composite(overlay, { gravity: 'bottom-right', x: -3, y: -2, opacity: 0.8 }),
        imgOpaque,
      ),
    );
    ops.push(
      await runCase(
        'resizeLinearLanczos3',
        (p) => p.resize({ width: 32, height: 24, filter: 'lanczos3', linearLight: true }),
        imgOpaque,
      ),
    );
    ops.push(
      await runCase(
        'resizeLinearMitchell',
        (p) => p.resize({ width: 96, height: 72, filter: 'mitchell', linearLight: true }),
        imgOpaque,
      ),
    );
    ops.push(
      await runCase(
        'resizeLinearBilinear',
        (p) => p.resize({ width: 32, height: 24, filter: 'bilinear', linearLight: true }),
        imgOpaque,
      ),
    );

    // default sRGB resize (fast_image_resize) is intentionally NOT a GPU op:
    // it falls back to WASM, so parity is exact (0).
    const resizeDefaultParity = (
      await runCase(
        'resizeDefaultFallback',
        (p) => p.resize({ width: 32, height: 24, filter: 'lanczos3' }),
        imgOpaque,
      )
    ).max;

    const chain = await runCase(
      'chainGPU',
      (p) =>
        p
          .resize({ width: 32, height: 24, linearLight: true })
          .blur({ sigma: 1.5 })
          .sharpen({ sigma: 1, amount: 0.8 })
          .grayscale(),
      imgOpaque,
    );
    const fullChain = await runCase(
      'fullChainGPU',
      (p) =>
        p
          .resize({ width: 32, height: 24, linearLight: true })
          .blur({ sigma: 1.5 })
          .sharpen({ sigma: 1, amount: 0.8 })
          .composite(overlay, { gravity: 'bottom-right', opacity: 0.7 }),
      imgOpaque,
    );

    // GPU-resident chain ending in encodePng (WASM encoder gets the GPU readback)
    const png = await fromRgba(imgOpaque, { accelerator: accel })
      .resize({ width: 32, height: 24, linearLight: true })
      .blur({ sigma: 1.5 })
      .sharpen({ sigma: 1, amount: 0.8 })
      .composite(overlay, { gravity: 'bottom-right', opacity: 0.7 })
      .encode('png');
    const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));

    accel.dispose();
    const availableAfter = accel.available;
    let disposeTwiceSafe = true;
    try {
      accel.dispose();
    } catch {
      disposeTwiceSafe = false;
    }
    const fallbackParityAfterDispose = diff(
      await fromRgba(img).grayscale().toRgba(),
      await fromRgba(img, { accelerator: accel }).grayscale().toRgba(),
    );

    gpu = {
      ops,
      resizeDefaultParity,
      chain,
      fullChain,
      png: {
        size: png.length,
        magic: Array.from(png.slice(0, 8)),
        decoded: { width: bmp.width, height: bmp.height },
      },
      fallbackReasonsDuringGpu: gpuReasons.map(([r]) => r),
      dispose: { availableAfter, fallbackParityAfterDispose, disposeTwiceSafe },
    };
  }
  const defaultAvailable = defaultAccel.available;
  const defaultLimits = defaultAccel.limits;
  defaultAccel.dispose();
  return {
    probeDefault,
    probeAllowSoftware,
    defaultAccel: {
      available: defaultAvailable,
      limits: defaultLimits,
      reasons,
    },
    strictError,
    fallbackParity,
    gpu,
  };
})()
