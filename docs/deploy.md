# Deploying Pravesh

Pravesh is one Cloudflare Worker (`pravesh`) with a D1 database (`pravesh`, APAC). GitHub Actions
tests every change and deploys `main`.

## How it works

| Trigger | Workflow | Steps |
|---|---|---|
| Push to any other branch, or a pull request | [CI](../.github/workflows/ci.yml) | `npm ci` → build → typecheck → tests |
| Push to `main`, or **Run workflow** | [Deploy](../.github/workflows/deploy.yml) | the same checks → apply D1 migrations → `wrangler deploy` |

- A failing check stops the run, so the database is migrated only after the tests pass.
- Migrations run just before the new code goes live. Keep them additive (new tables, new columns)
  so the old version keeps working for those few seconds and a rollback stays safe.
- Only one deploy runs at a time. A newer push waits for the current deploy and is never
  cancelled halfway through a migration.
- The live URL and Worker version are in the run summary and under **Deployments → production**
  on the repo page.
- Pushes that only change Markdown or `docs/` skip the deploy. To deploy anyway, open
  **Actions → Deploy → Run workflow** on `main`.
- Wrangler is pinned by `package-lock.json`. Dependabot proposes updates on Mondays.

## One-time setup

The Deploy workflow needs two repository secrets. `CLOUDFLARE_ACCOUNT_ID` is already set.
`CLOUDFLARE_API_TOKEN` has to be created by the account owner:

1. Open <https://dash.cloudflare.com/profile/api-tokens> (avatar, top right → **My Profile** →
   **API Tokens**).
2. Click **Create Token**.
3. Next to **Edit Cloudflare Workers**, click **Use template**.
4. Under **Permissions**, keep the template rows and click **+ Add more**:
   **Account** · **D1** · **Edit**.
5. **Account Resources**: Include · the account that holds Pravesh (the only one listed).
6. **Zone Resources**: Include · **All zones**. Pravesh only uses `workers.dev`, so this matters
   only if a custom domain is added later.
7. Leave **Client IP Address Filtering** empty (GitHub runner IPs change). Optionally set a
   **TTL** end date after the event.
8. **Continue to summary** → **Create Token**, then copy the token. It is shown only once.
9. Store it in GitHub and paste the token at the prompt:

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN --repo jainal09/pravesh
   ```

   (Or: repo **Settings → Secrets and variables → Actions → New repository secret**.)
10. Push to `main`, or run `gh workflow run deploy.yml --repo jainal09/pravesh`.

If either secret is missing, the Deploy run stops at its first step and says which one.

> If this Cloudflare account has never deployed a Worker, it has no `workers.dev` subdomain yet.
> Do the first deploy from a laptop (below) so Wrangler can ask you to pick one.

## Deploy from a laptop

```bash
npx wrangler login
npm ci
npm test          # npm run deploy does not run the tests
npm run deploy    # build, apply D1 migrations, deploy
```

Don't run this while a GitHub deploy is in progress: the one-at-a-time lock only covers GitHub
runs.

## Create the first admin

After the first deploy (the tables must exist):

```bash
npm run create-admin -- <username> --remote
```

This writes to the production database through your `wrangler login` and prints the password
once. Without `--remote` it creates an admin in the local dev database.

## Roll back

**Code**, in seconds:

```bash
npx wrangler deployments list                          # CI deploys show their commit
npx wrangler rollback                                  # previous version
npx wrangler rollback <version-id> --message "reason"  # a specific version
```

A rollback lasts until the next deploy, so also fix `main`: `git revert <bad-sha>` and push, and
CD redeploys through the full pipeline. To redeploy an older commit by hand instead:
`git checkout <good-sha> && npm ci && npm run deploy`.

Rollbacks never touch the database. Applied migrations stay applied, which is why they must be
additive. To undo data changes, use Time Travel.

## Backups (D1 Time Travel)

D1 keeps point-in-time history automatically: 7 days on the free plan, 30 days on Workers Paid.

```bash
npx wrangler d1 time-travel info pravesh                                         # current bookmark
npx wrangler d1 time-travel info pravesh --timestamp=2026-12-20T09:00:00+05:30   # bookmark at a past time
npx wrangler d1 time-travel restore pravesh --timestamp=2026-12-20T09:00:00+05:30
npx wrangler d1 time-travel restore pravesh --bookmark=<bookmark>
```

A restore replaces the whole database and prints a bookmark of the state just before it, so you
can undo the restore with that bookmark.

For a copy that outlives the retention window, export after each event day, outside scanning
hours (an export briefly blocks the database):

```bash
npx wrangler d1 export pravesh --remote --output=pravesh-2026-12-20.sql
```

The export holds personal data. Keep it out of the repo and delete it when it is no longer needed.

## If a free-tier limit is hit

Free limits reset daily at 00:00 UTC (05:30 IST). When one is exceeded, pages that need the
Worker show Cloudflare error 1027, and D1 queries fail until the reset.

1. Upgrade to **Workers Paid ($5/month)**: <https://dash.cloudflare.com/?to=/:account/workers/plans>
   → **Workers Paid** → **Purchase**. The limits lift within minutes and no redeploy is needed.
2. Meanwhile, the manual check-in laptops keep working offline and sync once the API responds,
   and pass pages that were already opened still show their QR code.
3. After the event, downgrade from **Manage Account → Billing → Subscriptions** if you like.

Usage so far today is on the admin dashboard, and in the Cloudflare dashboard under
**Workers & Pages → pravesh → Metrics** and **D1 → pravesh → Metrics**.
