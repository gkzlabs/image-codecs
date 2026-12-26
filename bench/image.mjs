/**
 * Shared benchmark fixture image. Both `bench/run.mjs` (timing) and
 * `bench/mem-probe.mjs` (peak WASM memory) must use the exact same pixels,
 * otherwise the memory column would not describe the timed workload.
 */

/** Deterministic photo-like image: smooth gradients + texture + a flat region + alpha edge. */
export function makeImage(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 0x12345678;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0xffffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const nx = x / width;
      const ny = y / height;
      if (nx > 0.55 && nx < 0.8 && ny > 0.2 && ny < 0.45) {
        // flat UI-like card
        const v = 32 + Math.floor(nx * 40);
        rgba[o] = v;
        rgba[o + 1] = v + 8;
        rgba[o + 2] = v + 24;
        rgba[o + 3] = 255;
        continue;
      }
      const base = Math.sin(nx * 9.4) * 0.5 + Math.cos(ny * 7.1) * 0.5;
      const grain = (rand() - 0.5) * 0.18;
      const edge = Math.min(1, Math.min(nx, 1 - nx, ny, 1 - ny) * 12);
      rgba[o] = clamp((base * 0.35 + 0.55 + grain + nx * 0.3) * 255);
      rgba[o + 1] = clamp((base * 0.25 + 0.45 + grain + ny * 0.35) * 255);
      rgba[o + 2] = clamp((0.35 + base * 0.4 + grain) * 255);
      rgba[o + 3] = Math.round(255 * edge);
    }
  }
  return { rgba, width, height };
}

function clamp(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}
