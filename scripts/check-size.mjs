#!/usr/bin/env node
// Check the brotlied size of every built .wasm against the Phase 1 budget.
// Budgets are per file (not per import graph): each subpath ships one module.
//
// Usage: node scripts/check-size.mjs            → report + exit 1 on any overrun
//        node scripts/check-size.mjs --json     → machine readable

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Size budgets in kB (1 kB = 1000 bytes), mirroring the roadmap table. */
export const BUDGETS_KB = {
  avif: 650,
  png: 140,
  jpeg: 95,
  resize: 110,
  quantize: 65,
  ops: 170,
  svg: 460,
};

/** Pure TypeScript / WGSL-string bundles (no WASM) in dist/, brotli q11. */
export const TS_BUDGETS_KB = {
  webgpu: 10,
};

const TS_FILES = {
  webgpu: ['dist/webgpu.js'],
};

const json = process.argv.includes('--json');
const rows = [];
let failed = false;

for (const [name, budgetKb] of Object.entries(BUDGETS_KB)) {
  const file = join(root, 'src', 'wasm', name, `${name}_bg.wasm`);
  if (!existsSync(file)) {
    rows.push({ name, missing: true, budgetKb });
    failed = true;
    continue;
  }
  const raw = readFileSync(file);
  const brotli = brotliCompressSync(raw, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_LGWIN]: 22 },
  });
  const brotliKb = brotli.length / 1000;
  const ok = brotliKb <= budgetKb;
  if (!ok) failed = true;
  rows.push({
    name,
    file: `src/wasm/${name}/${name}_bg.wasm`,
    wasmKb: +(raw.length / 1000).toFixed(1),
    brotliKb: +brotliKb.toFixed(1),
    budgetKb,
    ok,
  });
}

for (const [name, budgetKb] of Object.entries(TS_BUDGETS_KB)) {
  const files = TS_FILES[name] ?? [];
  const chunks = [];
  let missing = false;
  for (const rel of files) {
    const file = join(root, rel);
    if (!existsSync(file)) {
      missing = true;
      break;
    }
    chunks.push(readFileSync(file));
  }
  if (missing) {
    rows.push({ name, missing: true, budgetKb, kind: 'ts' });
    failed = true;
    continue;
  }
  const brotli = brotliCompressSync(Buffer.concat(chunks), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_LGWIN]: 22 },
  });
  const brotliKb = brotli.length / 1000;
  const ok = brotliKb <= budgetKb;
  if (!ok) failed = true;
  rows.push({ name, kind: 'ts', files, brotliKb: +brotliKb.toFixed(1), budgetKb, ok });
}

if (json) {
  console.log(JSON.stringify({ rows, failed }, null, 2));
} else {
  console.log('wasm size budget (brotli q11)');
  console.log('codec     wasm kB   brotli kB   budget kB   status');
  for (const r of rows) {
    if (r.kind === 'ts') {
      if (r.missing) {
        console.log(`${r.name.padEnd(9)} ${'—'.padStart(8)} ${'—'.padStart(11)} ${String(r.budgetKb).padStart(11)}   MISSING`);
      } else {
        console.log(
          `${r.name.padEnd(9)} ${'(ts)'.padStart(8)} ${r.brotliKb.toFixed(1).padStart(11)} ${String(r.budgetKb).padStart(11)}   ${r.ok ? 'ok' : 'OVER'}`,
        );
      }
      continue;
    }
    if (r.missing) {
      console.log(`${r.name.padEnd(9)} ${'—'.padStart(8)} ${'—'.padStart(11)} ${String(r.budgetKb).padStart(11)}   MISSING`);
      continue;
    }
    console.log(
      `${r.name.padEnd(9)} ${r.wasmKb.toFixed(1).padStart(8)} ${r.brotliKb.toFixed(1).padStart(11)} ${String(r.budgetKb).padStart(11)}   ${r.ok ? 'ok' : 'OVER'}`,
    );
  }
}

if (failed) {
  if (!json) console.error('\nsize budget failed');
  process.exit(1);
}
