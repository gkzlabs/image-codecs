// Bundle transfer-size measurement: follows the shipped ESM import graph and
// static `new URL('./asset', import.meta.url)` references from each codec
// entry, then reports raw / gzip(9) / brotli(11) bytes of the original files.
//
// Notes:
// - Dynamic literal imports are opt-in per entry (`includeDynamic`) so we count
//   the codec branch actually used (e.g. jsquash AVIF ST, not MT; oxipng ST,
//   not the Worker parallel build; gkzlabs png does not count lazy quantize).
// - `excludeUrl` skips wasm assets that are only fetched when an unselected
//   method is called (jsquash resize hqx/magic-kernel for method='lanczos3').
// - Per-file compression totals are a reproducible lower-bound estimate; the
//   full browser benchmark (Phase 2) additionally records actual network bytes.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const benchRoot = here;

const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g;
const SIDE_EFFECT_RE = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const NEW_URL_RE = /new\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function resolveImport(spec, fromFile) {
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const p = spec.startsWith('/') ? resolve(repoRoot, '.' + spec) : resolve(dirname(fromFile), spec);
    return existsSync(p) ? p : null;
  }
  if (spec.startsWith('node:') || spec === 'fs' || spec === 'path' || spec === 'url' || spec === 'module') return null;
  try {
    return createRequire(fromFile).resolve(spec);
  } catch {
    return null;
  }
}

function resolveUrlAsset(spec, fromFile) {
  const clean = spec.split(/[?#]/)[0];
  const p = clean.startsWith('/') ? resolve(repoRoot, '.' + clean) : resolve(dirname(fromFile), clean);
  return existsSync(p) ? p : null;
}

function parseEdges(file) {
  const src = readFileSync(file, 'utf8');
  const imports = new Set();
  const urls = new Set();
  const dynamics = new Set();
  let m;
  STATIC_IMPORT_RE.lastIndex = 0;
  while ((m = STATIC_IMPORT_RE.exec(src))) imports.add(m[1]);
  SIDE_EFFECT_RE.lastIndex = 0;
  while ((m = SIDE_EFFECT_RE.exec(src))) imports.add(m[1]);
  NEW_URL_RE.lastIndex = 0;
  while ((m = NEW_URL_RE.exec(src))) urls.add(m[1]);
  DYNAMIC_RE.lastIndex = 0;
  while ((m = DYNAMIC_RE.exec(src))) dynamics.add(m[1]);
  return { imports: [...imports], urls: [...urls], dynamics: [...dynamics] };
}

/**
 * Follow static imports, static URL assets and selected dynamic imports.
 * @param {string[]} entries absolute entry files
 * @param {{ includeDynamic?: string[], excludeUrl?: RegExp[], extraFiles?: string[] }} opts
 */
export function traceClosure(entries, opts = {}) {
  const { includeDynamic = [], excludeUrl = [], extraFiles = [] } = opts;
  const includeSet = new Set(includeDynamic);
  const seen = new Set();
  const missing = [];
  const skippedDynamic = [];
  const skippedUrl = [];
  const queue = [...entries.map((e) => resolve(e)), ...extraFiles.map((e) => resolve(e))];
  while (queue.length) {
    const file = queue.pop();
    if (!file || seen.has(file) || !existsSync(file)) continue;
    if (!statSync(file).isFile()) continue;
    seen.add(file);
    const ext = file.split('.').pop().toLowerCase();
    if (!['js', 'mjs', 'cjs'].includes(ext)) continue;
    const { imports, urls, dynamics } = parseEdges(file);
    for (const spec of imports) {
      const target = resolveImport(spec, file);
      if (target) queue.push(target);
      else missing.push({ from: relative(repoRoot, file), spec, kind: 'import' });
    }
    for (const spec of urls) {
      const fromRel = relative(repoRoot, file);
      if (excludeUrl.some((re) => re.test(spec) || re.test(fromRel))) {
        skippedUrl.push({ from: fromRel, spec });
        continue;
      }
      const target = resolveUrlAsset(spec, file);
      if (target) queue.push(target);
      else missing.push({ from: relative(repoRoot, file), spec, kind: 'url' });
    }
    for (const spec of dynamics) {
      const target = resolveImport(spec, file);
      if (!target) {
        missing.push({ from: relative(repoRoot, file), spec, kind: 'dynamic' });
        continue;
      }
      if (includeSet.has(spec)) queue.push(target);
      else skippedDynamic.push({ from: relative(repoRoot, file), spec, file: relative(repoRoot, target) });
    }
  }
  return { files: [...seen].sort(), skippedDynamic, skippedUrl, missing };
}

function compressFile(file) {
  const buf = readFileSync(file);
  const gz = gzipSync(buf, { level: 9 });
  const br = brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length },
  });
  return {
    file: relative(repoRoot, file),
    kind: file.endsWith('.wasm') ? 'wasm' : 'js',
    raw: buf.length,
    gzip: gz.length,
    brotli: br.length,
    sha256: sha256(buf),
  };
}

