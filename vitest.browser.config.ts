import { defineConfig } from 'vitest/config';

/**
 * Browser tests: Node runs the test, `playwright-core` drives a real browser
 * that loads `dist/` over HTTP (native ES modules + fetch + WebAssembly).
 * Requires `npm run build` first (the `test:browser` script does it).
 */
export default defineConfig({
  test: {
    include: ['tests/browser.spec.ts'],
    environment: 'node',
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
