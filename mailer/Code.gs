/**
 * Conference Mailer
 *
 * Emails each registrant their personal pass link, sent through the Gmail of the Google account
 * that owns this sheet, as if typed there. The check-in site says who still needs an email and is told who was sent; nothing else
 * leaves the sheet. No password is stored anywhere: Google runs the script as you once you have
 * approved it.
 *
 *   Conference Mailer → Send one test email to me
 *   Conference Mailer → Send a test email to another address…
 *   Conference Mailer → Start sending   (every 10 minutes until everyone has their email)
 *   Conference Mailer → Stop sending
 *
 * Setup guide: README.md next to this file.
 */

const MENU = 'Conference Mailer';
const SETTINGS_TAB = 'Settings';
const LOG_TAB = 'Log';
const HANDLER = 'sendPending'; // what the time trigger runs
const EVERY_MINUTES = 10;
const RUN_LIMIT_MS = 4.5 * 60 * 1000; // Apps Script stops a run at 6 minutes
const MARK_EVERY = 20; // tell the site after this many emails
const DAILY_LIMIT = 1500; // most emails the script sends in any 24 hours (Gmail allows a Workspace account 2,000)
const SEND_GAP_MS = 1000; // pause between emails: steady sending looks less like a blast
const LOG_HEADER = ['Time', 'Name', 'Email', 'Status', 'Detail', 'Ref'];

// Written as a letter from people, with a way to reply: this is the wording that landed in the inbox in tests.
const DEFAULT_BODY = [
  'Dear {name},',
  '',
  'Thank you for registering for {event}. Your entry pass is ready. Please open it on your phone:',
  '{link}',
  '',
  'Show the QR code on the pass at the registration desk and at the meal counters. If it does not scan, tell the volunteer your registration code: {code}.',
  '',
  'The pass is personal, so please do not forward this email.',
  '',
  'For any questions, reply to this email.',
  '',
  'Warm regards,',
  '{event} Organising Committee',
].join('\n');

// Settings tab rows: [label, default value, note]. Values are found by label, so rows can move.
const SETTINGS = [
  ['API base URL', 'https://pravesh.quizcon.workers.dev', 'The check-in site address.'],
  ['API key', '', 'Paste the key you were given. Keep it private: do not share this sheet once the key is in it.'],
  ['From name', '', 'Sender name people see, e.g. "QuizCon". Leave empty to use the name on your Google account.'],
  ['Reply-to', '', 'Optional. Where replies go, if not to this account.'],
  ['Subject', 'Your entry pass for {event}: {name}', 'Can use {name} and {event}. Keep {name} in it: a team captain can get several passes at one address.'],
  ['Body', DEFAULT_BODY, 'Plain text. {name} and {link} are filled in for each person; {code} is their registration code and {event} the event name.'],
  ['Emails per run', 100, 'Most emails sent in one run. A run starts every 10 minutes.'],
  ['Keep in reserve', 50, 'Stop when fewer than this many of the script\'s 1,500 emails per 24 hours are left.'],
];
const STATUS_LABELS = ['Sending', 'Last run', 'Last result'];

// ---------- Menu ----------

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu(MENU)
    .addItem('Send one test email to me', 'sendTestEmail')
    .addItem('Send a test email to another address…', 'sendTestEmailTo')
    .addItem('Start sending', 'startSending')
    .addSeparator()
    .addItem('Stop sending', 'stopSending')
    .addToUi();
  setUpTabs_();
}

/** Sends one email to you: the next person's email, or a sample. Nobody else is emailed or marked. */
function sendTestEmail() {
  sendTest_(Session.getEffectiveUser().getEmail());
}

/** The same test email, to an address you type: e.g. a personal Gmail, to see how it arrives outside. */
function sendTestEmailTo() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt(MENU, 'Send the test email to which address? Only this address is emailed.', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const to = r.getResponseText().trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return ui.alert(MENU, '"' + to + '" is not an email address. Nothing was sent.', ui.ButtonSet.OK);
  sendTest_(to);
}

