# Conference Mailer: sending pass emails from a university Gmail

The **Conference Mailer** is a Google Sheet with a small built-in script. It emails every registrant their
personal entry-pass link **from the university Gmail account that owns the copy**.

- **Nobody shares a password.** Google asks the account owner to approve access once, in their own browser.
- It can send about **1,500 emails a day** from a university (Google Workspace) account, so about 500 people is fine.
- It never emails the same person twice. Every email sent is listed in the **Sent log** tab.

---

## Part A: for the organizer (prepares the template once)

1. Sign in to any Google account, open [sheets.new](https://sheets.new), and name the sheet **Conference Mailer**.
2. Click **Extensions → Apps Script**, replace everything with [`integrations/gmail-apps-script/Code.gs`](../integrations/gmail-apps-script/Code.gs), and **Save**.
3. Back in the sheet, reload. Add a tab named **Settings** with these rows (column A = name, column B = value):
   `Server URL`, `API key` (from the admin dashboard → Email), `Event name`, `Sender name` (optional), `Reply-to` (optional).
4. Click **Share** and add **only the sender's university email** as a Viewer. Keep general access **Restricted**, because the sheet contains the API key.
5. Copy the sheet's address and replace the ending `/edit…` with **`/copy`**, e.g.
   `https://docs.google.com/spreadsheets/d/<ID>/copy`. Send that link to the sender.
   *(After the event, rotate the API key from the dashboard.)*

## Part B: for the sender (about 3 minutes)

1. **Open the link** you received while signed in to your **university** Gmail, and click **Make a copy**.
2. In your copy, wait a few seconds for the **Conference Mailer** menu to appear at the top (reload once if needed).
3. Click **Conference Mailer → 1. Send one test email to me**. Google will ask for permission:
   - Click **Continue** and choose your university account.
   - If you see **"Google hasn't verified this app"**, click **Advanced → Go to Conference Mailer (unsafe)**. This is normal for a private script you own.
   - Click **Allow**. Then check your inbox for the test email.
4. If the test looks right, click **Conference Mailer → 2. Start sending**. Everyone not yet emailed gets their link now, and new registrations are emailed automatically every 10 minutes.
5. To stop at any time: **Conference Mailer → Stop sending**.

---

### If something goes wrong
- **"This app is blocked"** or no "Advanced" option: the university's Google admin blocks scripts. Ask IT to allow Apps Script for this account, or tell the organizer, who can switch to the CSV mail-merge backup.
- **Nothing is sending**: in the sheet, click **Extensions → Apps Script → Executions** to see each run and any error.
- **Someone didn't get the email**: check their spam folder first. The organizer can press **Resend** for that person in the admin dashboard.
