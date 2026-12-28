import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/node.spec.ts',
      'tests/init.spec.ts',
      'tests/determinism.spec.ts',
      'tests/api-surface.spec.ts',
      'tests/image-compression.spec.ts',
    ],
    environment: 'node',
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
