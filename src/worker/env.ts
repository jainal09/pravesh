export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** PBKDF2 iteration count for new password hashes. See README "Security". */
  PBKDF2_ITERATIONS?: string;
  /** Bearer key for the mailer sheet (/api/mailer/*). A secret: `wrangler secret put MAILER_KEY`. Unset = mailer off. */
  MAILER_KEY?: string;
}

export type Role = 'admin' | 'volunteer';

export interface AuthUser {
  id: number;
  username: string;
  role: Role;
  sessionId: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: AuthUser };
};
