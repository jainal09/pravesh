// Pass email: the template and a pluggable sender.
// Today passes go out by mail merge from the university inbox (CSV export). A transactional
// provider (Resend, Brevo, ...) can be added later as another PassEmailSender.

import { toCsv } from './util';

export interface PassEmail { subject: string; text: string; html: string }
export interface PassRecipient { name: string; email: string; passUrl: string }

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export function renderPassEmail(p: { name: string; eventName: string; passUrl: string }): PassEmail {
  const event = p.eventName || 'the event';
  const subject = `Your entry pass for ${event}`;
  const text = [
    `Hi ${p.name},`,
    '',
    `Here is your personal pass for ${event}:`,
    p.passUrl,
    '',
    'Show this QR at the entrance and at meals. Keep the link to yourself; it is your pass.',
    '',
    `See you at ${event}.`,
  ].join('\n');
  const url = esc(p.passUrl);
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:16px;line-height:1.5;color:#1a1d24">
<p>Hi ${esc(p.name)},</p>
<p>Here is your personal pass for ${esc(event)}:</p>
<p><a href="${url}" style="display:inline-block;padding:10px 16px;background:#1f4bb8;color:#fff;text-decoration:none;border-radius:4px">Open my pass</a></p>
<p style="font-size:14px;color:#555">Or copy this link: <a href="${url}">${url}</a></p>
<p>Show this QR at the entrance and at meals. Keep the link to yourself; it is your pass.</p>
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
