// Login: username + password, then go back to where the user was heading.

import './base.css';
import { $, ApiError, api, passwordEye, themeSwitch } from './lib';
import type { Me } from '../shared/api';

const form = $<HTMLFormElement>('#login');
const user = $<HTMLInputElement>('#username');
const pass = $<HTMLInputElement>('#password');
passwordEye(pass);
const btn = $<HTMLButtonElement>('#submit');
const err = $('#error');
themeSwitch($('#theme'));

/** Only same-site paths, never "//evil.example". */
function target(me: Me): string {
  const next = new URLSearchParams(location.search).get('next') ?? '';
  const safe = /^\/(?![/\\])/.test(next) ? next : '';
  const home = me.role === 'admin' ? '/admin' : '/scan';
  if (!safe || safe.startsWith('/login')) return home;
  // Volunteers can't use the dashboard.
  if (me.role !== 'admin' && safe.startsWith('/admin')) return '/scan';
  return safe;
}

function message(e: unknown): string {
  if (!(e instanceof ApiError)) return 'Something went wrong. Try again.';
  if (e.status === 429) return e.message && !/^Request failed/.test(e.message) ? e.message : 'Too many attempts. Wait a few minutes and try again.';
  if (e.status === 401 || e.status === 403) return /^Request failed/.test(e.message) ? 'Wrong username or password.' : e.message;
  if (e.status === 0) return 'No connection. Check mobile data and try again.';
  return e.message;
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  err.textContent = '';
  const username = user.value.trim();
  if (!username || !pass.value) {
    err.textContent = 'Enter your username and password.';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Logging in…';
  try {
    const me = await api<Me>('/api/login', { body: { username, password: pass.value }, noRedirect: true });
    location.replace(target(me));
  } catch (e) {
    err.textContent = message(e);
    pass.select();
    btn.disabled = false;
    btn.textContent = 'Log in';
  }
});

// Already logged in? Skip the form. It stays usable meanwhile, so slow data never blocks it.
user.focus();
api<Me>('/api/me', { noRedirect: true, timeout: 8000 }).then(
  (me) => {
    if (!btn.disabled) location.replace(target(me));
  },
  () => {},
);