export const BUNDLE_ENTRIES = {
  gkzlabs: {
    avif: { entry: `${repoRoot}/dist/avif.js` },
    jpeg: { entry: `${repoRoot}/dist/jpeg.js` },
    png: { entry: `${repoRoot}/dist/png.js` },
    resize: { entry: `${repoRoot}/dist/resize.js` },
    quantize: { entry: `${repoRoot}/dist/quantize.js` },
  },
  jsquash: {
    avif: {
      entry: `${benchRoot}/node_modules/@jsquash/avif/encode.js`,
      includeDynamic: ['./codec/enc/avif_enc.js'],
      // Inside a crossOriginIsolated page jsquash picks its MT build instead.
      alternates: {
        'mt-browser': { includeDynamic: ['./codec/enc/avif_enc_mt.js'] },
      },
    },
    jpeg: { entry: `${benchRoot}/node_modules/@jsquash/jpeg/encode.js` },
    png: { entry: `${benchRoot}/node_modules/@jsquash/png/encode.js` },
    oxipng: {
      entry: `${benchRoot}/node_modules/@jsquash/oxipng/optimise.js`,
      includeDynamic: ['./codec/pkg/squoosh_oxipng.js'],
    },
    resize: {
      entry: `${benchRoot}/node_modules/@jsquash/resize/index.js`,
      excludeUrl: [/hqx\/pkg|magic-kernel\/pkg/],
    },
  },
};

export function measureBundle(family, codec) {
  const spec = BUNDLE_ENTRIES[family]?.[codec];
  if (!spec) throw new Error(`unknown bundle entry ${family}/${codec}`);
  if (!existsSync(spec.entry)) {
    throw new Error(`bundle entry missing: ${spec.entry} (run root npm run build for gkzlabs entries)`);
  }
  const traced = traceClosure([spec.entry], {
    includeDynamic: spec.includeDynamic,
    excludeUrl: spec.excludeUrl,
    extraFiles: spec.extraFiles,
  });
  const files = traced.files.map(compressFile);
  const total = files.reduce(
    (acc, f) => ({ raw: acc.raw + f.raw, gzip: acc.gzip + f.gzip, brotli: acc.brotli + f.brotli }),
    { raw: 0, gzip: 0, brotli: 0 },
  );
  const alternates = {};
  for (const [name, alt] of Object.entries(spec.alternates ?? {})) {
    const altTraced = traceClosure([spec.entry], {
      includeDynamic: alt.includeDynamic,
      excludeUrl: alt.excludeUrl ?? spec.excludeUrl,
    });
    const altFiles = altTraced.files.map(compressFile);
    const altTotal = altFiles.reduce(
      (acc, f) => ({ raw: acc.raw + f.raw, gzip: acc.gzip + f.gzip, brotli: acc.brotli + f.brotli }),
      { raw: 0, gzip: 0, brotli: 0 },
    );
    alternates[name] = {
      files: altFiles,
      total: altTotal,
      wasmFiles: altFiles.filter((f) => f.kind === 'wasm').map((f) => f.file),
    };
  }
  return {
    family,
    codec,
    entry: relative(repoRoot, spec.entry),
    files,
    wasmFiles: files.filter((f) => f.kind === 'wasm').map((f) => f.file),
    total,
    alternates,
    skippedDynamic: traced.skippedDynamic,
    skippedUrl: traced.skippedUrl,
    missing: traced.missing,
  };
}

export function measureAllBundles() {
  const out = { gkzlabs: {}, jsquash: {} };
  for (const [family, codecs] of Object.entries(BUNDLE_ENTRIES)) {
    for (const codec of Object.keys(codecs)) out[family][codec] = measureBundle(family, codec);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const all = measureAllBundles();
  for (const family of Object.keys(all)) {
    for (const [codec, b] of Object.entries(all[family])) {
      console.log(
        `${family}/${codec}: raw ${(b.total.raw / 1024).toFixed(1)} kB · gzip ${(b.total.gzip / 1024).toFixed(1)} kB · brotli ${(b.total.brotli / 1024).toFixed(1)} kB · ${b.files.length} files · wasm ${b.wasmFiles.length}`,
      );
      if (b.missing.length) console.warn('  missing:', b.missing);
      if (b.skippedDynamic.length) console.log('  skipped dynamic:', b.skippedDynamic.map((d) => d.file).join(', '));
      if (b.skippedUrl.length) console.log('  skipped url:', b.skippedUrl.map((d) => d.spec).join(', '));
    }
  }
}
