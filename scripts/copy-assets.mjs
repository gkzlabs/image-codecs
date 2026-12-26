#!/usr/bin/env node
// Copy the built WASM artifacts (src/wasm/**) next to the compiled JS (dist/wasm/**)
// so `new URL('./wasm/<codec>/<codec>.js', import.meta.url)` resolves from dist.

import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'src', 'wasm');
const to = join(root, 'dist', 'wasm');

if (!existsSync(from)) {
  console.error('[copy-assets] src/wasm not found — run `npm run build:wasm` first');
  process.exit(1);
}

rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
console.log('[copy-assets] src/wasm → dist/wasm');
