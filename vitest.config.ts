import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@webbridge/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@webbridge/browser-core': path.resolve(__dirname, 'packages/browser-core/src/index.ts'),
      '@webbridge/memory-core': path.resolve(__dirname, 'packages/memory-core/src/index.ts'),
      '@webbridge/gateway': path.resolve(__dirname, 'apps/gateway/src/index.ts'),
    },
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    environment: 'node',
  },
});
