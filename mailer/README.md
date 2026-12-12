# Conference Mailer

A Google Sheet that emails each registrant their personal pass link, sent from the organiser's own
Google Workspace account. It runs as a Google Apps Script inside the sheet:

- every 10 minutes it asks the check-in site who still needs an email,
- sends each one through your own Gmail, exactly like an email you type there (it shows in your
  **Sent** folder),
- tells the site who was sent, and writes a row per email in the **Log** tab.

No password is stored or asked for. Google runs the script as you after you approve it once, and
only you can see or change your copy.

There are two parts: the organiser **prepares one sheet** once, and the professor **makes a copy**
and starts it.

---

## For the professor: send the passes

You need: the sheet's copy link and the API key, both from the organiser.

1. Sign in to Chrome with your **university Google account**, then open the copy link and click
   **Make a copy**. Your copy opens. Wait a few seconds for the **Conference Mailer** menu to appear
   next to *Help*.
2. In the **Settings** tab:
   - **API key**: paste the key. Keep it private; do not share your copy of the sheet.
   - **From name**: the sender name people see, e.g. `QuizCon`. Leave it empty to use the name on
     your Google account.
   - **Subject** and **Body**: change the wording if you like. Keep `{link}` in the body, and
     `{name}` in the subject: a team captain can get several passes at one address, and the
     name tells them apart. `{name}`, `{code}` (registration code) and `{event}` are filled in
     for each person. Any web address in the body (a WhatsApp group link, say) is clickable.
3. **Conference Mailer → Send one test email to me.**
   - The first time, Google asks you to approve the script: **Continue**, pick your account.
   - You will likely see **"Google hasn't verified this app"**. That is expected for a script in
     your own sheet. Click **Advanced → Go to Conference Mailer (unsafe)**, then **Allow**.
   - If nothing was sent after approving, choose **Send one test email to me** again.
   - Check your inbox: the test is an exact copy of the email the next person will get.
     Nobody else is emailed. Gmail can file an email you sent to yourself under Sent or Spam;
     search for the subject if it is not in the inbox.
   - To see how it arrives outside the university (a personal Gmail, say), use **Send a test
     email to another address…**. Only that address gets it.
4. **Conference Mailer → Start sending.** It sends the first batch straight away, then one batch
   every 10 minutes (100 emails at most per batch) until everyone has their pass. You can close the
   sheet; it keeps going. People added later (by hand, or in a new Excel upload) and changed email
   addresses are emailed once an organiser presses **Send new emails** on the dashboard.
5. Watch progress in the **Log** tab, or on the dashboard under **Email**.
6. **Conference Mailer → Stop sending** when you want it to stop (for example after the event).

The script asks for these permissions, and nothing more:

| Google asks to | Why |
|---|---|
| View and manage only the spreadsheet it is in | Reads the Settings tab and writes the Log |
| Send email on your behalf | Sends the pass emails through your Gmail (it cannot read your mail) |
| Connect to an external service | Asks the check-in site who to email, and tells it who was sent |
| Allow this application to run when you are not present | The 10-minute timer |
| See your primary email address | Sends the test email to you |

---

## For the organiser: prepare the sheet once

