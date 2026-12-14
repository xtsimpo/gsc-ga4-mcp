/**
 * gsc-ga4-mcp
 * A free, read-only MCP server on Cloudflare Workers that lets Claude (or any MCP client)
 * query Google Search Console and Google Analytics 4 through a Google service account.
 *
 * Endpoints (all behind a secret path):
 *   POST /mcp/<MCP_PATH_SECRET>                         MCP endpoint (add this URL to Claude)
 *   GET  /mcp/<MCP_PATH_SECRET>/setup/token?domain=...   one-time setup, only if ENABLE_SETUP="true"
 *   GET  /mcp/<MCP_PATH_SECRET>/setup/verify?domain=...  one-time setup, only if ENABLE_SETUP="true"
 */
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";

interface Env {
  // Secrets (Cloudflare dashboard > Worker > Settings > Variables and Secrets, type "Secret")
  GOOGLE_SA_KEY: string; // the full service account JSON key
  MCP_PATH_SECRET: string; // long random string, letters and numbers only

  // Plain variables (wrangler.jsonc > vars)
  GSC_SITE_URL: string; // "sc-domain:example.com" or "https://example.com/"
  GA4_PROPERTY_ID: string; // numeric GA4 property ID, e.g. "412345678"
  ENABLE_SETUP?: string; // "true" only while doing the one-time Search Console setup

  // Optional: Bing Webmaster Tools
  BING_API_KEY?: string; // secret: Bing Webmaster Tools > Settings > API Access
  BING_SITE_URL?: string; // var: site exactly as verified in Bing, e.g. "https://example.com/"
}

// ---------------------------------------------------------------------------
// Google auth: service account -> signed JWT -> access token (no Google library)
// ---------------------------------------------------------------------------

/** Read-only scopes used by the normal tools. */
const READ_SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
].join(" ");

/** Scopes used only by the one-time Search Console ownership setup. */
const SETUP_SCOPES = [
  "https://www.googleapis.com/auth/siteverification",
  "https://www.googleapis.com/auth/webmasters",
].join(" ");

const tokenCache = new Map<string, { token: string; exp: number }>();

function b64url(input: ArrayBuffer | string): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function readServiceAccount(env: Env): { client_email: string; private_key: string } {
  if (!env.GOOGLE_SA_KEY) throw new Error("Secret GOOGLE_SA_KEY is not set.");
  let sa: any;
  try {
    sa = JSON.parse(env.GOOGLE_SA_KEY);
  } catch {
    throw new Error("GOOGLE_SA_KEY is not valid JSON. Paste the whole key file, including { }.");
  }
  if (!sa.client_email || !sa.private_key) {
    throw new Error("GOOGLE_SA_KEY is missing client_email or private_key. Is it a service account key?");
  }
  return sa;
}