function sendTest_(to) {
  const ui = SpreadsheetApp.getUi();
  const s = readSettings_();
  if (s.problems.length) return ui.alert(MENU, problemsText_(s), ui.ButtonSet.OK);
  let data;
  try {
    data = api_(s, 'get', '/api/mailer/pending?limit=1');
  } catch (e) {
    return ui.alert(MENU, errText_(e), ui.ButtonSet.OK);
  }
  const real = data.people[0];
  const p = real || { name: 'Test Attendee', link: s.base + '/p/example', code: '0000' };
  try {
    sendOne_(s, data.eventName, p, to);
  } catch (e) {
    return ui.alert(MENU, 'Could not send the test email: ' + errText_(e), ui.ButtonSet.OK);
  }
  appendLog_(p.name, to, 'test', real ? 'Test copy of the email for ' + real.email : 'Sample email', '');
  ui.alert(
    MENU,
    'Sent a test email to ' + to + (real ? ', made with ' + real.name + '\'s pass link' : '') + '. Nobody else was emailed. ' +
      'It is an exact copy of the real email; if it is not in the inbox, look in Spam.\n\n' +
      'The connection to the check-in site works. ' + peopleText_(data.remaining) + ' waiting for their pass email.\n\n' +
      'If the email looks right, choose ' + MENU + ' → Start sending.',
    ui.ButtonSet.OK,
  );
}

/** Installs the 10-minute trigger and sends the first batch straight away. */
function startSending() {
  const ui = SpreadsheetApp.getUi();
  const s = readSettings_();
  if (s.problems.length) return ui.alert(MENU, problemsText_(s), ui.ButtonSet.OK);
  let data;
  try {
    data = api_(s, 'get', '/api/mailer/pending?limit=1');
  } catch (e) {
    return ui.alert(MENU, errText_(e), ui.ButtonSet.OK);
  }
  const answer = ui.alert(
    MENU,
    peopleText_(data.remaining) + ' waiting for their pass email.\n\n' +
      'Sending starts now and then runs every ' + EVERY_MINUTES + ' minutes, up to ' + s.perRun + ' emails each time, until everyone has theirs. ' +
      'New people and changed emails are picked up once an organiser presses Send new emails on the dashboard. It keeps going when this sheet is closed.\n\n' +
      'Emails the script can still send in the next 24 hours: ' + Math.max(quotaLeft_(s, readLog_()), 0) + '.',
    ui.ButtonSet.OK_CANCEL,
  );
  if (answer !== ui.Button.OK) return;
  removeTriggers_();
  ScriptApp.newTrigger(HANDLER).timeBased().everyMinutes(EVERY_MINUTES).create();
  setStatus_('Sending', 'On, every ' + EVERY_MINUTES + ' minutes');
  const book = SpreadsheetApp.getActiveSpreadsheet();
  book.toast('Sending the first batch now. Progress shows in the Log tab.', MENU, 10);
  const result = sendPending();
  book.toast(result || 'A run was already in progress; it carries on by itself.', MENU, 20);
}

function stopSending() {
  const had = removeTriggers_();
  setStatus_('Sending', 'Off');
  const ui = SpreadsheetApp.getUi();
  ui.alert(MENU, had ? 'Stopped. No more emails go out until you choose Start sending again.' : 'Sending was already off.', ui.ButtonSet.OK);
}

// ---------- One run ----------

/** Run by the trigger (and by Start sending). Returns a one-line summary. */
function sendPending() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10 * 1000)) return ''; // the previous run is still going
  try {
    return runBatch_();
  } finally {
    lock.releaseLock();
  }
}

