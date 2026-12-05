export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** PBKDF2 iteration count for new password hashes. See README "Security". */
  PBKDF2_ITERATIONS?: string;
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
