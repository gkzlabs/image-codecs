#!/usr/bin/env node
// Peak WASM linear memory for one 1080p benchmark case, measured in a fresh
// process: run the op once, then read `memory.buffer.byteLength` from every
// codec module involved (wasm memory never shrinks, so the value after the op
// is the high-water mark reached by that op).
//
// Usage: node bench/mem-probe.mjs <case>   → prints JSON { case, bytes, modules }

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeImage } from './image.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lib = await import(join(root, 'dist', 'index.js'));

const svgDocument = (w, h) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
  `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
  `<stop offset="0" stop-color="#ff0055"/><stop offset="1" stop-color="#00ccff"/>` +
  `</linearGradient></defs>` +
  `<rect width="${w}" height="${h}" fill="url(#g)"/>` +
  `<circle cx="${w / 4}" cy="${h / 2}" r="${h / 5}" fill="#ffee00"/></svg>`;

const width = 1920;
const height = 1080;
const image = makeImage(width, height);

const cases = {
  avif: ['avif', () => lib.encodeAvif(image, { quality: 50, speed: 6 })],
  'png level 1': ['png', () => lib.encodePng(image, { level: 1 })],
  'png level 2': ['png', () => lib.encodePng(image, { level: 2 })],
  'quantize 256': ['quantize', () => lib.quantizeRgba(image, { colors: 256, dither: 'floyd-steinberg' })],
  'png indexed': [
    'png+quantize',
    async () => lib.encodePngIndexed(await lib.quantizeRgba(image, { colors: 256, dither: 'floyd-steinberg' }), { level: 1 }),
  ],
  'png lossy': ['png+quantize', () => lib.encodePng(image, { colors: 256, level: 1 })],
  'ops blur': ['ops', () => lib.blurRgba(image, { sigma: 4 })],
  'ops sharpen': ['ops', () => lib.sharpenRgba(image, { sigma: 1, amount: 1 })],
  svg: ['svg', () => lib.rasterizeSvg(svgDocument(width, height))],
  'jpeg 4:4:4': ['jpeg', () => lib.encodeJpeg(image, { quality: 75, progressive: true, chromaSubsampling: '4:4:4' })],
  'jpeg 4:2:0': ['jpeg', () => lib.encodeJpeg(image, { quality: 75, progressive: true, chromaSubsampling: '4:2:0' })],
  resize: ['resize', () => lib.resizeRgba(image, { width: width / 2, height: height / 2, filter: 'lanczos3' })],
  'resize linear': [
    'resize',
    () => lib.resizeRgba(image, { width: width / 2, height: height / 2, filter: 'lanczos3', linearLight: true }),
  ],
};

const key = process.argv[2];
const entry = cases[key];
if (!entry) {
  console.error(`unknown case ${JSON.stringify(key)}; known: ${Object.keys(cases).join(', ')}`);
  process.exit(2);
}
const [modulesSpec, run] = entry;
await run();
const modules = modulesSpec.split('+');
let bytes = 0;
const perModule = {};
for (const name of modules) {
  const glueUrl = pathToFileURL(join(root, 'dist', 'wasm', name, `${name}.js`)).href;
  const glue = await import(glueUrl);
  const wasmPath = join(root, 'dist', 'wasm', name, `${name}_bg.wasm`);
  // The loader already initialised this glue module; wasm-bindgen's init
  // returns the cached exports object (with `.memory`) immediately.
  const exports = await glue.default({ module_or_path: new Uint8Array(readFileSync(wasmPath)) });
  const b = exports.memory.buffer.byteLength;
  perModule[name] = b;
  bytes += b;
}
console.log(JSON.stringify({ case: key, bytes, modules: perModule }));
