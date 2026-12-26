#!/usr/bin/env node
// Fetch/verify CC0 corpus photos + render the UI HTML fixture + decode every
// corpus image to raw RGBA via one Chromium decoder (Playwright).
//
// Usage:
//   node corpus/prepare.mjs            # fetch missing/corrupt + render + decode
//   node corpus/prepare.mjs --force    # re-download/re-render/re-decode everything
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const cacheDir = join(here, '.cache');
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'));
const force = process.argv.includes('--force');
const UA = 'image-codecs-bench/1.0 (https://github.com/gkzlabs/image-codecs; corpus fetch)';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function launchChromium() {
  const channel = process.env.PW_CHANNEL ?? 'chrome';
  try {
    return await chromium.launch({ channel, headless: true });
  } catch (err) {
    console.warn(`[corpus] channel ${channel} failed (${err.message.split('\n')[0]}), trying bundled chromium`);
    return await chromium.launch({ headless: true });
  }
}

async function fetchWithRetry(url, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA },
        redirect: 'follow',
        signal: AbortSignal.timeout(90_000),
      });
      if (res.ok) return res;
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status} fetching ${url}`);
        if (attempt < attempts) {
          const waitMs = 1000 * 2 ** (attempt - 1);
          console.warn(`[corpus] HTTP ${res.status} (attempt ${attempt}/${attempts}) — retrying in ${waitMs} ms`);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const waitMs = 1000 * 2 ** (attempt - 1);
        console.warn(`[corpus] fetch error (attempt ${attempt}/${attempts}): ${err.message} — retrying in ${waitMs} ms`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
    }
  }
  throw lastError ?? new Error(`cannot fetch ${url}`);
}

async function fetchVerified(entry) {
  const dest = join(cacheDir, entry.file);
  if (!force && existsSync(dest)) {
    const have = sha256(readFileSync(dest));
    if (have === entry.sha256) {
      console.log(`[corpus] cached  ${entry.file}  sha256 ok`);
      return dest;
    }
    console.warn(`[corpus] hash mismatch on cached ${entry.file} — re-downloading`);
  }
  console.log(`[corpus] fetch   ${entry.file}  <- ${entry.fetchUrl}`);
  const res = await fetchWithRetry(entry.fetchUrl);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== entry.sha256) {
    throw new Error(
      `sha256 mismatch for ${entry.file}: expected ${entry.sha256}, got ${got} (upstream file changed?)`,
    );
  }
  if (buf.length !== entry.bytes) {
    throw new Error(`size mismatch for ${entry.file}: expected ${entry.bytes}, got ${buf.length}`);
  }
  const tmp = dest + '.tmp';
  writeFileSync(tmp, buf);
  renameSync(tmp, dest);
  console.log(`[corpus] saved   ${entry.file}  ${buf.length} bytes  sha256 verified`);
  return dest;
}

async function renderUi(page, entry) {
  const dest = join(cacheDir, entry.file);
  const fixturePath = join(here, entry.fixture);
  const fixtureSha = sha256(readFileSync(fixturePath));
  if (fixtureSha !== entry.fixtureSha256) {
    throw new Error(`UI fixture hash mismatch for ${entry.fixture}: ${fixtureSha}`);
  }
  if (!force && existsSync(dest)) {
    console.log(`[corpus] cached  ${entry.file}  (sha256 ${sha256(readFileSync(dest)).slice(0, 12)}…)`);
    return dest;
  }
  await page.setViewportSize({ width: entry.width, height: entry.height });
  await page.goto(pathToFileURL(fixturePath).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts?.ready);
  const buf = await page.screenshot({ omitBackground: true, type: 'png' });
  writeFileSync(dest, buf);
  const digest = sha256(buf);
  console.log(`[corpus] rendered ${entry.file}  ${buf.length} bytes  sha256 ${digest}`);
  if (entry.referenceSha256 && digest !== entry.referenceSha256) {
    console.warn(
      `[corpus] note: ${entry.file} sha256 differs from reference (${entry.referenceSha256.slice(0, 12)}…) — expected across OS fonts/Chromium builds`,
    );
  }
  return dest;
}

/** Decode an image file to raw non-premultiplied RGBA8 with Chromium. */
async function decodeInChromium(page, file, width, height) {
  const b64 = readFileSync(file).toString('base64');
  const result = await page.evaluate(
    async ({ b64, width, height }) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bitmap = await createImageBitmap(new Blob([bytes]), {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
      });
      if (bitmap.width !== width || bitmap.height !== height) {
        throw new Error(`decoded ${bitmap.width}x${bitmap.height}, expected ${width}x${height}`);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      let out = '';
      const chunk = 0x8000;
      for (let i = 0; i < rgba.length; i += chunk) {
        out += String.fromCharCode.apply(null, rgba.subarray(i, i + chunk));
      }
      return btoa(out);
    },
    { b64, width, height },
  );
  return result;
}

const browser = await launchChromium();
try {
  mkdirSync(cacheDir, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    bypassCSP: true,
  });
  const page = await context.newPage();
  const entries = [];

  for (const entry of manifest.photos) {
    const file = await fetchVerified(entry);
    entries.push({ ...entry, path: file.replace(here, '.') });
  }
  for (const entry of manifest.ui) {
    const file = await renderUi(page, entry);
    entries.push({ ...entry, path: file.replace(here, '.') });
  }

  for (const entry of entries) {
    const srcPath = join(here, entry.path);
    const rgbaPath = join(cacheDir, entry.id + '.rgba');
    if (!force && existsSync(rgbaPath) && existsSync(join(cacheDir, entry.id + '.json'))) {
      const meta = JSON.parse(readFileSync(join(cacheDir, entry.id + '.json'), 'utf8'));
      const ok =
        meta.width === entry.width &&
        meta.height === entry.height &&
        meta.rgbaSha256 === sha256(readFileSync(rgbaPath));
      if (ok) {
        console.log(`[corpus] rgba    ${entry.id}  cached ${meta.width}x${meta.height}  ${meta.bytes} bytes`);
        continue;
      }
    }
    const b64 = await decodeInChromium(page, srcPath, entry.width, entry.height);
    const raw = Buffer.from(b64, 'base64');
    if (raw.length !== entry.width * entry.height * 4) {
      throw new Error(`${entry.id}: decoded ${raw.length} bytes, expected ${entry.width * entry.height * 4}`);
    }
    writeFileSync(rgbaPath, raw);
    const meta = {
      id: entry.id,
      format: entry.file.split('.').pop(),
      width: entry.width,
      height: entry.height,
      bytes: raw.length,
      rgbaSha256: sha256(raw),
      sourceSha256: sha256(readFileSync(srcPath)),
      decoder: 'Chromium createImageBitmap({ colorSpaceConversion: "none", premultiplyAlpha: "none" }) + canvas getImageData',
    };
    writeFileSync(join(cacheDir, entry.id + '.json'), JSON.stringify(meta, null, 2) + '\n');
    console.log(`[corpus] rgba    ${entry.id}  ${meta.width}x${meta.height}  ${meta.bytes} bytes  rgbaSha256 ${meta.rgbaSha256.slice(0, 16)}…`);
  }

  const index = {
    preparedAt: new Date().toISOString(),
    chromeVersion: browser.version(),
    entries: entries.map((e) => ({
      id: e.id,
      file: e.path,
      width: e.width,
      height: e.height,
      license: e.license ?? 'Project-owned fixture (ui-1080p.html)',
      rgba: `.cache/${e.id}.rgba`,
      meta: `.cache/${e.id}.json`,
      ...(e.sha256 ? { sourceSha256: e.sha256 } : {}),
      ...(e.fixtureSha256 ? { fixtureSha256: e.fixtureSha256, renderedSha256: sha256(readFileSync(join(here, e.path))) } : {}),
    })),
  };
  writeFileSync(join(cacheDir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  console.log('[corpus] wrote .cache/index.json');
} finally {
  await browser.close();
}
