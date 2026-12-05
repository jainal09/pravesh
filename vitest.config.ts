import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  test: {
    projects: [
      // Pure functions (shared and browser-side logic) run in Node.
      {
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'], environment: 'node' },
      },
      // The Worker and D1, inside workerd. Migrations are applied by test/worker/setup.ts.
      {
        plugins: [
          cloudflareTest(async () => ({
            main: './src/worker/index.ts',
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              // The pool ships its own workerd, which can lag behind wrangler.jsonc's compatibility_date.
              compatibilityDate: '2026-08-22',
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations(`${root}migrations`),
                // Lowest value iterationsFor() accepts; keeps account tests quick.
                PBKDF2_ITERATIONS: '10000',
                MAILER_KEY: 'test-mailer-key-0123456789',
              },
            },
          })),
        ],
        test: {
          name: 'worker',
          include: ['test/worker/**/*.test.ts'],
          setupFiles: ['./test/worker/setup.ts'],
        },
      },
    ],
  },
});