function runBatch_() {
  const started = Date.now();
  const s = readSettings_();
  if (s.problems.length) return finish_('Not sending. ' + s.problems.join('. ') + '.');
  const log = readLog_();
  const left = quotaLeft_(s, log);
  if (left <= 0) return finish_('Paused: today\'s sending quota is used up. Carries on by itself tomorrow.');

  let data;
  try {
    data = api_(s, 'get', '/api/mailer/pending?limit=' + Math.min(s.perRun + log.failedCount, 500));
  } catch (e) {
    return finish_('Error: ' + errText_(e));
  }

  const cap = Math.min(s.perRun, left);
  const toMark = [];
  let sent = 0;
  let failed = 0;
  let marked = 0;
  let stop = '';
  const flush = function () {
    if (!toMark.length) return true;
    try {
      marked += api_(s, 'post', '/api/mailer/mark-sent', { ids: toMark.slice(), sent_at: new Date().toISOString() }).marked || 0;
      toMark.length = 0;
      return true;
    } catch (e) {
      // The Log remembers who was emailed, so the next run marks them without emailing them again.
      stop = 'Could not tell the check-in site who was emailed (' + errText_(e) + '). Nobody will get a second email; the next run tries again.';
      return false;
    }
  };

  for (const p of data.people) {
    const ref = p.id + ':' + p.round;
    if (log.sent[ref]) {
      toMark.push(p.id); // emailed in an earlier run, but the site was not told
    } else if (log.failed[ref]) {
      continue; // failed before; "Send again" on the dashboard retries them
    } else {
      if (sent >= cap || Date.now() - started > RUN_LIMIT_MS) break;
      try {
        sendOne_(s, data.eventName, p, p.email);
        appendLog_(p.name, p.email, 'sent', '', ref);
        log.sent[ref] = true;
        toMark.push(p.id);
        sent++;
        Utilities.sleep(SEND_GAP_MS);
      } catch (e) {
        const msg = errText_(e);
        if (/too many times|quota|limit/i.test(msg)) {
          stop = 'Paused: Gmail\'s sending limit was reached (' + msg + '). The next run tries again.';
          break;
        }
        appendLog_(p.name, p.email, 'failed', msg, ref);
        log.failed[ref] = true;
        failed++;
      }
    }
    if (toMark.length >= MARK_EVERY && !flush()) break;
  }
  if (!flush() && !stop) stop = 'Could not tell the check-in site who was emailed.';

  const waiting = Math.max(data.remaining - marked, 0);
  const parts = [sent + ' sent'];
  if (failed) parts.push(failed + ' failed (see the Log tab)');
  parts.push(waiting ? waiting + ' still waiting' : 'everyone has their pass email');
  return finish_((stop ? stop + ' ' : '') + parts.join(', ') + '.');
}

// ---------- Email ----------

/**
 * Sends one email through the Gmail API, the same way as an email typed in Gmail: Gmail adds the
 * account's name and address. (Emails sent with MailApp went to Spam in tests where the same text
 * typed in Gmail landed in the inbox.)
 */
function sendOne_(s, eventName, p, to) {
  const vals = { name: p.name, link: p.link, code: p.code, event: eventName || 'the event' };
  const boundary = 'part-' + Utilities.getUuid();
  const head = [];
  if (s.fromName) head.push('From: ' + fromHeader_(s.fromName, Session.getEffectiveUser().getEmail()));
  head.push('To: ' + String(to).replace(/[\r\n]+/g, '').trim());
  if (s.replyTo) head.push('Reply-To: ' + s.replyTo);
  head.push('Subject: ' + headerText_(fill_(s.subject, vals)));
  head.push('MIME-Version: 1.0');
  head.push('Content-Type: multipart/alternative; boundary="' + boundary + '"');
  const part = function (type, text) {
    return '--' + boundary + '\r\nContent-Type: ' + type + '; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + base64Lines_(text) + '\r\n';
  };
  const mime = head.join('\r\n') + '\r\n\r\n' + part('text/plain', fill_(s.body, vals)) + part('text/html', toHtml_(s.body, vals)) + '--' + boundary + '--\r\n';
  Gmail.Users.Messages.send({ raw: Utilities.base64EncodeWebSafe(mime, Utilities.Charset.UTF_8) }, 'me');
}

const ASCII = /^[\x20-\x7e]*$/;

