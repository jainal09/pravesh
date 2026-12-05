import { applyD1Migrations, env } from 'cloudflare:test';

// Idempotent: only unapplied migrations run.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
