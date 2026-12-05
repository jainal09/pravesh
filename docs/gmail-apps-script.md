# Sending pass links from a university Gmail account

Pravesh does not send email itself (yet). Each batch is exported as a CSV and sent from the
university's own mailbox, so the email really comes from the university address.

## Once

1. Create a new Google Sheet while signed in to the sending account.
2. **Extensions → Apps Script**, replace the code with the script below, and save.
3. Reload the sheet. A **Pravesh** menu appears.

## Every batch

1. Dashboard → **Email** → **Export not-yet-emailed (CSV)**.
2. In the sheet: **File → Import → Upload** the CSV, choose *Replace current sheet*.
3. **Pravesh → Send pass emails**. The first run asks for permission to send mail as you.
4. Column D fills with `sent` or the error for each row. Rows already marked `sent` are skipped,
   so it is safe to run again after a failure.
5. Back on the dashboard, click **Mark these as emailed** on that batch.

Gmail limits how many messages an account can send per day (about 2,000 for Google Workspace,
100 for a free account). The script stops cleanly when the quota runs out; run it again the next day.

## Script

```js
const EVENT_NAME = 'QUIZCON';
const SUBJECT = `Your ${EVENT_NAME} entry pass`;

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Pravesh').addItem('Send pass emails', 'sendPassEmails').addToUi();
}

function sendPassEmails() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const rows = sheet.getDataRange().getValues(); // name, email, pass_url, status
  let sent = 0;
  for (let i = 1; i < rows.length; i++) {
    const [name, email, url, status] = rows[i];
    if (!email || status === 'sent') continue;
    if (MailApp.getRemainingDailyQuota() < 1) {
      SpreadsheetApp.getUi().alert(`Daily sending limit reached after ${sent} emails. Run again tomorrow.`);
      return;
    }
    try {
      MailApp.sendEmail({
        to: email,
        subject: SUBJECT,
        body:
          `Hello ${name},\n\n` +
          `Here is your personal pass for ${EVENT_NAME}:\n${url}\n\n` +
          `Open it on your phone and show the QR code at the entrance and at meal counters.\n` +
          `Please do not share this link; it works only for you.\n`,
        htmlBody:
          `<p>Hello ${escapeHtml(name)},</p>` +
          `<p>Here is your personal pass for ${EVENT_NAME}:</p>` +
          `<p><a href="${url}">${url}</a></p>` +
          `<p>Open it on your phone and show the QR code at the entrance and at meal counters.<br>` +
          `Please do not share this link; it works only for you.</p>`,
      });
      sheet.getRange(i + 1, 4).setValue('sent');
      sent++;
    } catch (e) {
      sheet.getRange(i + 1, 4).setValue(String(e));
    }
  }
  SpreadsheetApp.getUi().alert(`Sent ${sent} emails.`);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
```

## Outlook / Microsoft 365

Use Word's mail merge: **Mailings → Select Recipients → Use an Existing List** (the CSV),
insert the `name` and `pass_url` fields, then **Finish & Merge → Send Email Messages** with
`email` as the *To* field.
