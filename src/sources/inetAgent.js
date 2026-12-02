import { ApifyClient } from 'apify-client';
import {
  fetchViaWatcherProxy,
  resolveWatcherProxyUrl,
} from '../services/watcherProxy.js';
import {
  resolvePrimaryApifyToken,
  runWithApifyTokenPool,
} from '../services/apifyTokenPool.js';
import { INET_FEEDS } from './inet.js';

// ═══════════════════════════════════════════════════════════════
// Inet's official agent API (linked from https://www.inet.se/robots.txt and
// described in https://www.inet.se/llms.txt): an unauthenticated REST API for
// guests. Since 2026-11-10 Cloudflare refuses the HTML pages to Apify's
// datacenter and residential IPs and to NordVPN, but serves this API.
//
// Every request goes through the watcher proxy (NordVPN by default), never the
// Pi's home IP. One check sweeps every list page of both feeds, one request at
// a time with a pause between them, and stops a feed on a 429.
// ═══════════════════════════════════════════════════════════════

const AGENT_BASE = 'https://www.inet.se/agent/guest/v1';
export const INET_AGENT_USER_AGENT = 'swedish-price-watcher/1.0 (personal price alerts)';

const FEED_ENDPOINTS = Object.freeze({
  deals: { path: '/campaigns/products', listKey: 'products' },
  outlet: { path: '/bargains/products', listKey: 'bargains' },
});

/** The API serves 10 items a page; the cap bounds a sweep if a feed balloons. */
export const INET_AGENT_MAX_PAGES = 60;
/** `products/lookup` takes 1 to 10 ids (its 400 error says so). */
export const INET_AGENT_LOOKUP_BATCH = 10;
export const INET_AGENT_REQUEST_GAP_MS = 700;

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class InetAgentHttpError extends Error {
  constructor(url, statusCode) {
    super(`Inet agent API answered ${statusCode} for ${url.replace(AGENT_BASE, '')}`);
    this.statusCode = statusCode;
  }
}

function requireProxy(proxyUrl) {
  const clean = String(proxyUrl ?? '').trim();
  if (!clean) {
    throw new Error('No proxy for Inet (INET_PROXY_URL, WATCHER_PROXY_URL or ELGIGANTEN_PROXY_URL); refusing to call inet.se from the home IP.');
  }
  return clean;
}

async function getJson(url, { proxyUrl, proxyFetch, logger }) {
  const res = await proxyFetch(url, {
    proxyUrl,
    headers: { accept: 'application/json', 'user-agent': INET_AGENT_USER_AGENT },
    logger,
  });
  if (res.statusCode !== 200) throw new InetAgentHttpError(url, res.statusCode);
  try {
    return JSON.parse(res.body);
  } catch {
    throw new Error(`Inet agent API returned non-JSON for ${url.replace(AGENT_BASE, '')}`);
  }
}