/** A header value on one line: as it is if plain ASCII, otherwise as UTF-8 encoded words (RFC 2047). */
function headerText_(text) {
  const t = String(text).replace(/[\r\n]+/g, ' ');
  if (ASCII.test(t)) return t;
  const chars = Array.from(t);
  const words = [];
  for (let i = 0; i < chars.length; i += 10) {
    words.push('=?UTF-8?B?' + Utilities.base64Encode(chars.slice(i, i + 10).join(''), Utilities.Charset.UTF_8) + '?=');
  }
  return words.join(' ');
}

function fromHeader_(name, address) {
  const t = String(name).replace(/[\r\n]+/g, ' ');
  return (ASCII.test(t) ? '"' + t.replace(/["\\]/g, '\\$&') + '"' : headerText_(t)) + ' <' + address + '>';
}

function base64Lines_(text) {
  return (Utilities.base64Encode(text, Utilities.Charset.UTF_8).match(/.{1,76}/g) || []).join('\r\n');
}

const PLACEHOLDER = /\{(name|link|code|event)\}/g;

function fill_(text, vals) {
  return String(text).replace(PLACEHOLDER, function (m, k) {
    return vals[k] == null ? '' : String(vals[k]);
  });
}

// A web address in the email text; it ends before trailing punctuation such as a full stop.
const URL_RE = /(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)'])/;

/** The same text as HTML: escaped, line breaks kept, and every web address (the pass link too) clickable. */
function toHtml_(text, vals) {
  const esc = function (t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };
  const html = fill_(text, vals)
    .split(URL_RE)
    .map(function (part, i) {
      return i % 2 ? '<a href="' + esc(part) + '">' + esc(part) + '</a>' : esc(part);
    })
    .join('');
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5">' + html.replace(/\r?\n/g, '<br>') + '</div>';
}

// ---------- Check-in site ----------

function api_(s, method, path, payload) {
  const opts = { method: method, muteHttpExceptions: true, followRedirects: false, headers: { Authorization: 'Bearer ' + s.key } };
  if (payload !== undefined) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(payload);
  }
  let res;
  try {
    res = UrlFetchApp.fetch(s.base + path, opts);
  } catch (e) {
    throw new Error('Could not reach ' + s.base + ': ' + errText_(e));
  }
  const code = res.getResponseCode();
  let body = null;
  try {
    body = JSON.parse(res.getContentText());
  } catch (e) {
    // not JSON
  }
  if (code === 401) throw new Error('The check-in site did not accept the API key. Check it in the Settings tab.');
  if (code < 200 || code >= 300) throw new Error((body && body.error) || 'The check-in site answered ' + code + '.');
  if (!body) throw new Error('The check-in site sent an unexpected answer. Check the API base URL.');
  return body;
}

// ---------- Settings and Log tabs ----------

function readSettings_() {
  const v = {};
  tab_(SETTINGS_TAB).getDataRange().getValues().forEach(function (r) {
    v[String(r[0]).trim()] = r[1];
  });
  const str = function (k) {
    return String(v[k] == null ? '' : v[k]).trim();
  };
  const s = {
    base: str('API base URL').replace(/\/+$/, ''),
    key: str('API key'),
    fromName: str('From name'),
    replyTo: str('Reply-to'),
    subject: str('Subject'),
    body: String(v['Body'] == null ? '' : v['Body']),
    perRun: clamp_(v['Emails per run'], 1, 500, 100),
    reserve: clamp_(v['Keep in reserve'], 0, 1500, 50),
    problems: [],
  };
  if (!/^https:\/\/[^\s/]+/.test(s.base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(s.base)) {
    s.problems.push('API base URL must start with https://');
  }
  if (!s.key) s.problems.push('API key is empty');
  if (!s.subject) s.problems.push('Subject is empty');
  if (s.body.indexOf('{link}') < 0) s.problems.push('Body must contain {link}');
  if (s.replyTo && !/^[^\s@]+@[^\s@]+$/.test(s.replyTo)) s.problems.push('Reply-to is not an email address');
  if (typeof Gmail === 'undefined') s.problems.push('The Gmail service is off: replace appsscript.json with the new one from the setup guide');
  return s;
}

/** Who this sheet has already emailed (or failed to), keyed by person id and round; and how many emails went out in the last 24 hours. */
function readLog_() {
  const out = { sent: {}, failed: {}, failedCount: 0, recent: 0 };
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const sheet = tab_(LOG_TAB);
  const n = sheet.getLastRow() - 1;
  if (n <= 0) return out;
  sheet.getRange(2, 1, n, LOG_HEADER.length).getValues().forEach(function (r) {
    if ((r[3] === 'sent' || r[3] === 'test') && new Date(r[0]).getTime() > since) out.recent++;
    const ref = String(r[5]);
    if (!ref) return;
    if (r[3] === 'sent') out.sent[ref] = true;
    else if (r[3] === 'failed' && !out.failed[ref]) {
      out.failed[ref] = true;
      out.failedCount++;
    }
  });
  return out;
}

/** Emails the script may still send now: its 24-hour limit, less what the Log shows was sent, less the reserve. */
function quotaLeft_(s, log) {
  return DAILY_LIMIT - log.recent - s.reserve;
}

function appendLog_(name, email, status, detail, ref) {
  tab_(LOG_TAB).appendRow([new Date(), cell_(name), cell_(email), status, cell_(detail), ref]);
}

/** Text from registrants goes into the sheet as text, never as a formula. */
function cell_(v) {
  const t = String(v == null ? '' : v);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}

function setStatus_(label, value) {
  const sheet = tab_(SETTINGS_TAB);
  const labels = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), 1).getValues();
  for (let i = 0; i < labels.length; i++) {
    if (String(labels[i][0]).trim() === label) {
      sheet.getRange(i + 1, 2).setValue(value);
      return;
    }
  }
  sheet.appendRow([label, value, '']);
}

function finish_(text) {
  setStatus_('Last run', new Date());
  setStatus_('Last result', text);
  return text;
}

function tab_(name) {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name) || setUpTabs_()[name];
}

