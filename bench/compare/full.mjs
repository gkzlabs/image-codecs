#!/usr/bin/env node
// Combine Phase 2 full Node + browser results + bundle closure into results/full.json.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureAllBundles } from './bundle-size.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const results = join(here, 'results');
const nodePath = join(results, 'full-node.json');
const browserPath = join(results, 'full-browser.json');
if (!existsSync(nodePath) || !existsSync(browserPath)) {
  console.error('Missing full-node.json / full-browser.json — run run-node.mjs --full and full-browser.mjs first.');
  process.exit(2);
}
const node = JSON.parse(readFileSync(nodePath, 'utf8'));
const browser = JSON.parse(readFileSync(browserPath, 'utf8'));
const bundles = measureAllBundles();

function hwInfo() {
  const model = cpus()?.[0]?.model?.trim() ?? 'unknown CPU';
  const cores = cpus()?.length ?? 0;
  const memGB = Math.round(totalmem() / 1024 ** 3);
  let os = `${process.platform} ${release()}`;
  if (process.platform === 'darwin') {
    try {
      os = `macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()} (Darwin ${release()})`;
    } catch {
      /* keep fallback */
    }
  }
  return `${model} (${cores}-core) · ${os} · ${memGB} GB RAM`;
}

const versions = {
  '@jsquash/avif': '2.1.1',
  '@jsquash/jpeg': '1.6.0',
  '@jsquash/png': '3.1.1',
  '@jsquash/oxipng': '2.3.0',
  '@jsquash/resize': '2.1.1',
};
const pkg = JSON.parse(readFileSync(join(here, '../../package.json'), 'utf8'));
const full = {
  generatedAt: new Date().toISOString(),
  pkgVersion: pkg.version,
  environment: hwInfo(),
  versions,
  qualityTarget: node.qualityTarget,
  scope:
    'Primary tables: photo-1920x1080 (CC0, 1920×1080). Capability row: quantize + png on ui-1920x1080. 4K/WebGPU hardware rows are not part of this run.',
  bundles,
  node: node.rows,
  browser: browser.rows,
  browserVersion: browser.browserVersion,
  nodeVersion: node.nodeVersion,
};
writeFileSync(join(results, 'full.json'), JSON.stringify(full, null, 2) + '\n');
console.log(`[full] wrote results/full.json (${node.rows.length} node rows, ${browser.rows.length} browser rows)`);
