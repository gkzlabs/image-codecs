/**
 * v1.0.0 public API freeze — runtime export surface of every subpath must match
 * `tests/fixtures/api-runtime-v1.0.json`. Adding/removing a runtime export is a
 * public API change and must be deliberate.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as indexMod from '../src/index.js';
import * as avifMod from '../src/avif.js';
import * as pngMod from '../src/png.js';
import * as jpegMod from '../src/jpeg.js';
import * as resizeMod from '../src/resize.js';
import * as quantizeMod from '../src/quantize.js';
import * as opsMod from '../src/ops.js';
import * as svgMod from '../src/svg.js';
import * as pipelineMod from '../src/pipeline.js';
import * as webgpuMod from '../src/webgpu.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const expected = JSON.parse(readFileSync(join(root, 'tests', 'fixtures', 'api-runtime-v1.0.json'), 'utf8')) as Record<string, string[]>;

const MODULES: Record<string, Record<string, unknown>> = {
  index: indexMod,
  avif: avifMod,
  png: pngMod,
  jpeg: jpegMod,
  resize: resizeMod,
  quantize: quantizeMod,
  ops: opsMod,
  svg: svgMod,
  pipeline: pipelineMod,
  webgpu: webgpuMod,
};

describe('v1.0.0 public API surface freeze', () => {
  it('exports exactly the frozen runtime API for every subpath', async () => {
    const actual: Record<string, string[]> = {};
    for (const [subpath, mod] of Object.entries(MODULES)) {
      actual[subpath] = Object.keys(mod).filter((k) => k !== 'default').sort();
    }
    expect(actual).toEqual(expected);
  });

  it('subpaths expose no default export', async () => {
    for (const [subpath, mod] of Object.entries(MODULES)) {
      if (subpath === 'index') continue;
      expect('default' in mod).toBe(false);
    }
  });
});
