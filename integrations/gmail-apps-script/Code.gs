/**
 * Pravesh — pass email sender (Google Apps Script)
 *
 * Runs inside a Google Sheet, under the university Gmail (Google Workspace) account
 * that should send the emails. No password is ever shared or stored: Google asks
 * the account owner to approve access once, in their own browser.
 *
 * Every ~10 minutes it:
 *   1. asks Pravesh for registrants who have not been emailed yet,
 *   2. sends each one their personal pass link,
 *   3. logs the send in the "Sent" sheet (so nobody is ever emailed twice),
 *   4. tells Pravesh which people were emailed.
 *
 * Settings live in Project Settings → Script properties:
 *   PRAVESH_URL      e.g. https://pravesh.example.workers.dev   (no trailing slash)
 *   PRAVESH_API_KEY  the shared secret from the Pravesh dashboard
 *   EVENT_NAME       e.g. "Bhaikaka University Quiz & Conference 2026"
 *   SENDER_NAME      e.g. "BU Events Team"            (optional)
 *   REPLY_TO         e.g. events-help@bhaikakauniv.edu.in (optional)
 */

const BATCH_SIZE = 100;          // people fetched per run
const SAFETY_MARGIN = 20;        // leave some daily quota for the account's normal mail
const SENT_SHEET = 'Sent';

/** Menu in the Sheet so non-technical users can run things by clicking. */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Pravesh')
    .addItem('Send pending emails now', 'sendPending')
    .addItem('Turn on automatic sending (every 10 min)', 'installTrigger')
    .addItem('Turn off automatic sending', 'removeTriggers')
    .addItem('Send a test email to myself', 'sendTestToMe')
    .addToUi();
}

function installTrigger() {
  removeTriggers();
  ScriptApp.newTrigger('sendPending').timeBased().everyMinutes(10).create();
  notify_('Automatic sending is ON (every 10 minutes).');
}

function removeTriggers() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sendPending')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

/** Main job. Safe to run any number of times; never emails the same person twice. */
function sendPending() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return; // a previous run is still going

  try {
    const cfg = config_();
    const sentSheet = sentSheet_();
    const alreadySent = sentIds_(sentSheet);

    // 1) Report anything sent earlier but not yet confirmed to Pravesh (e.g. a failed callback).
    const unconfirmed = unconfirmedRows_(sentSheet);
    if (unconfirmed.length) markSent_(cfg, unconfirmed.map(r => r.id), sentSheet, unconfirmed);

    // 2) Fetch pending people.
    const quota = MailApp.getRemainingDailyQuota() - SAFETY_MARGIN;
    if (quota <= 0) { log_('Daily email quota reached; will continue tomorrow.'); return; }
    const pending = api_(cfg, 'get', '/api/email/pending?limit=' + Math.min(BATCH_SIZE, quota)).people || [];

    // 3) Send.
    const justSent = [];
    for (const p of pending) {
      if (alreadySent.has(String(p.id))) { justSent.push({ id: p.id }); continue; } // sent before, just confirm
      try {
        GmailApp.sendEmail(p.email, subject_(cfg), textBody_(cfg, p), mailOptions_(cfg, p));
        const row = [String(p.id), p.name, p.email, new Date(), 'no'];
        sentSheet.appendRow(row);
        justSent.push({ id: p.id, rowIndex: sentSheet.getLastRow() });
      } catch (e) {
        log_('Could not email ' + p.email + ': ' + e.message);
      }
    }

    // 4) Confirm to Pravesh.
    if (justSent.length) markSent_(cfg, justSent.map(r => r.id), sentSheet, justSent);
    log_('Run finished: ' + justSent.length + ' emailed, ' + (pending.length - justSent.length) + ' failed.');
  } finally {
    lock.releaseLock();
  }
}

function sendTestToMe() {
  const cfg = config_();
  const me = Session.getActiveUser().getEmail();
  const fake = { id: 'test', name: 'Test Person', email: me, pass_url: cfg.url + '/p/TEST' };
  GmailApp.sendEmail(me, subject_(cfg), textBody_(cfg, fake), mailOptions_(cfg, fake));
  notify_('Test email sent to ' + me);
}

/* ---------- email content ---------- */

function subject_(cfg) {
  return 'Your entry pass: ' + cfg.eventName;
}

function textBody_(cfg, p) {
  return [
    'Dear ' + p.name + ',',
    '',
    'Here is your personal entry pass for ' + cfg.eventName + ':',
    p.pass_url,
    '',
    'Open this link on your phone and show the QR code at the entrance and at meal counters.',
    'Please do not share this link. It is unique to you.',
    '',
    'Regards,',
    cfg.senderName || cfg.eventName,
  ].join('\n');
}

function htmlBody_(cfg, p) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return '<p>Dear ' + esc(p.name) + ',</p>' +
    '<p>Here is your personal entry pass for <b>' + esc(cfg.eventName) + '</b>:</p>' +
    '<p><a href="' + esc(p.pass_url) + '" style="font-size:18px">Open my pass</a></p>' +
    '<p>Show the QR code at the entrance and at meal counters. Please do not share this link. It is unique to you.</p>' +
    '<p>Regards,<br>' + esc(cfg.senderName || cfg.eventName) + '</p>';
}

function mailOptions_(cfg, p) {
  const o = { htmlBody: htmlBody_(cfg, p) };
  if (cfg.senderName) o.name = cfg.senderName;
  if (cfg.replyTo) o.replyTo = cfg.replyTo;
  return o;
}

/* ---------- Pravesh API ---------- */

function api_(cfg, method, path, payload) {
  const res = UrlFetchApp.fetch(cfg.url + path, {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + cfg.apiKey },
    payload: payload ? JSON.stringify(payload) : undefined,
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error('Pravesh API ' + code + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText() || '{}');
}

function markSent_(cfg, ids, sheet, rows) {
  try {
    api_(cfg, 'post', '/api/email/mark-sent', { ids: ids });
    rows.forEach(r => { if (r.rowIndex) sheet.getRange(r.rowIndex, 5).setValue('yes'); });
  } catch (e) {
    log_('Could not confirm sends to Pravesh (will retry next run): ' + e.message);
  }
}

/* ---------- helpers ---------- */

function config_() {
  const p = PropertiesService.getScriptProperties();
  const cfg = {
    url: (p.getProperty('PRAVESH_URL') || '').replace(/\/+$/, ''),
    apiKey: p.getProperty('PRAVESH_API_KEY'),
    eventName: p.getProperty('EVENT_NAME') || 'the event',
    senderName: p.getProperty('SENDER_NAME'),
    replyTo: p.getProperty('REPLY_TO'),
  };
  if (!cfg.url || !cfg.apiKey) throw new Error('Set PRAVESH_URL and PRAVESH_API_KEY in Project Settings → Script properties.');
  return cfg;
}

function sentSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SENT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SENT_SHEET);
    sh.appendRow(['Pravesh ID', 'Name', 'Email', 'Sent at', 'Confirmed to Pravesh']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function sentIds_(sh) {
  const n = sh.getLastRow() - 1;
  if (n <= 0) return new Set();
  return new Set(sh.getRange(2, 1, n, 1).getValues().map(r => String(r[0])));
}

function unconfirmedRows_(sh) {
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, 5).getValues()
    .map((r, i) => ({ id: r[0], confirmed: r[4], rowIndex: i + 2 }))
    .filter(r => r.confirmed !== 'yes');
}

function log_(msg) { console.log(msg); }

function notify_(msg) {
  try { SpreadsheetApp.getActive().toast(msg, 'Pravesh', 8); } catch (e) { console.log(msg); }
}