async function getAccessToken(env: Env, scopes: string = READ_SCOPES): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const cached = tokenCache.get(scopes);
  if (cached && cached.exp - 60 > now) return cached.token;

  const sa = readServiceAccount(env);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: scopes,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );

  const pem = sa.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${claims}`)
  );
  const jwt = `${header}.${claims}.${b64url(sig)}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`Google token error ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache.set(scopes, { token: data.access_token, exp: now + data.expires_in });
  return data.access_token;
}

async function google(
  env: Env,
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
  scopes: string = READ_SCOPES
): Promise<any> {
  const token = await getAccessToken(env, scopes);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google API error ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

// ---------------------------------------------------------------------------
// Bing Webmaster API (API key, read-only)
// ---------------------------------------------------------------------------

/** Bing returns dates like "/Date(1733011200000)/" or "/Date(1733011200000-0800)/". */
function bingDate(v: unknown): string | null {
  const m = typeof v === "string" ? v.match(/\/Date\((-?\d+)/) : null;
  return m ? new Date(Number(m[1])).toISOString().slice(0, 10) : null;
}

async function bingGet(env: Env, method: string): Promise<any[]> {
  if (!env.BING_API_KEY) throw new Error("Secret BING_API_KEY is not set.");
  if (!env.BING_SITE_URL) throw new Error("Variable BING_SITE_URL is not set.");
  const url =
    `https://ssl.bing.com/webmaster/api.svc/json/${method}` +
    `?siteUrl=${encodeURIComponent(env.BING_SITE_URL)}&apikey=${encodeURIComponent(env.BING_API_KEY)}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`Bing API error ${res.status}: ${text.slice(0, 500)}`);
  const data = text ? JSON.parse(text) : {};
  const rows = Array.isArray(data.d) ? data.d : [];
  // Drop the "__type" noise and turn Bing dates into YYYY-MM-DD.
  return rows.map((r: any) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === "__type") continue;
      out[k] = k === "Date" ? bingDate(v) : v;
    }
    return out;
  });
}

function inRange(date: unknown, start?: string, end?: string): boolean {
  if (typeof date !== "string") return true;
  if (start && date < start) return false;
  if (end && date > end) return false;
  return true;
}

/** Sum weekly rows per query or page. Positions are impression-weighted. */
function aggregateBing(rows: any[]) {
  const map = new Map<string, any>();
  for (const r of rows) {
    const key = String(r.Query ?? "");
    const a = map.get(key) ?? { key, clicks: 0, impressions: 0, _pos: 0, weeks: 0 };
    a.clicks += r.Clicks ?? 0;
    a.impressions += r.Impressions ?? 0;
    a._pos += (r.AvgImpressionPosition ?? 0) * (r.Impressions ?? 0);
    a.weeks += 1;
    map.set(key, a);
  }
  return [...map.values()]
    .map((a) => ({
      key: a.key,
      clicks: a.clicks,
      impressions: a.impressions,
      ctr: a.impressions ? Math.round((a.clicks / a.impressions) * 10000) / 10000 : 0,
      avgPosition: a.impressions ? Math.round((a._pos / a.impressions) * 10) / 10 : null,
      weeks: a.weeks,
    }))
    .sort((x, y) => y.impressions - x.impressions);
}

const bingRangeSchema = {
  startDate: z.string().optional().describe("YYYY-MM-DD, optional. Bing returns all history; this filters it."),
  endDate: z.string().optional().describe("YYYY-MM-DD, optional"),
};

const asText = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});
const asError = (err: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
});

// ---------------------------------------------------------------------------
// One-time setup: make the service account a verified Search Console owner.
// Workaround for the bug where new service account emails are rejected in the
// Search Console UI ("email not found"). Needs the Site Verification API enabled.
// ---------------------------------------------------------------------------

async function setupGetDnsToken(env: Env, domain: string) {
  const data = await google(
    env,
    "POST",
    "https://www.googleapis.com/siteVerification/v1/token",
    { site: { type: "INET_DOMAIN", identifier: domain }, verificationMethod: "DNS_TXT" },
    SETUP_SCOPES
  );
  return {
    step: "Add this TXT record to your DNS, wait a few minutes, then run the verify step.",
    recordType: "TXT",
    name: `${domain} (use @ for the root domain in Cloudflare DNS)`,
    value: data.token,
  };
}

async function setupVerifyOwner(env: Env, domain: string) {
  const verified = await google(
    env,
    "POST",
    "https://www.googleapis.com/siteVerification/v1/webResource?verificationMethod=DNS_TXT",
    { site: { type: "INET_DOMAIN", identifier: domain } },
    SETUP_SCOPES
  );
  const siteUrl = `sc-domain:${domain}`;
  await google(
    env,
    "PUT",
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}`,
    undefined,
    SETUP_SCOPES
  );
  return {
    ok: true,
    verifiedOwners: verified.owners,
    addedToSearchConsole: siteUrl,
    next: "Keep the TXT record. Set ENABLE_SETUP to \"false\" and redeploy.",
  };
}

