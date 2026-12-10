// Pass email: the suggested text and a pluggable sender.
// Passes go out from the sending Google account through the Conference Mailer sheet (mailer/Code.gs,
// which sends through the Gmail API), whose Settings tab holds the same text, or by CSV mail merge.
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
  const codeLine = p.code ? ` If it does not scan, tell the volunteer your registration code: ${p.code}.` : '';
  const text = [
    `Dear ${p.name},`,
    '',
    `Thank you for registering for ${event}. Your entry pass is ready. Please open it on your phone:`,
    p.passUrl,
    '',
    `Show the QR code on the pass at the registration desk and at the meal counters.${codeLine}`,
    '',
    'The pass is personal, so please do not forward this email.',
    '',
    'For any questions, reply to this email.',
    '',
    'Warm regards,',
    `${event} Organising Committee`,
  ].join('\n');
  const url = esc(p.passUrl);
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1d24">
<p>Dear ${esc(p.name)},</p>
<p>Thank you for registering for ${esc(event)}. Your entry pass is ready. Please open it on your phone:<br><a href="${url}">${url}</a></p>
<p>Show the QR code on the pass at the registration desk and at the meal counters.${esc(codeLine)}</p>
<p>The pass is personal, so please do not forward this email.</p>
<p>For any questions, reply to this email.</p>
<p>Warm regards,<br>${esc(event)} Organising Committee</p>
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