function slugFromUrl(url) {
  const match = String(url ?? '').match(/\/produkt\/[^/]+\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const finiteOrNull = (value) => (Number.isFinite(value) ? value : null);

/**
 * Map one API list item to the compact product shape the HTML scraper
 * produced, so `mapInetProduct` and the poller stay unchanged. The API has no
 * category: `templateId` is filled in later (see inetTemplates.js).
 */
export function mapAgentListItem(item, feedId) {
  if (!item || typeof item !== 'object' || item.productId == null) return null;
  const pickupStores = Array.isArray(item.pickupStores) ? item.pickupStores : [];
  const condition = typeof item.condition === 'string' ? item.condition : null;
  return {
    id: String(item.productId),
    name: typeof item.name === 'string' ? item.name.slice(0, 300) : null,
    urlName: slugFromUrl(item.url),
    image: null,
    templateId: null,
    categoryId: null,
    manufacturerId: null,
    listPrice: finiteOrNull(item.ordinaryPriceIncVat),
    price: finiteOrNull(item.priceIncVat),
    // The API only says yes/no for web stock; outlet units are listed per store.
    webQty: item.inWebStock === true ? 1 : 0,
    webBlocked: false,
    storeQty: pickupStores.length,
    sellingPoint: feedId === 'outlet' ? condition : null,
    isBargain: feedId === 'outlet',
    bargainParentId: item.parentProductId == null ? null : String(item.parentProductId),
    releaseDate: null,
    purchaseStatus: null,
    campaignEndsAt: typeof item.campaignEndsAt === 'string' ? item.campaignEndsAt : null,
  };
}

/**
 * Sweep every list page of one feed. Returns one aggregated page in the shape
 * `applyInetPages` reads. `productIds` is only set when every page loaded, so a
 * partial sweep never counts listed items as gone.
 */
async function sweepFeed(feedId, { proxyUrl, proxyFetch, logger, gapMs, sleep }) {
  const endpoint = FEED_ENDPOINTS[feedId];
  const products = new Map();
  let total = null;
  let pageSize = null;
  let expectedPages = 1;
  let fetchedPages = 0;
  let error = null;

  for (let page = 1; page <= expectedPages; page += 1) {
    if (page > 1) await sleep(gapMs);
    const url = `${AGENT_BASE}${endpoint.path}?page=${page}`;
    let body;
    try {
      body = await getJson(url, { proxyUrl, proxyFetch, logger });
    } catch (err) {
      error = err.message;
      // A 429 means slow down: stop this feed rather than keep asking.
      break;
    }
    const items = Array.isArray(body?.[endpoint.listKey]) ? body[endpoint.listKey] : [];
    if (page === 1) {
      total = Number.isFinite(body?.totalCount) ? body.totalCount : items.length;
      pageSize = Number(body?.pageSize) > 0 ? Number(body.pageSize) : Math.max(items.length, 1);
      expectedPages = Math.min(INET_AGENT_MAX_PAGES, Math.max(1, Math.ceil(total / pageSize)));
    }
    fetchedPages += 1;
    for (const item of items) {
      const compact = mapAgentListItem(item, feedId);
      // Items can shift between pages while the sweep runs: keep the first.
      if (compact && !products.has(compact.id)) products.set(compact.id, compact);
    }
  }

  const base = {
    feed: feedId,
    page: 1,
    url: `${AGENT_BASE}${endpoint.path}`,
    loadedUrl: null,
    statusCode: fetchedPages ? 200 : null,
    source: 'agent',
    agentPagesExpected: expectedPages,
    agentPagesFetched: fetchedPages,
  };
  if (!fetchedPages) return { ...base, found: false, error, title: null };

  const complete = fetchedPages === expectedPages && !(total > expectedPages * pageSize);
  if (!complete) {
    logger.warn?.(`[inet] ${INET_FEEDS[feedId].label}: ${fetchedPages}/${expectedPages} agent pages loaded${error ? ` (${error})` : ''}.`);
  }
  const list = [...products.values()];
  return {
    ...base,
    found: true,
    // One aggregated page: sized so the poller expects exactly this one page.
    pageSize: Math.max(total ?? 0, list.length, 1),
    total: complete ? list.length : total,
    products: list,
    ...(complete ? { productIds: list.map((p) => p.id) } : {}),
    templates: [],
    partial: !complete,
    error: complete ? null : error,
  };
}

const INET_AGENT_APIFY_HEADERS = Object.freeze({
  accept: 'application/json',
  'user-agent': INET_AGENT_USER_AGENT,
});

const INET_AGENT_APIFY_PAGE_FUNCTION = /* js */ `
async function pageFunction(context) {
  const ud = context.request.userData || {};
  const statusCode = context.response ? (context.response.statusCode || context.response.status || null) : null;
  let payload = context.json && typeof context.json === 'object' ? context.json : null;
  let parseError = null;
  if (!payload) {
    const raw = Buffer.isBuffer(context.body) ? context.body.toString('utf8') : String(context.body ?? '');
    try { payload = raw ? JSON.parse(raw) : null; } catch (err) { parseError = err.message; }
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload[ud.listKey])) {
    return {
      feed: ud.feed || null,
      page: ud.page || 1,
      ok: false,
      statusCode,
      error: parseError ? 'parse error: ' + parseError : ('HTTP ' + (statusCode || 'unknown')),
    };
  }
  const items = payload[ud.listKey];
  const totalCount = Number.isFinite(payload.totalCount) ? payload.totalCount : items.length;
  const pageSize = Number(payload.pageSize) > 0 ? Number(payload.pageSize) : Math.max(items.length, 1);
  const maxPages = Number(ud.maxPages) || 60;
  const expectedPages = Math.min(maxPages, Math.max(1, Math.ceil(totalCount / pageSize)));
  if ((ud.page || 1) === 1 && expectedPages > 1 && typeof context.enqueueRequest === 'function' && ud.baseUrl) {
    for (let p = 2; p <= expectedPages; p += 1) {
      await context.enqueueRequest({
        url: ud.baseUrl + '?page=' + p,
        headers: ud.headers || {},
        userData: { ...ud, page: p },
      });
    }
  }
  return {
    feed: ud.feed || null,
    page: ud.page || 1,
    ok: true,
    statusCode: statusCode || 200,
    totalCount,
    pageSize,
    expectedPages,
    items,
  };
}
`;

const INET_AGENT_LOOKUP_PAGE_FUNCTION = /* js */ `
async function pageFunction(context) {
  const ud = context.request.userData || {};
  const statusCode = context.response ? (context.response.statusCode || context.response.status || null) : null;
  let payload = context.json && typeof context.json === 'object' ? context.json : null;
  if (!payload) {
    const raw = Buffer.isBuffer(context.body) ? context.body.toString('utf8') : String(context.body ?? '');
    try { payload = raw ? JSON.parse(raw) : null; } catch {}
  }
  return {
    ids: Array.isArray(ud.ids) ? ud.ids : [],
    ok: Boolean(payload && typeof payload === 'object' && Array.isArray(payload.products)),
    statusCode,
    products: Array.isArray(payload?.products) ? payload.products : [],
    notFound: Array.isArray(payload?.notFound) ? payload.notFound : [],
  };
}
`;

async function fetchInetAgentPagesViaApify({
  planned,
  explicitToken,
  ApifyClientClass = ApifyClient,
  logger = console,
  memoryMbytes = 256,
  timeoutSecs = 240,
}) {
  const startUrls = planned.map((feed) => {
    const endpoint = FEED_ENDPOINTS[feed.id];
    const baseUrl = `${AGENT_BASE}${endpoint.path}`;
    return {
      url: `${baseUrl}?page=1`,
      headers: INET_AGENT_APIFY_HEADERS,
      userData: {
        feed: feed.id,
        page: 1,
        listKey: endpoint.listKey,
        baseUrl,
        headers: INET_AGENT_APIFY_HEADERS,
        maxPages: INET_AGENT_MAX_PAGES,
      },
    };
  });

  return runWithApifyTokenPool({
    envVar: 'APIFY_TOKEN_INET',
    explicitToken,
    logger,
    fn: async (activeToken) => {
      const client = new ApifyClientClass({ token: activeToken });
      const run = await client.actor('apify/cheerio-scraper').call({
        startUrls,
        additionalMimeTypes: ['application/json'],
        pageFunction: INET_AGENT_APIFY_PAGE_FUNCTION,
        proxyConfiguration: { useApifyProxy: true },
        maxRequestsPerCrawl: planned.length * INET_AGENT_MAX_PAGES + 4,
        maxConcurrency: 4,
        maxRequestRetries: 2,
      }, { memory: memoryMbytes, timeout: timeoutSecs });

      let rawItems = [];
      if (run?.defaultDatasetId) {
        const { items } = await client.dataset(run.defaultDatasetId).listItems();
        rawItems = Array.isArray(items) ? items : [];
      }

      const byFeed = new Map(planned.map((f) => [f.id, []]));
      for (const row of rawItems) {
        if (row?.feed && byFeed.has(row.feed)) byFeed.get(row.feed).push(row);
      }

      const pages = planned.map((feed) => {
        const endpoint = FEED_ENDPOINTS[feed.id];
        const rows = (byFeed.get(feed.id) ?? []).sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
        const okRows = rows.filter((r) => r?.ok);
        const page1 = okRows.find((r) => r.page === 1) ?? okRows[0] ?? null;
        const total = page1?.totalCount ?? null;
        const pageSize = page1?.pageSize ?? 10;
        const expectedPages = page1?.expectedPages ?? 1;
        const fetchedPages = okRows.length;
        const firstErr = rows.find((r) => !r?.ok)?.error ?? null;

        const base = {
          feed: feed.id,
          page: 1,
          url: `${AGENT_BASE}${endpoint.path}`,
          loadedUrl: null,
          statusCode: fetchedPages ? 200 : (rows[0]?.statusCode ?? null),
          source: 'agent',
          agentPagesExpected: expectedPages,
          agentPagesFetched: fetchedPages,
        };
        if (!fetchedPages) return { ...base, found: false, error: firstErr || 'Apify returned no Inet agent pages', title: null };

        const products = new Map();
        for (const row of okRows) {
          for (const item of Array.isArray(row.items) ? row.items : []) {
            const compact = mapAgentListItem(item, feed.id);
            if (compact && !products.has(compact.id)) products.set(compact.id, compact);
          }
        }
        const complete = fetchedPages >= expectedPages && !(total > expectedPages * pageSize);
        if (!complete) {
          logger.warn?.(`[inet] ${INET_FEEDS[feed.id].label}: ${fetchedPages}/${expectedPages} agent pages loaded via Apify${firstErr ? ` (${firstErr})` : ''}.`);
        }
        const list = [...products.values()];
        return {
          ...base,
          found: true,
          pageSize: Math.max(total ?? 0, list.length, 1),
          total: complete ? list.length : total,
          products: list,
          ...(complete ? { productIds: list.map((p) => p.id) } : {}),
          templates: [],
          partial: !complete,
          error: complete ? null : firstErr,
        };
      });

      return {
        source: 'agent',
        run: {
          id: run?.id ?? null,
          status: run?.status ?? null,
          usageTotalUsd: Number.isFinite(run?.usageTotalUsd) ? run.usageTotalUsd : null,
          runTimeSecs: run?.stats?.runTimeSecs ?? null,
        },
        pages,
        urls: pages.reduce((sum, page) => sum + (page.agentPagesFetched ?? 0), 0),
      };
    },
  });
}

async function lookupInetAgentProductsViaApify({
  unique,
  explicitToken,
  ApifyClientClass = ApifyClient,
  logger = console,
}) {
  const products = new Map();
  const notFound = new Set();
  const failed = new Set();
  const batches = [];
  for (let i = 0; i < unique.length; i += INET_AGENT_LOOKUP_BATCH) {
    batches.push(unique.slice(i, i + INET_AGENT_LOOKUP_BATCH));
  }
  const startUrls = batches.map((batch) => ({
    url: `${AGENT_BASE}/products/lookup?ids=${batch.map(encodeURIComponent).join(',')}`,
    headers: INET_AGENT_APIFY_HEADERS,
    userData: { ids: batch },
  }));

  try {
    await runWithApifyTokenPool({
      envVar: 'APIFY_TOKEN_INET',
      explicitToken,
      logger,
      fn: async (activeToken) => {
        const client = new ApifyClientClass({ token: activeToken });
        const run = await client.actor('apify/cheerio-scraper').call({
          startUrls,
          additionalMimeTypes: ['application/json'],
          pageFunction: INET_AGENT_LOOKUP_PAGE_FUNCTION,
          proxyConfiguration: { useApifyProxy: true },
          maxRequestsPerCrawl: startUrls.length + 2,
          maxConcurrency: 4,
          maxRequestRetries: 1,
        }, { memory: 256, timeout: 120 });
        if (run?.defaultDatasetId) {
          const { items } = await client.dataset(run.defaultDatasetId).listItems();
          for (const row of Array.isArray(items) ? items : []) {
            if (!row?.ok) {
              for (const id of row?.ids ?? []) failed.add(String(id));
              continue;
            }
            for (const detail of row.products ?? []) {
              if (detail?.productId != null) products.set(String(detail.productId), detail);
            }
            for (const id of row.notFound ?? []) notFound.add(String(id));
            for (const id of row.ids ?? []) {
              const sid = String(id);
              if (!products.has(sid) && !notFound.has(sid)) notFound.add(sid);
            }
          }
        }
      },
    });
  } catch (error) {
    logger.warn?.(`[inet] Apify product lookup failed: ${error.message}`);
    for (const id of unique) {
      if (!products.has(id) && !notFound.has(id)) failed.add(id);
    }
  }
  return { products, notFound, failed };
}

/**
 * Fetch both feeds from the agent API. Uses the configured watcher proxy first
 * at $0; falls back to Apify's cheerio-scraper when no proxy is configured or
 * the proxy fails to return any feed and an Apify token is available.
 * Never contacts inet.se from the Pi's home IP.
 */
export async function fetchInetAgentPages({
  feeds,
  proxyUrl = resolveWatcherProxyUrl('INET'),
  proxyFetch = fetchViaWatcherProxy,
  token,
  ApifyClientClass = ApifyClient,
  logger = console,
  gapMs = INET_AGENT_REQUEST_GAP_MS,
  sleep = sleepFor,
} = {}) {
  const planned = (Array.isArray(feeds) ? feeds : []).filter((feed) => FEED_ENDPOINTS[feed?.id]);
  if (!planned.length) throw new Error('No Inet feeds enabled.');

  const cleanProxy = String(proxyUrl ?? '').trim();
  const hasExplicitToken = token !== undefined;
  const fallbackToken = hasExplicitToken ? String(token ?? '').trim() : resolvePrimaryApifyToken('APIFY_TOKEN_INET');

  if (cleanProxy) {
    const startedAtMs = Date.now();
    const pages = [];
    for (const [index, feed] of planned.entries()) {
      if (index > 0) await sleep(gapMs);
      pages.push(await sweepFeed(feed.id, { proxyUrl: cleanProxy, proxyFetch, logger, gapMs, sleep }));
    }
    const proxyResult = {
      source: 'agent',
      run: {
        id: null,
        status: 'PROXY',
        usageTotalUsd: 0,
        runTimeSecs: Math.round((Date.now() - startedAtMs) / 100) / 10,
      },
      pages,
      urls: pages.reduce((sum, page) => sum + (page.agentPagesFetched ?? 0), 0),
    };
    if (pages.some((p) => p?.found) || !fallbackToken) {
      return proxyResult;
    }
    logger.warn?.('[inet] Proxy returned no usable agent pages; falling back to Apify.');
  } else if (!fallbackToken) {
    requireProxy(cleanProxy);
  }

  return fetchInetAgentPagesViaApify({
    planned,
    explicitToken: hasExplicitToken ? fallbackToken : null,
    ApifyClientClass,
    logger,
  });
}

/**
 * Product details (with specifications) for `ids`, in batches of 10.
 * Returns `{ products: Map<id, detail>, notFound: Set<id>, failed: Set<id> }`;
 * ids in `failed` were not answered (error or 429) and can be retried later.
 */
export async function lookupInetAgentProducts(ids, {
  proxyUrl = resolveWatcherProxyUrl('INET'),
  proxyFetch = fetchViaWatcherProxy,
  allowApifyFallback = false,
  token,
  ApifyClientClass = ApifyClient,
  logger = console,
  gapMs = INET_AGENT_REQUEST_GAP_MS,
  sleep = sleepFor,
} = {}) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  const products = new Map();
  const notFound = new Set();
  const failed = new Set();
  if (!unique.length) return { products, notFound, failed };

  const cleanProxy = String(proxyUrl ?? '').trim();
  const hasExplicitToken = token !== undefined;
  const fallbackToken = hasExplicitToken ? String(token ?? '').trim() : resolvePrimaryApifyToken('APIFY_TOKEN_INET');

  if (!cleanProxy) {
    if (allowApifyFallback && fallbackToken) {
      return lookupInetAgentProductsViaApify({
        unique,
        explicitToken: hasExplicitToken ? fallbackToken : null,
        ApifyClientClass,
        logger,
      });
    }
    requireProxy(cleanProxy);
  }

  for (let i = 0; i < unique.length; i += INET_AGENT_LOOKUP_BATCH) {
    const batch = unique.slice(i, i + INET_AGENT_LOOKUP_BATCH);
    if (i > 0) await sleep(gapMs);
    const url = `${AGENT_BASE}/products/lookup?ids=${batch.map(encodeURIComponent).join(',')}`;
    try {
      const body = await getJson(url, { proxyUrl: cleanProxy, proxyFetch, logger });
      for (const detail of Array.isArray(body?.products) ? body.products : []) {
        if (detail?.productId != null) products.set(String(detail.productId), detail);
      }
      for (const id of Array.isArray(body?.notFound) ? body.notFound : []) notFound.add(String(id));
      for (const id of batch) if (!products.has(id) && !notFound.has(id)) notFound.add(id);
    } catch (error) {
      logger.warn?.(`[inet] Product lookup failed: ${error.message}`);
      if (i === 0 && allowApifyFallback && fallbackToken) {
        logger.warn?.('[inet] Falling back to Apify for product lookup.');
        return lookupInetAgentProductsViaApify({
          unique,
          explicitToken: hasExplicitToken ? fallbackToken : null,
          ApifyClientClass,
          logger,
        });
      }
      for (const id of unique.slice(i)) failed.add(id);
      break;
    }
  }
  return { products, notFound, failed };
}
