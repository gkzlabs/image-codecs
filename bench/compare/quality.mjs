// Pure-JS RGB quality metrics shared by Node + browser smoke/benchmarks.
// No dependencies; deterministic; ignores alpha (AVIF/JPEG/Canvas flatten it).
//
// PSNR: MSE over R,G,B samples only, PSNR = 10*log10(255^2 / MSE), Infinity when equal.
// SSIM: standard Wang et al. (2004) on each RGB channel with an 11x11 Gaussian window
//       sigma=1.5, K1=0.01, K2=0.03, L=255; reported as the mean over R,G,B.

const GAUSS_RADIUS = 5;
const GAUSS_SIGMA = 1.5;
const GAUSS = (() => {
  const k = new Float64Array(GAUSS_RADIUS * 2 + 1);
  let sum = 0;
  for (let i = -GAUSS_RADIUS; i <= GAUSS_RADIUS; i++) {
    const v = Math.exp(-(i * i) / (2 * GAUSS_SIGMA * GAUSS_SIGMA));
    k[i + GAUSS_RADIUS] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
})();

function assertDims(a, b, width, height) {
  if (!a || !b) throw new Error('quality: missing RGBA buffer');
  const need = width * height * 4;
  if (a.length !== need || b.length !== need) {
    throw new Error(
      `quality: buffer size mismatch (a=${a.length}, b=${b.length}, need=${need} for ${width}x${height})`,
    );
  }
}

/** RGB-only PSNR. Returns Infinity when identical. */
export function psnrRgb(a, b, width, height) {
  assertDims(a, b, width, height);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    const dr = a[i] - b[i];
    const dg = a[i + 1] - b[i + 1];
    const db = a[i + 2] - b[i + 2];
    sum += dr * dr + dg * dg + db * db;
    count += 3;
  }
  if (sum === 0) return Infinity;
  const mse = sum / count;
  return 10 * Math.log10((255 * 255) / mse);
}

function extractChannel(rgba, offset, w, h) {
  const out = new Float64Array(w * h);
  for (let i = 0, j = offset; i < out.length; i++, j += 4) out[i] = rgba[j];
  return out;
}

/** Separable Gaussian blur, edge-clamped, output same size. */
function gaussianBlur(src, w, h) {
  const tmp = new Float64Array(w * h);
  const out = new Float64Array(w * h);
  const r = GAUSS_RADIUS;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const sx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        acc += src[row + sx] * GAUSS[k + r];
      }
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const sy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        acc += tmp[sy * w + x] * GAUSS[k + r];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

function ssimChannel(x, y, w, h) {
  const n = w * h;
  const mu1 = gaussianBlur(x, w, h);
  const mu2 = gaussianBlur(y, w, h);
  const xx = new Float64Array(n);
  const yy = new Float64Array(n);
  const xy = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xx[i] = x[i] * x[i];
    yy[i] = y[i] * y[i];
    xy[i] = x[i] * y[i];
  }
  const sxx = gaussianBlur(xx, w, h);
  const syy = gaussianBlur(yy, w, h);
  const sxy = gaussianBlur(xy, w, h);
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const m1 = mu1[i];
    const m2 = mu2[i];
    const v1 = sxx[i] - m1 * m1;
    const v2 = syy[i] - m2 * m2;
    const cov = sxy[i] - m1 * m2;
    const numerator = (2 * m1 * m2 + C1) * (2 * cov + C2);
    const denominator = (m1 * m1 + m2 * m2 + C1) * (v1 + v2 + C2);
    total += denominator === 0 ? 1 : numerator / denominator;
  }
  return total / n;
}

/** RGB-only SSIM (mean of per-channel SSIM). Deterministic, Gaussian 11x11 σ=1.5. */
export function ssimRgb(a, b, width, height) {
  assertDims(a, b, width, height);
  if (width === 0 || height === 0) return 1;
  let sum = 0;
  for (let c = 0; c < 3; c++) {
    const chA = extractChannel(a, c, width, height);
    const chB = extractChannel(b, c, width, height);
    sum += ssimChannel(chA, chB, width, height);
  }
  return sum / 3;
}

/** Both metrics in one call. */
export function measureQuality(reference, candidate, width, height) {
  return {
    width,
    height,
    psnr: psnrRgb(reference, candidate, width, height),
    ssim: ssimRgb(reference, candidate, width, height),
  };
}

/** Assert decoded pixels differ from the RGBA source only in expected ways for smoke tests. */
export function sameRgba(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