const DOMAIN_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/i;

// ---------------------------------------------------------------------------
// MCP server and tools
// ---------------------------------------------------------------------------

function createServer(env: Env) {
  const server = new McpServer({ name: "gsc-ga4-mcp", version: "1.1.0" });

  server.registerTool(
    "gsc_query",
    {
      description:
        "Query Google Search Console search analytics (read-only). " +
        "Dimensions: query, page, device, date, country, searchAppearance. " +
        "Dates are YYYY-MM-DD in Pacific time. Data usually lags about 2 days. " +
        "Set scope to generativeAi for AI Overviews / AI Mode data (no queries, no position).",
      inputSchema: z.object({
        startDate: z.string().describe("YYYY-MM-DD"),
        endDate: z.string().describe("YYYY-MM-DD"),
        dimensions: z
          .array(z.enum(["query", "page", "device", "date", "country", "searchAppearance"]))
          .default([]),
        filters: z
          .array(
            z.object({
              dimension: z.enum(["query", "page", "device", "country", "searchAppearance"]),
              operator: z
                .enum(["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"])
                .default("equals"),
              expression: z.string(),
            })
          )
          .default([])
          .describe("Combined with AND"),
        searchType: z.enum(["web", "image", "video", "news", "discover"]).default("web"),
        rowLimit: z.number().int().min(1).max(25000).default(1000),
        startRow: z.number().int().min(0).default(0),
        scope: z
          .enum(["all", "generativeAi"])
          .default("all")
          .describe('"generativeAi" = only AI Overviews, AI Mode and Discover AI features. Supports page, country, device, date. No query dimension, no position.'),
      }),
    },
    async (args) => {
      try {
        const body: Record<string, unknown> = {
          startDate: args.startDate,
          endDate: args.endDate,
          dimensions: args.dimensions,
          type: args.searchType,
          rowLimit: args.rowLimit,
          startRow: args.startRow,
          dataState: "all",
        };
        if (args.scope === "generativeAi") body.scope = "generativeAi";
        if (args.filters.length) {
          body.dimensionFilterGroups = [{ groupType: "and", filters: args.filters }];
        }
        const data = await google(
          env,
          "POST",
          `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(env.GSC_SITE_URL)}/searchAnalytics/query`,
          body
        );
        const rows = (data.rows || []).map((r: any) => {
          const row: Record<string, unknown> = {};
          args.dimensions.forEach((d, i) => (row[d] = r.keys[i]));
          row.clicks = r.clicks;
          row.impressions = r.impressions;
          row.ctr = Math.round(r.ctr * 10000) / 10000;
          row.position = Math.round(r.position * 100) / 100;
          return row;
        });
        return asText({ site: env.GSC_SITE_URL, rowCount: rows.length, rows });
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.registerTool(
    "gsc_sites",
    {
      description:
        "List the Search Console properties the service account can access, with its permission level. " +
        "Useful to check the exact property name for GSC_SITE_URL.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const data = await google(env, "GET", "https://www.googleapis.com/webmasters/v3/sites");
        return asText({ configured: env.GSC_SITE_URL, sites: data.siteEntry || [] });
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.registerTool(
    "ga4_report",
    {
      description:
        "Run a Google Analytics 4 report (read-only). " +
        "Common dimensions: date, landingPage, landingPagePlusQueryString, pagePath, deviceCategory, " +
        "sessionSource, sessionMedium, sessionSourceMedium, sessionDefaultChannelGroup, country. " +
        "Common metrics: sessions, engagedSessions, engagementRate, averageSessionDuration, " +
        "userEngagementDuration, screenPageViews, screenPageViewsPerSession, bounceRate, totalUsers, newUsers. " +
        "Dates are YYYY-MM-DD in the property's time zone, or relative: 30daysAgo, yesterday, today.",
      inputSchema: z.object({
        startDate: z.string(),
        endDate: z.string(),
        dimensions: z.array(z.string()).default([]),
        metrics: z.array(z.string()).min(1),
        filters: z
          .array(
            z.object({
              fieldName: z.string(),
              matchType: z
                .enum(["EXACT", "BEGINS_WITH", "ENDS_WITH", "CONTAINS", "FULL_REGEXP", "PARTIAL_REGEXP"])
                .default("EXACT"),
              value: z.string(),
            })
          )
          .default([])
          .describe("Dimension filters, combined with AND"),
        orderByMetric: z.string().optional().describe("Metric to sort by, descending"),
        limit: z.number().int().min(1).max(10000).default(1000),
      }),
    },
    async (args) => {
      try {
        const body: Record<string, unknown> = {
          dateRanges: [{ startDate: args.startDate, endDate: args.endDate }],
          dimensions: args.dimensions.map((name) => ({ name })),
          metrics: args.metrics.map((name) => ({ name })),
          limit: args.limit,
        };
        if (args.filters.length) {
          body.dimensionFilter = {
            andGroup: {
              expressions: args.filters.map((f) => ({
                filter: { fieldName: f.fieldName, stringFilter: { matchType: f.matchType, value: f.value } },
              })),
            },
          };
        }
        if (args.orderByMetric) {
          body.orderBys = [{ metric: { metricName: args.orderByMetric }, desc: true }];
        }
        const data = await google(
          env,
          "POST",
          `https://analyticsdata.googleapis.com/v1beta/properties/${env.GA4_PROPERTY_ID}:runReport`,
          body
        );
        const dimNames = (data.dimensionHeaders || []).map((h: any) => h.name);
        const metNames = (data.metricHeaders || []).map((h: any) => h.name);
        const rows = (data.rows || []).map((r: any) => {
          const row: Record<string, unknown> = {};
          dimNames.forEach((n: string, i: number) => (row[n] = r.dimensionValues[i].value));
          metNames.forEach((n: string, i: number) => (row[n] = Number(r.metricValues[i].value)));
          return row;
        });
        return asText({ property: env.GA4_PROPERTY_ID, rowCount: data.rowCount ?? rows.length, rows });
      } catch (err) {
        return asError(err);
      }
    }
  );

  // ---------- Bing Webmaster Tools ----------
  // Note: Bing's AI Performance (citations) report is not available in the API yet.

  for (const [tool, method, label] of [
    ["bing_query_stats", "GetQueryStats", "search queries"],
    ["bing_page_stats", "GetPageStats", "pages (URLs)"],
  ] as const) {
    server.registerTool(
      tool,
      {
        description:
          `Bing Webmaster Tools search performance by ${label}. Read-only. ` +
          "Bing reports in weekly buckets (one row per week ending date). " +
          "With aggregate=true (default) rows are summed per item over the date range, " +
          "with impression-weighted average position. Does not include Bing AI citations.",
        inputSchema: z.object({
          ...bingRangeSchema,
          aggregate: z.boolean().default(true),
          contains: z.string().optional().describe("Only items whose text contains this (case-insensitive)"),
          limit: z.number().int().min(1).max(5000).default(200),
        }),
      },
      async (args) => {
        try {
          let rows = (await bingGet(env, method)).filter((r) => inRange(r.Date, args.startDate, args.endDate));
          if (args.contains) {
            const needle = args.contains.toLowerCase();
            rows = rows.filter((r) => String(r.Query ?? "").toLowerCase().includes(needle));
          }
          if (args.aggregate) {
            const agg = aggregateBing(rows);
            return asText({ site: env.BING_SITE_URL, itemCount: agg.length, rows: agg.slice(0, args.limit) });
          }
          rows.sort((a, b) => String(b.Date).localeCompare(String(a.Date)));
          return asText({ site: env.BING_SITE_URL, rowCount: rows.length, rows: rows.slice(0, args.limit) });
        } catch (err) {
          return asError(err);
        }
      }
    );
  }

  server.registerTool(
    "bing_traffic_stats",
    {
      description:
        "Bing Webmaster Tools daily clicks and impressions for the whole site (GetRankAndTrafficStats). Read-only.",
      inputSchema: z.object({ ...bingRangeSchema }),
    },
    async (args) => {
      try {
        const rows = (await bingGet(env, "GetRankAndTrafficStats"))
          .filter((r) => inRange(r.Date, args.startDate, args.endDate))
          .sort((a, b) => String(a.Date).localeCompare(String(b.Date)));
        return asText({ site: env.BING_SITE_URL, rowCount: rows.length, rows });
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.registerTool(
    "bing_crawl_stats",
    {
      description:
        "Bingbot crawl statistics per day for the site (GetCrawlStats): pages crawled, crawl errors, " +
        "pages in index, status code counts, pages blocked by robots.txt. Read-only.",
      inputSchema: z.object({ ...bingRangeSchema }),
    },
    async (args) => {
      try {
        const rows = (await bingGet(env, "GetCrawlStats"))
          .filter((r) => inRange(r.Date, args.startDate, args.endDate))
          .sort((a, b) => String(a.Date).localeCompare(String(b.Date)));
        return asText({ site: env.BING_SITE_URL, rowCount: rows.length, rows });
      } catch (err) {
        return asError(err);
      }
    }
  );

  // Setup tools appear only while ENABLE_SETUP is "true".
  if (env.ENABLE_SETUP === "true") {
    server.registerTool(
      "setup_get_dns_token",
      {
        description:
          "ONE-TIME SETUP. Gets the DNS TXT token that lets the service account become a verified " +
          "Search Console owner of the domain. Add it as a TXT record, then run setup_verify_owner.",
        inputSchema: z.object({ domain: z.string().describe("Bare domain, e.g. example.com") }),
      },
      async ({ domain }) => {
        try {
          if (!DOMAIN_RE.test(domain)) throw new Error("Use a bare domain like example.com");
          return asText(await setupGetDnsToken(env, domain));
        } catch (err) {
          return asError(err);
        }
      }
    );

    server.registerTool(
      "setup_verify_owner",
      {
        description:
          "ONE-TIME SETUP. After the TXT record is live, verifies the service account as owner of the " +
          "domain and adds the sc-domain property to its Search Console. Keep the TXT record afterwards.",
        inputSchema: z.object({ domain: z.string().describe("Bare domain, e.g. example.com") }),
      },
      async ({ domain }) => {
        try {
          if (!DOMAIN_RE.test(domain)) throw new Error("Use a bare domain like example.com");
          return asText(await setupVerifyOwner(env, domain));
        } catch (err) {
          return asError(err);
        }
      }
    );
  }

  return server;
}

// ---------------------------------------------------------------------------
// HTTP entry
// ---------------------------------------------------------------------------

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!env.MCP_PATH_SECRET) return new Response("Not found", { status: 404 });
    const base = `/mcp/${env.MCP_PATH_SECRET}`;

    // One-time setup over plain GET, so it can be done from a browser.
    if (request.method === "GET" && url.pathname.startsWith(`${base}/setup/`)) {
      if (env.ENABLE_SETUP !== "true") return new Response("Not found", { status: 404 });
      const domain = url.searchParams.get("domain") || "";
      if (!DOMAIN_RE.test(domain)) return json({ error: "Add ?domain=example.com" }, 400);
      try {
        if (url.pathname === `${base}/setup/token`) return json(await setupGetDnsToken(env, domain));
        if (url.pathname === `${base}/setup/verify`) return json(await setupVerifyOwner(env, domain));
        return new Response("Not found", { status: 404 });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    // Only the secret path answers. Everything else looks like nothing is here.
    if (url.pathname !== base) return new Response("Not found", { status: 404 });

    // MCP SDK v2: pass a factory, so each request gets a fresh server.
    return createMcpHandler(() => createServer(env), { route: base })(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
