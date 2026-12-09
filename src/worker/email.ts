// Pass email: the suggested text and a pluggable sender.
// Passes go out from the organiser's own Google account through the Conference Mailer sheet
// (mailer/Code.gs), whose Settings tab holds the same text, or by CSV mail merge as a fallback.
// A transactional provider (Resend, Brevo, ...) can be added later as another PassEmailSender.

import { toCsv } from './util';

export interface PassEmail { subject: string; text: string; html: string }
export interface PassRecipient { name: string; email: string; passUrl: string }

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Keep the wording in step with DEFAULT_BODY in mailer/Code.gs. */
export function renderPassEmail(p: { name: string; eventName: string; passUrl: string; code?: string }): PassEmail {
  const event = p.eventName || 'the event';
  const subject = `Your entry pass for ${event}: ${p.name}`;
  const codeLine = p.code ? ` If the QR code does not scan, tell the volunteer your registration code: ${p.code}.` : '';
  const text = [
    `Dear ${p.name},`,
    '',
    `Your registration for ${event} is confirmed. This is your personal entry pass:`,
    '',
    p.passUrl,
    '',
    `Open it on your phone and show the QR code at the entrance and at the meal counters.${codeLine}`,
    '',
    'Please keep this link to yourself; it is your pass.',
    '',
    `See you at ${event}.`,
  ].join('\n');
  const url = esc(p.passUrl);
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1d24">
<p>Dear ${esc(p.name)},</p>
<p>Your registration for ${esc(event)} is confirmed. This is your personal entry pass:</p>
<p><a href="${url}">${url}</a></p>
<p>Open it on your phone and show the QR code at the entrance and at the meal counters.${esc(codeLine)}</p>
<p>Please keep this link to yourself; it is your pass.</p>
<p>See you at ${esc(event)}.</p>
</body></html>`;
  return { subject, text, html };
}

export interface PassEmailSender {
  /** Sends one pass (a real sender renders it with renderPassEmail). Resolves false when it was not sent. */
  sendPassEmail(to: PassRecipient, eventName: string): Promise<boolean>;
}

export const EMAIL_CSV_HEADER = ['name', 'email', 'pass_url'];

/** Default sender: sends nothing, collects rows for a mail-merge CSV instead. */
export class CsvSender implements PassEmailSender {
  private rows: string[][] = [];
  async sendPassEmail(to: PassRecipient): Promise<boolean> {
    this.rows.push([to.name, to.email, to.passUrl]);
    return true;
  }
  csv(): string {
    return toCsv(EMAIL_CSV_HEADER, this.rows);
  }
}

/** Sender that drops everything, for tests and dry runs. */
export const noopSender: PassEmailSender = { sendPassEmail: async () => true };