1. **Switch the mailer on at the check-in site.** Make a key and store it as a Worker secret:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   npx wrangler secret put MAILER_KEY      # paste the key
   ```

   The dashboard's **Email** page then shows *Conference Mailer sheet: Not connected yet*.
   To change the key later, run `wrangler secret put MAILER_KEY` again and paste the new key into
   the sheet.

2. **Make the sheet.** Create a new Google Sheet named *Conference Mailer*, then
   **Extensions → Apps Script**:
   - **Project Settings** (gear) → tick **Show "appsscript.json" manifest file in editor**.
   - **Editor**: replace `appsscript.json` with [appsscript.json](appsscript.json) and `Code.gs`
     with [Code.gs](Code.gs). Save.
   - Name the project *Conference Mailer*.

3. **Reload the sheet.** The **Conference Mailer** menu appears and the **Settings** and **Log**
   tabs are created. Delete the empty *Sheet1*. Check **API base URL** and the email text.
   **Leave API key empty**: anyone with the copy link gets a copy of everything in the sheet.

4. **Share the copy link.** **Share → General access → Anyone with the link → Viewer**. Copy the
   link and replace everything from `/edit` onwards with `/copy`:

   ```
   https://docs.google.com/spreadsheets/d/<sheet id>/copy
   ```

   Send the professor this link, and send the API key separately (a different channel, not in the
   same message).

---

## How it behaves

- **Daily limit.** The script sends at most 1,500 emails in any 24 hours (Gmail allows a Workspace
  account 2,000, and you need some for your own mail). It counts them from the Log, keeps 50 in
  reserve (setting *Keep in reserve*), waits a second between emails, and stops cleanly if Gmail
  says the limit is reached. It carries on by itself.
- **Why the Gmail API.** Emails sent with Apps Script's own mail service (MailApp) went to Spam in
  tests where the same text typed in Gmail landed in the inbox. The script therefore sends through
  the Gmail API, switched on by `appsscript.json`.
- **Nobody is emailed twice.** The site is told after every 20 emails. If that fails, the Log
  remembers who was already emailed, and the next run tells the site instead of emailing them
  again. Do not delete rows from the Log tab while sending.
- **New people and changed addresses wait for Send new emails.** Whether they come from Add
  person, an Excel upload or Edit details on the dashboard, they show in a yellow bar at the top of
  every dashboard page. The sheet sees them only after an organiser presses **Send new emails** there.
- **A bad address** is logged as `failed` once and not retried every 10 minutes. Correct it with
  **Edit details** on the dashboard (or in the Excel and upload again), then press **Send new
  emails**. To retry the same address, use **Send again**.
- **Send again.** Dashboard → Registrants → the person → **Send again**. The next run emails them,
  without waiting for Send new emails.
- **One run at a time.** A run that is still going makes the next one skip.

## If something goes wrong

| You see | Do this |
|---|---|
| *The check-in site did not accept the API key* | Paste the key again in Settings, with no spaces. |
| *The mailer is switched off on the check-in site* | The organiser sets `MAILER_KEY` (step 1 above). |
| *Paused: today's sending quota is used up* | Nothing; it resumes tomorrow. |
| *The Gmail service is off* | Replace `appsscript.json` in the Apps Script editor with [appsscript.json](appsscript.json), save, and approve again. |
| *This app is blocked* or *Access blocked: your organisation's admin…* | The university's Google Workspace admin does not allow unverified scripts. Ask IT to allow it, or use the fallback below. |
| Some people say they did not get it | Check the **Log** tab for their row, ask them to look in Spam, then use **Send again**. |

**Fallback: CSV mail merge.** On the dashboard, **Email → Export not-yet-emailed (CSV)** gives
`name, email, pass_url`. Send it with any mail merge tool (Gmail's mail merge if your Workspace
edition has it, a mail merge add-on, or Word with Outlook), then click **Mark these as emailed** on
that batch.

## The API it uses

For developers. Both calls send `Authorization: Bearer <MAILER_KEY>`.

- `GET /api/mailer/pending?limit=100` →
  `{ eventName, remaining, people: [{ id, name, email, link, code, round }] }`, oldest
  registrations first, only people not yet emailed and not waiting for Send new emails.
- `POST /api/mailer/mark-sent` with `{ "ids": [12, 13], "sent_at": "2026-12-05T10:42:00Z" }` →
  `{ marked, skipped }`. Idempotent; a marked person is not returned again until an admin clicks
  **Send again**, which increases their `round`.

`test/unit/mailer-script.test.ts` runs `Code.gs` against stand-ins for the Google services.
