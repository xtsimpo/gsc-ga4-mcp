# gsc-ga4-mcp

A free, read-only [MCP](https://modelcontextprotocol.io) server on Cloudflare Workers that lets Claude (or any MCP client) query **Google Search Console**, **Google Analytics 4** and, optionally, **Bing Webmaster Tools** directly.

- **Free:** Google's Search Console and GA4 Data APIs are free, and the Worker fits in Cloudflare's free plan.
- **Read-only:** normal tools only ever request read-only Google scopes.
- **No third party:** your data goes from Google to your own Worker to Claude. Nothing in between.
- **Includes workarounds** for the Google bug that rejects new service account emails in Search Console and GA4 ("email not found").

Full write-up with background: [Connect Claude to Search Console and GA4 for Free](https://hey-eye.gr/blog/connect-claude-search-console-ga4-free-mcp/)

## Tools

| Tool | What it does |
|---|---|
| `gsc_query` | Search Console search analytics by query, page, device, date, country or search appearance, with filters. Set `scope` to `generativeAi` for AI Overviews / AI Mode clicks and impressions |
| `gsc_sites` | Lists the Search Console properties the service account can access. Handy for checking `GSC_SITE_URL` |
| `ga4_report` | GA4 reports with any dimensions and metrics, filters and sorting |
| `bing_query_stats` | Bing search queries: clicks, impressions, CTR, average position (optional, needs Bing key) |
| `bing_page_stats` | The same per page (optional) |
| `bing_traffic_stats` | Bing clicks and impressions per day for the whole site (optional) |
| `bing_crawl_stats` | Bingbot crawl stats per day: pages crawled, errors, status codes, robots.txt blocks (optional) |
| `setup_get_dns_token` | One-time setup, only when `ENABLE_SETUP` is `"true"` |
| `setup_verify_owner` | One-time setup, only when `ENABLE_SETUP` is `"true"` |

**AI Overviews and AI Mode:** with `scope: "generativeAi"`, `gsc_query` returns clicks, impressions and CTR from Google's generative AI features (data from May 18, 2026), by page, country, device and date. Google doesn't provide queries or average position for this data.

## What you need

- A Google account with **Owner** access to the Search Console property and **Administrator** access to the GA4 property
- A Cloudflare account (free plan is enough)
- A GitHub account
- About 30 to 45 minutes

---

## Step 1. Google Cloud project

1. Create a project: https://console.cloud.google.com/projectcreate
2. Make sure the new project is selected in the top bar, then enable these three APIs (open each link, click **Enable**):
   - Google Search Console API: https://console.cloud.google.com/apis/library/searchconsole.googleapis.com
   - Google Analytics Data API: https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com
   - Site Verification API: https://console.cloud.google.com/apis/library/siteverification.googleapis.com

## Step 2. Service account and key

1. Open https://console.cloud.google.com/iam-admin/serviceaccounts and click **Create service account**.
2. Give it a name (e.g. `claude-analytics`). Skip "Grant this service account access" and "Grant users access". Click **Done**.
3. Click the new service account, open the **Keys** tab, then **Add key → Create new key → JSON → Create**. A `.json` file downloads.
4. Open the file and copy the value of `client_email`. It looks like `claude-analytics@your-project.iam.gserviceaccount.com`. You'll need it in Step 4.

> **Treat the JSON file like a password.** Don't commit it, don't email it, don't paste it into a chat. After Step 6 you can store it in a password manager and delete it from your Downloads folder.

### If you see "Service account key creation is disabled"

Your project sits under a Google Cloud organization that enforces `iam.disableServiceAccountKeyCreation` (Google turns this on by default for newer organizations).

- **Easiest:** create the project while signed in with a personal @gmail.com account. Those projects have no organization, so the policy doesn't apply.
- **If the organization is yours:** open https://console.cloud.google.com/iam-admin/orgpolicies, search for "Disable service account key creation", click **Manage policy → Override parent's policy → Enforcement: Off → Set policy**. You need the *Organization Policy Administrator* role (grant it to yourself at organization level first if needed). **The change can take around 10 minutes to apply.**
- **If it's your employer's organization:** don't override it. Use a personal project instead.

## Step 3. Find your two IDs

- **Search Console property:** open https://search.google.com/search-console and look at the property selector.
  - Domain property (shown as `example.com`) → use `sc-domain:example.com`
  - URL-prefix property (shown as `https://www.example.com/`) → use the full URL **with** the trailing slash
- **GA4 Property ID:** https://analytics.google.com → **Admin** (gear icon) → **Property details** → **PROPERTY ID** (numbers only).

## Step 4. Give the service account access

### GA4

Normally you'd add the email in Admin → Property access management. If GA4 answers **"This email doesn't match a Google Account"**, you've hit the known bug for new service accounts. Use the Admin API instead (no code):

1. Open: https://developers.google.com/analytics/devguides/config/admin/v1/rest/v1alpha/properties.accessBindings/create
2. In the **Try this method** panel (click **Try it!** if it's hidden), set:
   - **parent:** `properties/YOUR_PROPERTY_ID`
   - **Request body:**
     ```json
     {
       "user": "claude-analytics@your-project.iam.gserviceaccount.com",
       "roles": ["predefinedRoles/viewer"]
     }
     ```
3. Under **Credentials**, keep **Google OAuth 2.0** checked (the `analytics.manage.users` scope must be included).
4. Click **Execute** and sign in with the Google account that is Administrator on the property.
5. A **200** response that echoes the email and role means it worked.

### Search Console

Normally: Search Console → **Settings → Users and permissions → Add user**, Restricted. If it answers **"Failed to add user: email not found"**, use the one-time setup in Step 7 after deploying. The service account will verify ownership of the domain itself.

## Step 5. GitHub repository

1. Create a repository at https://github.com/new (private or public, both work).
2. Add the files from this repo: `package.json`, `wrangler.jsonc`, `src/index.ts`, `.gitignore`. Or simply fork / use this repo as a template.
3. Edit `wrangler.jsonc`:
   - `GSC_SITE_URL` → your value from Step 3
   - `GA4_PROPERTY_ID` → your value from Step 3
   - `ENABLE_SETUP` → `"true"` **only** if you need the Search Console workaround, otherwise `"false"`
4. Commit and push. **Never add the JSON key to the repository.**

## Step 6. Deploy on Cloudflare

1. Open https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Import a repository**.
2. Connect GitHub if asked, and allow access to the repository.
3. Settings:
   - **Project name:** `gsc-ga4-mcp`. **Must match `name` in `wrangler.jsonc`**, or the build fails.
   - **Build command:** leave empty (dependencies install automatically)
   - **Deploy command:** `npx wrangler deploy`
   - **Root directory:** `/`
4. Click **Deploy**. The first deploy succeeds, but every URL returns 404 until the secrets exist. That's expected.

### Variables and secrets: what goes where

| Name | Type | Where it lives | Value |
|---|---|---|---|
| `GSC_SITE_URL` | Plain variable | `wrangler.jsonc` | `sc-domain:example.com` or `https://www.example.com/` |
| `GA4_PROPERTY_ID` | Plain variable | `wrangler.jsonc` | e.g. `412345678` |
| `ENABLE_SETUP` | Plain variable | `wrangler.jsonc` | `"true"` during setup, then `"false"` |
| `GOOGLE_SA_KEY` | **Secret** | Cloudflare dashboard | The **entire** JSON key file, from `{` to `}` |
| `MCP_PATH_SECRET` | **Secret** | Cloudflare dashboard | 40+ random letters and numbers |

**Adding the secrets:**

1. Workers & Pages → `gsc-ga4-mcp` → **Settings** → **Variables and Secrets** → **Add**.
2. Type: **Secret** (not Text). Name: `GOOGLE_SA_KEY`. Value: open the JSON file in a text editor, select everything, paste. Save.
3. Add another: Type **Secret**, Name `MCP_PATH_SECRET`. Value: a random string of letters and numbers only (it becomes part of a URL). Generate one with your password manager, or run:
   ```
   node -e "console.log(crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-',''))"
   ```
   Save this value somewhere safe. You need it for the connector URL.
4. Click **Deploy** if the dashboard asks.

Why this split?

- **Secrets** are encrypted, can't be read back from the dashboard and **survive every redeploy**.
- **Plain variables** in `wrangler.jsonc` are re-applied on **every** deploy. If you change one in the dashboard instead, the next push overwrites it. Always change them in the file.

## Step 7. One-time Search Console setup (only if "email not found")

1. Make sure `ENABLE_SETUP` is `"true"` in `wrangler.jsonc` and that push has deployed.
2. Open in your browser (replace the placeholders):
   ```
   https://gsc-ga4-mcp.<your-subdomain>.workers.dev/mcp/<MCP_PATH_SECRET>/setup/token?domain=example.com
   ```
   Your `workers.dev` subdomain is shown on the Worker's overview page.
3. You get back a value like `google-site-verification=AbC123...`.
4. Add it to your DNS. On Cloudflare: your domain → **DNS** → **Records** → **Add record**:
   - Type: **TXT**
   - Name: **@** (the root domain)
   - Content: the full `google-site-verification=...` value
   - If you already have a `google-site-verification` TXT record, **keep it** and add this one next to it.
5. Wait 2 to 5 minutes, then open:
   ```
   https://gsc-ga4-mcp.<your-subdomain>.workers.dev/mcp/<MCP_PATH_SECRET>/setup/verify?domain=example.com
   ```
6. `"ok": true` means the service account is now a verified owner. It also appears under **Verified owners** in Search Console → Settings → Users and permissions.
7. Set `ENABLE_SETUP` back to `"false"`, commit and push. The setup routes and tools disappear.

> **Never delete that TXT record.** It's what keeps the service account verified.
>
> As a verified owner, the service account has full Search Console rights. The normal tools only request read-only tokens, so in practice they can't change anything, but you should know what was granted.

## Step 8. Connect to Claude

1. Your connector URL:
   ```
   https://gsc-ga4-mcp.<your-subdomain>.workers.dev/mcp/<MCP_PATH_SECRET>
   ```
2. In Claude: **Settings → Connectors → Add custom connector**, give it a name and paste the URL.
3. Start a **new** conversation (a running conversation keeps the tool list it had when it connected) and ask something like:
   - "Show my Search Console clicks by device for last month"
   - "Which landing pages got the most organic sessions in GA4 in the last 30 days?"

## Troubleshooting

| Error | Meaning | Fix |
|---|---|---|
| `404 Not found` on every URL | Secrets missing, or wrong secret in the URL | Check `MCP_PATH_SECRET` and the URL |
| `Google token error 400/401` | The key is wrong or incomplete | Re-paste the **whole** JSON into `GOOGLE_SA_KEY` |
| `403 ... sufficient permission for site` | Everything works except Search Console access | Step 4 / Step 7, or check `GSC_SITE_URL` with the `gsc_sites` tool |
| `403 ... sufficient permissions for this property` | Everything works except GA4 access | Step 4 (Admin API), check `GA4_PROPERTY_ID` |
| `API has not been used in project ... or it is disabled` | An API isn't enabled | Step 1 |
| Build: `Could not resolve "@modelcontextprotocol/..."` | Package versions changed | Keep the versions pinned in `package.json` |
| Build fails right after import | Project name ≠ `name` in `wrangler.jsonc` | Make them identical |

A **403 from Google is good news on the first test**: it proves the connector, Worker, key, token and APIs all work, and only the access grant is missing.

## Optional: Bing Webmaster Tools

The four `bing_*` tools use the Bing Webmaster API, which only needs an API key. No service account, no workarounds.

1. Open https://www.bing.com/webmasters, then **Settings** (top right) → **API Access**.
2. Accept the terms the first time, then click **Generate API Key**. One key per user, valid for all your verified sites.
3. In `wrangler.jsonc`, set `BING_SITE_URL` to your site **exactly** as it appears in Bing Webmaster Tools (for example `https://example.com/` or `https://www.example.com/`).
4. In Cloudflare: **Settings → Variables and Secrets → Add**, type **Secret**, name `BING_API_KEY`, value: the key.
5. Push. Start a new conversation in Claude to see the new tools.

Notes:

- Bing returns its whole history in **weekly buckets**. The tools filter by `startDate` / `endDate` and, by default, sum the weeks per query or page.
- **Bing's AI Performance report (Copilot citations) is not in the API yet.** For citations, export from Bing Webmaster Tools.

## Security notes

- The secret path is the only thing between the internet and your read-only analytics. Treat the full URL like a password, and rotate `MCP_PATH_SECRET` if it leaks (then update the connector).
- For stronger protection, put the Worker behind OAuth with Cloudflare's [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider).
- To revoke everything at once: delete the service account key in Google Cloud.

## License

MIT
