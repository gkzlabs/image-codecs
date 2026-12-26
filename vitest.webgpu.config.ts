import { defineConfig } from 'vitest/config';

/**
 * WebGPU browser tests: Node drives a real browser (Chromium gets
 * `--enable-unsafe-webgpu`; Firefox/WebKit verify the auto-fallback path).
 * Requires `npm run build` first (the `test:webgpu` script does it).
 */
export default defineConfig({
  test: {
    include: ['tests/webgpu.browser.spec.ts'],
    environment: 'node',
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