/** Creates the Settings and Log tabs the first time the sheet is opened. */
function setUpTabs_() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let settings = book.getSheetByName(SETTINGS_TAB);
  if (!settings) {
    settings = book.insertSheet(SETTINGS_TAB, 0);
    const rows = [['Setting', 'Value', 'Notes']]
      .concat(SETTINGS)
      .concat([['', '', '']])
      .concat(STATUS_LABELS.map(function (l) {
        return [l, l === 'Sending' ? 'Off' : '', 'Filled in by the script.'];
      }));
    settings.getRange(1, 1, rows.length, 3).setValues(rows);
    settings.getRange(1, 1, 1, 3).setFontWeight('bold');
    settings.getRange(2, 1, rows.length - 1, 1).setFontWeight('bold');
    settings.getRange(2, 2, rows.length - 1, 2).setWrap(true).setVerticalAlignment('top');
    settings.setFrozenRows(1);
    settings.setColumnWidth(1, 140);
    settings.setColumnWidth(2, 460);
    settings.setColumnWidth(3, 380);
  }
  let log = book.getSheetByName(LOG_TAB);
  if (!log) {
    log = book.insertSheet(LOG_TAB);
    log.getRange(1, 1, 1, LOG_HEADER.length).setValues([LOG_HEADER]).setFontWeight('bold');
    log.setFrozenRows(1);
    log.setColumnWidth(2, 200);
    log.setColumnWidth(3, 240);
    log.setColumnWidth(5, 320);
  }
  const tabs = {};
  tabs[SETTINGS_TAB] = settings;
  tabs[LOG_TAB] = log;
  return tabs;
}

// ---------- Small helpers ----------

function removeTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === HANDLER) {
      ScriptApp.deleteTrigger(t);
      n++;
    }
  });
  return n;
}

function problemsText_(s) {
  return 'Fix these in the Settings tab first:\n\n• ' + s.problems.join('\n• ');
}

function peopleText_(n) {
  return n === 1 ? '1 person is' : n + ' people are';
}

function clamp_(v, min, max, dflt) {
  const n = Number(v);
  return v === '' || v == null || !isFinite(n) ? dflt : Math.min(max, Math.max(min, Math.floor(n)));
}

function errText_(e) {
  return String((e && e.message) || e);
}
