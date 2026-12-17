// Accounts: create, reset password, change role, disable, sign out; plus your own password.

import { ApiError, api, h, mount, passwordEye, toast, tips } from '../lib';
import type { Account, Role } from '../../shared/api';
import { app, confirmDialog, failed, loading, openDialog, pageHead, run, secretBox, stamp, status, type View } from './ui';

const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', volunteer: 'Volunteer' };
/** The role select also offers Super admin: an admin who can delete days and windows, delete all data and manage accounts. */
type Pick = Role | 'super';
const PICK_LABEL: Record<Pick, string> = { volunteer: 'Volunteer', admin: 'Admin', super: 'Super admin' };
const ROLE_HELP = 'Volunteers can use the Scanner and Manual check-in only. Admins run the event. Super admins can also delete days and windows, delete all data and manage accounts.';

export const accounts: View = (root) => {
  // Only super admins manage accounts; everyone else sees the list and changes their own password.
  const canManage = !!app.me?.super;
  const list = h('div', null, loading());
  const created = h('div', null);

  // ---------- Create ----------
  const username = h('input', { type: 'text', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: false, 'aria-label': 'Username', pattern: '[A-Za-z0-9._\\-]{2,32}', title: '2–32 letters, digits, dot, dash or underscore' });
  const role = h('select', { 'aria-label': 'Role' }, h('option', { value: 'volunteer' }, 'Volunteer'), h('option', { value: 'admin' }, 'Admin'));
  // Shown as text: the admin types it to hand it on, so they need to read it back.
  const newPass = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, 'aria-label': 'Password', placeholder: 'Empty: a random one', maxlength: 256 });
  const createBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create');
  const createErr = h('p', { class: 'form-error', role: 'alert' });
  const createForm = h(
    'form',
    {
      class: 'inline-form',
      onsubmit: (ev: Event) => {
        ev.preventDefault();
        const name = username.value.trim();
        if (!name) return;
        void run(
          createBtn,
          async () => {
            const r = await api<{ account: Account; password: string | null }>('/api/admin/accounts', {
              body: { username: name, role: role.value as Role, password: newPass.value },
            });
            username.value = '';
            newPass.value = '';
            mount(
              created,
              r.password
                ? secretBox(`Password for ${r.account.username} (${ROLE_LABEL[r.account.role].toLowerCase()})`, r.password)
                : h('p', { class: 'notice notice-ok' }, `✓ ${r.account.username} can log in with the password you typed.`),
            );
            await load();
          },
          createErr,
        );
      },
    },
    h('div', { class: 'field' }, h('label', null, 'Username', username)),
    h('div', { class: 'field' }, h('label', null, 'Role', role)),
    h('div', { class: 'field' }, h('label', null, 'Password', newPass)),
    h('div', { class: 'field field-btn' }, createBtn),
    createErr,
  );

  mount(
    root,
    pageHead('Accounts'),
    tips('accounts', [{ id: 'logins', text: 'Give each volunteer a login, and change weak passwords here', target: '#accounts-list' }], '/help#accounts'),
    h('section', { class: 'panel', id: 'accounts-list' }, h('div', { class: 'panel-head' }, h('h2', null, 'People who can log in')), list),
    canManage
      ? h(
          'section',
          { class: 'panel' },
          h('div', { class: 'panel-head' }, h('h2', null, 'Create an account')),
          h('div', { class: 'panel-body' }, h('p', { class: 'small muted' }, ROLE_HELP, ' Type a password of at least 10 characters, or leave it empty to get a random one (shown once).'), createForm, created),
        )
      : h('p', { class: 'small muted' }, 'Only a super admin can create accounts, reset passwords, change roles, or disable and delete accounts. You can change your own password below.'),
    mine(),
  );

  async function load() {
    const r = await api<{ accounts: Account[] }>('/api/admin/accounts');
    renderList(r.accounts);
  }

  function renderList(accts: Account[]) {
    const me = app.me?.username.toLowerCase();
    mount(
      list,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'accounts stack-sm' },
          h('thead', null, h('tr', null, h('th', null, 'Username'), h('th', null, 'Role'), h('th', null, 'Status'), h('th', { class: 'num' }, 'Sessions'), h('th', null, 'Created'), h('th', null, h('span', { class: 'sr-only' }, 'Actions')))),
          h(
            'tbody',
            null,
            accts.map((a) => {
              const self = a.username.toLowerCase() === me;
              const cur: Pick = a.super ? 'super' : a.role;
              const roleSel = h(
                'select',
                { 'aria-label': `Role for ${a.username}`, disabled: self || !canManage, class: 'in-role' },
                (['volunteer', 'admin', 'super'] as Pick[]).map((r) => h('option', { value: r, selected: r === cur }, PICK_LABEL[r])),
              );
              roleSel.onchange = () => {
                const next = roleSel.value as Pick;
                const body = next === 'super' ? { role: 'admin', super: true } : next === 'admin' ? { role: 'admin', super: false } : { role: 'volunteer' };
                void run(null, async () => {
                  try {
                    await api(`/api/admin/accounts/${a.id}`, { method: 'PUT', body });
                    toast(`${a.username} is now ${next === 'super' ? 'a super admin' : PICK_LABEL[next].toLowerCase()}`, 'ok');
                  } catch (e) {
                    roleSel.value = cur;
                    throw e;
                  }
                  await load();
                });
              };
              const reset = h('button', { class: 'btn btn-sm', type: 'button' }, 'Reset password');
              reset.onclick = async () => {
                const pass = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, maxlength: 256, placeholder: 'Empty: a random one' });
                let generated: string | null = null;
                const done = await openDialog({
                  title: `New password for ${a.username}`,
                  body: [
                    h('p', null, 'Their old password stops working and they are logged out everywhere.'),
                    h('div', { class: 'field' }, h('label', null, 'New password', pass)),
                    h('p', { class: 'small muted' }, 'Type one of at least 10 characters, or leave it empty for a random one, shown once.'),
                  ],
                  ok: 'Set password',
                  onOk: async () => {
                    const r = await api<{ password: string | null }>(`/api/admin/accounts/${a.id}/reset`, { body: { password: pass.value } });
                    generated = r.password;
                  },
                });
                if (!done) return;
                if (generated) await openDialog({ title: `New password for ${a.username}`, body: [secretBox('Password', generated)] });
                else toast(`${a.username}'s password is set to the one you typed`, 'ok');
                await load();
              };
              const signOut = h('button', { class: 'btn btn-sm', type: 'button', disabled: a.sessions === 0 }, 'Log out sessions');
              signOut.onclick = () =>
                void run(signOut, async () => {
                  await api(`/api/admin/accounts/${a.id}/logout-all`, { body: {} });
                  toast(`${a.username} logged out everywhere`, 'ok');
                  if (self) location.href = '/login';
                  else await load();
                });
              const disable = h('button', { class: 'btn btn-sm', type: 'button' }, a.disabled ? 'Enable' : 'Disable');
              disable.onclick = async () => {
                if (!a.disabled && !(await confirmDialog(`Disable ${a.username}?`, 'They are logged out and cannot log in until you enable the account again.', 'Disable', true))) return;
                await run(disable, async () => {
                  await api(`/api/admin/accounts/${a.id}`, { method: 'PUT', body: { disabled: !a.disabled } });
                  toast(`${a.username} ${a.disabled ? 'enabled' : 'disabled'}`, 'ok');
                  await load();
                });
              };
              const del = h('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button' }, 'Delete');
              del.onclick = async () => {
                if (!(await confirmDialog(`Delete ${a.username}?`, 'The account is removed. Their past check-ins keep the username.', 'Delete account', true))) return;
                await run(del, async () => {
                  await api(`/api/admin/accounts/${a.id}`, { method: 'DELETE' });
                  toast(`${a.username} deleted`, 'ok');
                  await load();
                });
              };
              return h(
                'tr',
                { class: a.disabled ? 'is-disabled' : '' },
                h('td', null, h('strong', null, a.username), self ? h('span', { class: 'muted' }, ' (you)') : null),
                h('td', null, roleSel),
                h('td', null, a.disabled ? status('err', 'Disabled', '✕') : status('ok', 'Active', '✓')),
                h('td', { class: 'num' }, a.sessions),
                h('td', { class: 'nowrap muted' }, stamp(a.createdAt)),
                h('td', { class: 'row-actions' }, canManage ? [reset, signOut, self ? null : disable, self ? null : del] : null),
              );
            }),
          ),
        ),
      ),
    );
  }

  const first = () => load().catch((e) => mount(list, h('div', { class: 'panel-body' }, failed(e, () => (mount(list, loading()), void first())))));
  void first();
  return undefined;
};

