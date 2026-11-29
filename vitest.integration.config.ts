import { defineConfig } from 'vitest/config';
import unit from './vitest.config.js';

// `npm run test:integration`: the tests that need a real Appwrite server.
export default defineConfig({
  plugins: unit.plugins,
  test: {
    include: ['test/integration/**/*.spec.ts'],
    environment: 'node',
    restoreMocks: true,
    globalSetup: ['./test/integration/support/global-setup.ts'],
    // One real server, one file at a time.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // Lists every test, so the known server failures are named in the output.
    reporters: ['verbose'],
  },
});
