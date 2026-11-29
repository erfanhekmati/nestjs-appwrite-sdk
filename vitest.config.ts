import swc from 'unplugin-swc';
import { configDefaults, defineConfig } from 'vitest/config';

// esbuild (Vitest's default transform) does not emit decorator metadata,
// which Nest's dependency injection relies on, so compile with SWC instead.
export default defineConfig({
  plugins: [
    swc.vite({
      module: { type: 'es6' },
      jsc: {
        target: 'es2023',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    }),
  ],
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    // These need a real server: see vitest.integration.config.ts.
    exclude: [...configDefaults.exclude, 'test/integration/**'],
    environment: 'node',
    restoreMocks: true,
  },
});
