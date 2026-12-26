#!/usr/bin/env node
// Build every Rust codec crate to WASM (wasm-bindgen `web` target) and
// post-optimize with binaryen `wasm-opt -Oz`.
//
// Usage: node scripts/build-wasm.mjs [crate ...]   (default: all Phase 1 crates)
//
// Why `--no-opt` on wasm-pack: wasm-pack downloads its own binaryen build and
// runs it with default flags. We want a pinned, reproducible pass:
// `wasm-opt -Oz -all` (all post-MVP features on, since wasm-bindgen emits
// bulk-memory / multi-value / sign-ext instructions).

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** All codec crates shipped in `src/wasm/<name>/`. */
const ALL_CRATES = ['avif', 'png', 'jpeg', 'resize', 'quantize', 'ops', 'svg'];

const requested = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const crates = requested.length > 0 ? requested : ALL_CRATES;
const skipOpt = process.env.SKIP_WASM_OPT === '1';

const JUNK = new Set(['.gitignore', 'package.json', 'README.md', 'LICENSE', '.npmignore']);

/**
 * Per-module binaryen optimization level (measured, brotli budget unchanged):
 *  * `avif` — `-O3`: rav1e's hot loops gain ~20% over `-Oz` (+3 kB brotli)
 *  * `ops`  — `-O3`: sharpen ~10% faster, blur ~5% (+0 kB brotli)
 *  * `svg`  — `-O3` (v0.6.1 sweep): rasterize 98.7 → 90.4 ms at 1080p and
 *    0.4 kB smaller brotli than `-Oz`; `-O2` was equal to `-O3` on speed.
 *  * `png` / `quantize` / `jpeg` / `resize` — `-Oz` is equal or faster
 *    (quantize `-O3` is ~2× slower; PNG `-O3` is ~4% slower; `jpeg` `-O3`
 *    ~4% slower; `resize` within ±1% noise).
 */
const WASM_OPT_LEVEL = { avif: '-O3', ops: '-O3', svg: '-O3' };

function hasBinary(name) {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function cleanJunk(dir) {
  for (const entry of readdirSync(dir)) {
    if (JUNK.has(entry) || entry.endsWith('.d.ts')) {
      rmSync(join(dir, entry), { force: true });
    }
  }
}

function brotliSize(file) {
  const data = readFileSync(file);
  return brotliCompressSync(data, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_LGWIN]: 22 },
  }).length;
}

const wasmOpt = !skipOpt && hasBinary('wasm-opt');
if (!wasmOpt) console.warn('[build-wasm] wasm-opt not found on PATH — skipping post-optimization');

/**
 * Post-MVP features produced by rustc/wasm-bindgen. `-all` is deliberately NOT
 * used: binaryen 134 emits an invalid module for `-all` (WebAssembly.validate
 * returns false: "unknown import kind 0x7f"). Enable exactly what wasm-bindgen
 * output needs.
 */
const WASM_OPT_FEATURES = [
  '--enable-simd',
  '--enable-bulk-memory',
  '--enable-mutable-globals',
  '--enable-nontrapping-float-to-int',
  '--enable-sign-ext',
  '--enable-multivalue',
  '--enable-reference-types',
];

const results = [];

for (const name of crates) {
  const outDir = join(root, 'src', 'wasm', name);
  rmSync(outDir, { recursive: true, force: true });

  console.log(`\n[build-wasm] ${name}: wasm-pack build --target web --release`);
  execFileSync(
    'wasm-pack',
    [
      'build',
      join('crates', name),
      '--target',
      'web',
      '--release',
      '--out-dir',
      join('..', '..', 'src', 'wasm', name),
      '--out-name',
      name,
      '--no-pack',
      '--no-typescript',
      '--no-opt',
    ],
    { cwd: root, stdio: 'inherit' },
  );

  cleanJunk(outDir);

  const raw = join(outDir, `${name}_bg.wasm`);
  if (!existsSync(raw)) throw new Error(`expected ${raw} after wasm-pack build`);
  const rawSize = statSync(raw).size;

  if (wasmOpt) {
    const tmp = join(outDir, `${name}_bg.opt.wasm`);
    const optLevel = WASM_OPT_LEVEL[name] ?? '-Oz';
    execFileSync('wasm-opt', [optLevel, ...WASM_OPT_FEATURES, '--strip-debug', '--strip-producers', raw, '-o', tmp], {
      cwd: root,
      stdio: 'inherit',
    });
    if (statSync(tmp).size > 0) renameSync(tmp, raw);
    else rmSync(tmp, { force: true });
  }

  const size = statSync(raw).size;
  const br = brotliSize(raw);
  if (!WebAssembly.validate(readFileSync(raw))) {
    throw new Error(`${name}_bg.wasm failed WebAssembly.validate after optimization`);
  }
  results.push({ name, rawSize, size, br });
  console.log(`[build-wasm] ${name}: raw ${(rawSize / 1024).toFixed(1)} kB → opt ${(size / 1024).toFixed(1)} kB → brotli ${(br / 1024).toFixed(1)} kB`);
}

console.log('\n[build-wasm] summary');
for (const r of results) {
  console.log(`  ${r.name.padEnd(8)} ${(r.size / 1024).toFixed(1).padStart(8)} kB wasm  ${(r.br / 1024).toFixed(1).padStart(8)} kB brotli`);
}
