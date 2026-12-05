/// <reference types="@cloudflare/vitest-pool-workers/types" />
import type { D1Migration } from 'cloudflare:test';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      ASSETS: Fetcher;
      PBKDF2_ITERATIONS?: string;
      MAILER_KEY?: string;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
