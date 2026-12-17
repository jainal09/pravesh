#!/usr/bin/env node
// Creates an account, or resets the password of an existing one.
//
//   node scripts/create-admin.mjs <username> [--role admin|volunteer] [--super] [--remote] [--password <pw>] [--password-file <path>]
// --super makes the admin a super admin (deletes days and windows, deletes all data, manages accounts).
//
// The password is generated unless --password is given (same alphabet as the dashboard) and hashed with PBKDF2-SHA256,
// 50,000 iterations and a 16-byte salt, matching src/worker/auth.ts. Without --remote it writes
// to the local dev database. With --password-file the password is appended to that file
// ("username: password") instead of being printed.

import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ITERATIONS = 50_000;
const DB_NAME = 'pravesh';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function usage(msg) {
  if (msg) console.error(msg);
  console.error('Usage: node scripts/create-admin.mjs <username> [--role admin|volunteer] [--super] [--remote] [--password <pw>] [--password-file <path>]');
  process.exit(1);
}

const args = process.argv.slice(2);
let username = null;
let role = 'admin';
let superAdmin = false;
let remote = false;
let passwordFile = null;
let chosen = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--remote') remote = true;
  else if (a === '--local') remote = false;
  else if (a === '--role') role = args[++i];
  else if (a === '--super') superAdmin = true;
  else if (a === '--password-file') passwordFile = args[++i];
  else if (a === '--password') chosen = args[++i];
  else if (a === '-h' || a === '--help') usage();
  else if (a.startsWith('-')) usage(`Unknown option ${a}`);
  else if (!username) username = a.trim().toLowerCase();
  else usage(`Unexpected argument ${a}`);
}
if (!username) usage();
if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(username)) usage('Usernames are 2-32 characters: a-z, 0-9, dot, dash, underscore.');
if (role !== 'admin' && role !== 'volunteer') usage('--role must be admin or volunteer.');
if (passwordFile === undefined || passwordFile === '') usage('--password-file needs a path.');
if (chosen !== null && (!chosen || chosen.length < 8)) usage('--password must be at least 8 characters.');

/** Same as newPassword() in src/worker/util.ts: 4 groups of 4 from an unambiguous alphabet. */
function newPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const r = randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) {
    if (i && i % 4 === 0) out += '-';
    out += alphabet[r[i] % alphabet.length];
  }
  return out;
}

const password = chosen ?? newPassword();
const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

// Upsert on username: a new account, or fresh credentials for an existing one (keeping its id,
// so upload logs and check-ins still show who did them). Old sessions and lockouts are cleared.
const sql = [
  `INSERT INTO admins (username, pass_hash, salt, iterations, role, super, disabled, created_at)
   VALUES (${q(username)}, ${q(hash.toString('base64'))}, ${q(salt.toString('base64'))}, ${ITERATIONS}, ${q(role)}, ${superAdmin && role === 'admin' ? 1 : 0}, 0, ${Date.now()})
   ON CONFLICT(username) DO UPDATE SET pass_hash = excluded.pass_hash, salt = excluded.salt,
     iterations = excluded.iterations, role = excluded.role, super = excluded.super, disabled = 0`,
  `DELETE FROM sessions WHERE admin_id = (SELECT id FROM admins WHERE username = ${q(username)})`,
  `DELETE FROM login_attempts WHERE key = ${q('u:' + username)}`,
].join('; ');

const res = spawnSync('npx', ['wrangler', 'd1', 'execute', DB_NAME, remote ? '--remote' : '--local', '--command', sql], {
  cwd: root,
  stdio: ['inherit', 'ignore', 'inherit'],
  shell: process.platform === 'win32',
});
if (res.status !== 0) {
  console.error(`wrangler d1 execute failed${res.error ? `: ${res.error.message}` : ''}. Nothing was changed.`);
  process.exit(res.status ?? 1);
}

const where = remote ? 'remote' : 'local';
if (passwordFile) {
  const path = resolve(passwordFile);
  const isNew = !existsSync(path);
  appendFileSync(path, `${username}: ${password}\n`, { mode: 0o600 });
  if (isNew) chmodSync(path, 0o600);
  console.log(`${role} "${username}" saved to the ${where} database. Password written to ${path}`);
} else {
  console.log(`${role} "${username}" saved to the ${where} database.`);
  console.log(`Password: ${password}`);
  console.log('It is shown only once. Change it after logging in if you like.');
}