function mine() {
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const again = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Change password');
  const err = h('p', { class: 'form-error', role: 'alert' });
  const form = h(
    'form',
    {
      class: 'pw-form',
      onsubmit: (ev: Event) => {
        ev.preventDefault();
        err.textContent = '';
        if (next.value.length < 10) return void (err.textContent = 'Use at least 10 characters.');
        if (next.value !== again.value) return void (err.textContent = "The new passwords don't match.");
        void run(
          save,
          async () => {
            // noRedirect: a wrong current password may come back as 401; show it here instead of logging out.
            await api('/api/me/password', { body: { current: current.value, next: next.value }, noRedirect: true }).catch((e) => {
              if (e instanceof ApiError && e.status === 401 && /^Request failed/.test(e.message)) throw new Error('Current password is wrong.');
              throw e;
            });
            current.value = next.value = again.value = '';
            toast('Password changed', 'ok');
          },
          err,
        );
      },
    },
    h('input', { type: 'text', name: 'username', autocomplete: 'username', value: app.me?.username ?? '', class: 'hidden', readonly: true }),
    h('div', { class: 'field' }, h('label', null, 'Current password', passwordEye(current))),
    h('div', { class: 'field' }, h('label', null, 'New password', passwordEye(next))),
    h('div', { class: 'field' }, h('label', null, 'New password again', passwordEye(again))),
    save,
    err,
  );
  const everywhere = h('button', { class: 'btn', type: 'button' }, 'Log out everywhere');
  everywhere.onclick = async () => {
    if (!(await confirmDialog('Log out everywhere?', 'Every session of your account ends, including this one. Use this if a phone with your login was lost.', 'Log out everywhere', true))) return;
    await run(everywhere, async () => {
      await api('/api/logout-all', { body: {}, noRedirect: true });
      location.href = '/login';
    });
  };
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, `Your account${app.me ? ` (${app.me.username})` : ''}`)),
    h(
      'div',
      { class: 'panel-body two-col' },
      form,
      h('div', null, h('h3', { class: 'form-title' }, 'Lost a phone?'), h('p', { class: 'small muted' }, 'End every session of your account, on every device. You will need to log in again.'), everywhere),
    ),
  );
}
