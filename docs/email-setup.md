# Sending pass emails from your university Gmail

Pravesh sends each registrant their personal pass link **from your own university Gmail account**.
It uses a small Google Apps Script that runs inside a Google Sheet that you own.

**You never share your password with anyone.** Google asks you to approve access once, in your own browser.
You can switch it off at any time (step 5).

Your account can send about **1,500 emails a day**. That covers about 500 registrants comfortably.

---

### 1. Make the Sheet
Sign in to your **university** Google account. Open [sheets.new](https://sheets.new) and name the sheet **Pravesh emails**.

### 2. Paste the script
In the sheet, click **Extensions → Apps Script**. Delete everything in the editor, paste in the contents of
[`integrations/gmail-apps-script/Code.gs`](../integrations/gmail-apps-script/Code.gs), and click **Save** 💾.

### 3. Add the settings
In the Apps Script window, click **Project Settings** ⚙️ → **Script properties** → **Add script property**. Add:

| Property | Value |
|---|---|
| `PRAVESH_URL` | The Pravesh address you were given, e.g. `https://pravesh.example.workers.dev` |
| `PRAVESH_API_KEY` | The key from **Pravesh dashboard → Email → API key** |
| `EVENT_NAME` | e.g. `Bhaikaka University Quiz & Conference 2026` |
| `SENDER_NAME` | *(optional)* e.g. `BU Events Team` |
| `REPLY_TO` | *(optional)* an address for replies |

### 4. Send a test
Go back to the sheet and reload it. A **Pravesh** menu appears. Click **Pravesh → Send a test email to myself**.
Google shows an "Authorization required" screen: click **Continue**, choose your university account, and click **Allow**.
Check your inbox for the test email.

### 5. Turn it on
Click **Pravesh → Turn on automatic sending (every 10 min)**. That's it.
New registrations uploaded to Pravesh are emailed automatically within about 10 minutes.
Every email sent is listed in the **Sent** tab. To stop, click **Pravesh → Turn off automatic sending**.

---

**Something wrong?** In the Apps Script window, open **Executions** on the left to see what each run did.
No one is ever emailed twice. If a run fails halfway, the next run carries on safely.
