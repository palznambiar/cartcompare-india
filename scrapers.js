/**
 * TinyFish (TinyAgent) & Firecrawl v2 scraping adapters for CartCompare India.
 *
 * Uses zero external dependencies (Node.js 18+ global fetch).
 *
 * Environment variables:
 *   TINYFISH_API_KEY   — Enables TinyFish TinyAgent (https://agent.tinyfish.ai/v1/automation/run-batch)
 *   FIRECRAWL_API_KEY  — Enables Firecrawl v2 Scrape (https://api.firecrawl.dev/v2/scrape)
 *   LIVE_API_PROVIDER  — "auto" | "tinyfish" | "firecrawl" | "demo" (default: "auto")
 *   SCRAPE_CACHE_TTL_MS — Cache duration in ms (default: 15 minutes)
 */

const TINYFISH_BASE = 'https://agent.tinyfish.ai';
const FIRECRAWL_SCRAPE_URL = 'https://api.firecrawl.dev/v2/scrape';
const CACHE_TTL_MS = Number(process.env.SCRAPE_CACHE_TTL_MS || 15 * 60 * 1000);
const MAX_ITEMS_PER_LIVE_CALL = Number(process.env.MAX_LIVE_ITEMS || 10);

const quoteCache = new Map();

function cacheKey(provider, pincode, platformId, itemName) {
  return `${provider}:${pincode}:${platformId}:${String(itemName || '').toLowerCase().trim()}`;
}

function getCached(key) {
  const entry = quoteCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    quoteCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  quoteCache.set(key, { ts: Date.now(), value });
}

function getTinyFishKey() {
  return String(
    process.env.TINYFISH_API_KEY_RAW ||
    process.env.TINYFISH_API_KEY_V2 ||
    process.env.TINYFISH_API_KEY ||
    ''
  ).trim();
}

function resolveProvider(requested) {
  const pref = String(requested || process.env.LIVE_API_PROVIDER || 'auto').toLowerCase();
  const hasTiny = Boolean(getTinyFishKey());
  const hasFire = Boolean(process.env.FIRECRAWL_API_KEY);

  if (pref === 'demo') return { active: 'demo', reason: 'Demo mode selected.' };
  if (pref === 'tinyfetch') {
    if (!hasTiny) return { active: 'demo', missingKey: 'TINYFISH_API_KEY_RAW', reason: 'TINYFISH_API_KEY is not configured.' };
    return { active: 'tinyfetch' };
  }
  if (pref === 'tinyfish') {
    if (!hasTiny) return { active: 'demo', missingKey: 'TINYFISH_API_KEY_RAW', reason: 'TINYFISH_API_KEY is not configured.' };
    return { active: 'tinyfish' };
  }
  if (pref === 'firecrawl') {
    if (!hasFire) return { active: 'demo', missingKey: 'FIRECRAWL_API_KEY', reason: 'FIRECRAWL_API_KEY is not configured.' };
    return { active: 'firecrawl' };
  }
  // auto
  if (hasTiny) return { active: 'tinyfetch' };
  if (hasFire) return { active: 'firecrawl' };
  return { active: 'demo', reason: 'Neither TINYFISH_API_KEY nor FIRECRAWL_API_KEY is set.' };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizePriceNumber(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.round(val);
  const cleaned = String(val).replace(/,/g, '');
  const m = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
  if (!m) return null;
  const n = Math.round(Number(m[1]));
  return n > 0 ? n : null;
}

/**
 * TinyFish TinyAgent adapter.
 *
 * Uses POST /v1/automation/run-batch to launch one goal-driven browser agent per
 * platform (up to 5 parallel runs), instructing it to set the delivery pincode,
 * look up each shopping item, and return a JSON array of prices and stock status.
 */
function buildTinyFishGoal(platform, pincode, items) {
  const listStr = items.map((it, i) => `${i + 1}. "${it.name}" (${it.unit || 'standard pack'})`).join('\n');
  return [
    `Set the delivery location / pincode to ${pincode}, India if prompted.`,
    `Search for each of the following grocery items on ${platform.name} and record the best matching product's selling price in INR, MRP in INR, and whether it is in stock:`,
    listStr,
    `Return ONLY valid JSON matching this exact structure:`,
    `{"items":[{"query":"exact item name from list","matched_title":"product title","price":123,"mrp":150,"in_stock":true}]}`
  ].join('\n');
}

function parseTinyFishResult(rawResult, requestedItems) {
  let obj = rawResult;
  if (typeof rawResult === 'string') {
    const fenced = rawResult.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonStr = fenced ? fenced[1] : rawResult;
    const braceStart = jsonStr.indexOf('{');
    const braceEnd = jsonStr.lastIndexOf('}');
    if (braceStart >= 0 && braceEnd > braceStart) {
      obj = JSON.parse(jsonStr.slice(braceStart, braceEnd + 1));
    } else {
      throw new Error('TinyFish returned non-JSON result');
    }
  }
  const rows = Array.isArray(obj?.items) ? obj.items : (Array.isArray(obj?.products) ? obj.products : []);
  return requestedItems.map((reqItem) => {
    const target = reqItem.name.toLowerCase();
    const match = rows.find((r) => {
      const q = String(r.query || r.name || r.matched_title || '').toLowerCase();
      return q === target || q.includes(target) || target.includes(q);
    });
    if (!match) return { id: reqItem.id, price: null, mrp: null, inStock: false, title: null };
    const price = normalizePriceNumber(match.price ?? match.selling_price ?? match.sellingPrice);
    const mrp = normalizePriceNumber(match.mrp ?? match.original_price ?? price);
    const inStock = match.in_stock !== false && match.inStock !== false && price !== null;
    return {
      id: reqItem.id,
      price: inStock ? price : null,
      mrp,
      inStock,
      title: match.matched_title || match.title || null
    };
  });
}

async function pollTinyFishRun(runId, apiKey, fetchImpl, timeoutMs = 110000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetchImpl(`${TINYFISH_BASE}/v1/runs/${encodeURIComponent(runId)}`, {
      headers: { 'X-API-Key': apiKey },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`TinyFish poll HTTP ${res.status}`);
    const data = await res.json();
    const status = String(data.status || '').toUpperCase();
    if (status === 'COMPLETED') return data.result;
    if (status === 'FAILED' || status === 'CANCELLED') {
      throw new Error(data.error?.message || `TinyFish run ${status}`);
    }
    await sleep(2500);
  }
  // Best-effort cancel on timeout
  fetchImpl(`${TINYFISH_BASE}/v1/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    headers: { 'X-API-Key': apiKey }
  }).catch(() => {});
  throw new Error('TinyFish run timed out');
}

async function scrapeWithTinyFish({ pincode, platforms, items, fetchImpl = fetch, apiKey = getTinyFishKey() }) {
  const limitedItems = items.slice(0, MAX_ITEMS_PER_LIVE_CALL);
  const warnings = [];
  if (items.length > MAX_ITEMS_PER_LIVE_CALL) {
    warnings.push(`Live scrape capped at ${MAX_ITEMS_PER_LIVE_CALL} items per request to control latency and cost.`);
  }

  // Per-platform cache check
  const resultsByPlatform = {};
  const runsMeta = [];
  const platformsToRun = [];

  for (const p of platforms) {
    const missing = [];
    resultsByPlatform[p.id] = new Map();
    for (const it of limitedItems) {
      const cached = getCached(cacheKey('tinyfish', pincode, p.id, it.name));
      if (cached) resultsByPlatform[p.id].set(it.id, cached);
      else missing.push(it);
    }
    if (missing.length > 0) platformsToRun.push({ platform: p, items: missing });
  }

  if (platformsToRun.length > 0) {
    const payload = {
      runs: platformsToRun.map(({ platform, items: pItems }) => ({
        url: `${platform.searchUrl}${encodeURIComponent(pItems[0].name)}`,
        goal: buildTinyFishGoal(platform, pincode, pItems),
        agent_config: {
          max_duration_seconds: 300
        }
      }))
    };

    const batchRes = await fetchImpl(`${TINYFISH_BASE}/v1/automation/run-batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000)
    });

    if (!batchRes.ok) {
      const txt = await batchRes.text().catch(() => '');
      throw new Error(`TinyFish batch HTTP ${batchRes.status}${txt ? ': ' + txt.slice(0, 160) : ''}`);
    }

    const batchData = await batchRes.json();
    const runIds = Array.isArray(batchData.run_ids) ? batchData.run_ids : [];
    if (runIds.length !== platformsToRun.length) {
      throw new Error(`TinyFish returned ${runIds.length} run_ids for ${platformsToRun.length} platforms`);
    }

    await Promise.all(platformsToRun.map(async ({ platform, items: pItems }, idx) => {
      const runId = runIds[idx];
      runsMeta.push({ platformId: platform.id, runId });
      try {
        const raw = await pollTinyFishRun(runId, apiKey, fetchImpl);
        const parsed = parseTinyFishResult(raw, pItems);
        for (const row of parsed) {
          const val = {
            price: row.price,
            mrp: row.mrp,
            inStock: row.inStock,
            title: row.title,
            source: 'tinyfish'
          };
          resultsByPlatform[platform.id].set(row.id, val);
          setCached(cacheKey('tinyfish', pincode, platform.id, pItems.find((x) => x.id === row.id)?.name), val);
        }
      } catch (err) {
        warnings.push(`${platform.shortName}: ${err.message}`);
      }
    }));
  }

  return {
    provider: 'tinyfish',
    warnings,
    runs: runsMeta,
    quotesByItem: limitedItems.map((it) => {
      const quotes = {};
      for (const p of platforms) {
        const q = resultsByPlatform[p.id]?.get(it.id);
        quotes[p.id] = q || { price: null, inStock: false, source: 'tinyfish' };
      }
      return { id: it.id, quotes };
    })
  };
}

/**
 * Firecrawl v2 Scrape adapter.
 *
 * Calls POST https://api.firecrawl.dev/v2/scrape with Indian geolocation
 * (`location: { country: "IN", languages: ["en-IN"] }`) and structured JSON
 * extraction to pull price, MRP, and stock status from each search URL.
 */
const FIRECRAWL_SCHEMA = {
  type: 'object',
  properties: {
    products: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          price: { type: 'number', description: 'Current selling price in INR' },
          mrp: { type: 'number', description: 'Maximum retail price in INR' },
          in_stock: { type: 'boolean' }
        },
        required: ['title', 'price']
      }
    }
  },
  required: ['products']
};

function pickBestFirecrawlProduct(products, item) {
  if (!Array.isArray(products) || products.length === 0) return null;
  const tokens = item.name.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  let best = null;
  let bestScore = -1;
  for (const prod of products) {
    const title = String(prod.title || '').toLowerCase();
    const score = tokens.reduce((acc, tk) => acc + (title.includes(tk) ? 1 : 0), 0);
    if (score > bestScore && normalizePriceNumber(prod.price)) {
      bestScore = score;
      best = prod;
    }
  }
  return best || products.find((p) => normalizePriceNumber(p.price)) || null;
}

async function scrapeFirecrawlSingle(platform, item, pincode, apiKey, fetchImpl) {
  const url = `${platform.searchUrl}${encodeURIComponent(item.name)}`;
  const body = {
    url,
    onlyMainContent: true,
    maxAge: CACHE_TTL_MS,
    location: { country: 'IN', languages: ['en-IN'] },
    formats: [
      {
        type: 'json',
        schema: FIRECRAWL_SCHEMA,
        prompt: `Extract grocery search results matching "${item.name}" (${item.unit || ''}) near Indian pincode ${pincode}. Return selling price in INR, MRP in INR, title, and in_stock boolean.`
      }
    ]
  };

  const res = await fetchImpl(FIRECRAWL_SCRAPE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000)
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Firecrawl HTTP ${res.status}${txt ? ': ' + txt.slice(0, 120) : ''}`);
  }
  const data = await res.json();
  if (!data.success) throw new Error(data.error || 'Firecrawl scrape failed');

  const products = data.data?.json?.products || [];
  const chosen = pickBestFirecrawlProduct(products, item);
  if (!chosen) return { price: null, mrp: null, inStock: false, title: null, source: 'firecrawl' };

  const price = normalizePriceNumber(chosen.price);
  const mrp = normalizePriceNumber(chosen.mrp ?? price);
  const inStock = chosen.in_stock !== false && price !== null;
  return { price: inStock ? price : null, mrp, inStock, title: chosen.title || null, source: 'firecrawl' };
}

async function scrapeWithFirecrawl({ pincode, platforms, items, fetchImpl = fetch, apiKey = process.env.FIRECRAWL_API_KEY }) {
  const limitedItems = items.slice(0, MAX_ITEMS_PER_LIVE_CALL);
  const warnings = [];
  if (items.length > MAX_ITEMS_PER_LIVE_CALL) {
    warnings.push(`Live scrape capped at ${MAX_ITEMS_PER_LIVE_CALL} items per request to control latency and credits.`);
  }

  // Run with modest concurrency (5) to avoid rate limits
  const tasks = [];
  const results = new Map(); // `${itemId}:${platformId}` -> quote

  for (const item of limitedItems) {
    for (const platform of platforms) {
      const ck = cacheKey('firecrawl', pincode, platform.id, item.name);
      const cached = getCached(ck);
      if (cached) {
        results.set(`${item.id}:${platform.id}`, cached);
      } else {
        tasks.push({ item, platform, ck });
      }
    }
  }

  const concurrency = 5;
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    await Promise.all(batch.map(async ({ item, platform, ck }) => {
      try {
        const quote = await scrapeFirecrawlSingle(platform, item, pincode, apiKey, fetchImpl);
        results.set(`${item.id}:${platform.id}`, quote);
        if (quote.inStock) setCached(ck, quote);
      } catch (err) {
        warnings.push(`${platform.shortName} · ${item.name}: ${err.message}`);
        results.set(`${item.id}:${platform.id}`, { price: null, inStock: false, source: 'firecrawl', error: err.message });
      }
    }));
  }

  return {
    provider: 'firecrawl',
    warnings,
    quotesByItem: limitedItems.map((it) => {
      const quotes = {};
      for (const p of platforms) {
        quotes[p.id] = results.get(`${it.id}:${p.id}`) || { price: null, inStock: false, source: 'firecrawl' };
      }
      return { id: it.id, quotes };
    })
  };
}

/**
 * TinyFish Fetch adapter (free, 150 req/min, fast ~3-8s).
 *
 * Parses structured product cards directly from rendered search-page text
 * (works cleanly for Blinkit; gracefully reports stores whose storefronts
 * return empty/loading shells without setting a location cookie).
 */
const TINYFISH_FETCH_URL = 'https://api.fetch.tinyfish.ai';

function normalizeUnit(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/\bltr\b|\bliter\b|\blitre\b/g, 'l')
    .replace(/\bgm\b|\bgms\b|\bgrams\b/g, 'g')
    .replace(/\bkgs\b/g, 'kg')
    .replace(/\s+/g, '');
}

function parseTinyFetchProducts(text) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const products = [];
  for (let i = 0; i < lines.length; i++) {
    // Pattern: Title / Unit / ₹Price [ / ₹MRP ] / ADD
    const priceMatch = lines[i].match(/^₹\s*([\d,]+(?:\.\d{1,2})?)$/);
    if (!priceMatch) continue;
    const price = normalizePriceNumber(priceMatch[1]);
    if (!price) continue;

    // Look ahead for optional MRP line before ADD
    let mrp = price;
    if (i + 1 < lines.length) {
      const nextP = lines[i + 1].match(/^₹\s*([\d,]+(?:\.\d{1,2})?)$/);
      if (nextP) {
        const mrpVal = normalizePriceNumber(nextP[1]);
        if (mrpVal && mrpVal >= price) mrp = mrpVal;
      }
    }
    // Look behind 1-2 lines for unit & title (skip "₹" lines already part of previous MRP)
    const prev1 = lines[i - 1] || '';
    const prev2 = lines[i - 2] || '';
    if (prev1.startsWith('₹')) continue;
    const looksLikeUnit = /\d+\s*(ml|l|ltr|g|gm|kg|pcs?|pack|pk|units?)/i.test(prev1);
    const title = looksLikeUnit ? prev2 : prev1;
    const unit = looksLikeUnit ? prev1 : '';
    if (!title || title.length < 3 || /^ADD$/i.test(title) || /mins?$/i.test(title)) continue;
    products.push({ title, unit, price, mrp, inStock: true });
  }
  return products;
}

function pickBestTinyFetchProduct(products, item) {
  if (!products.length) return null;
  const targetTokens = item.name.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  const targetUnit = normalizeUnit(item.unit);
  let best = null;
  let bestScore = -1;
  for (const prod of products) {
    const titleLower = prod.title.toLowerCase();
    let score = targetTokens.reduce((acc, tk) => acc + (titleLower.includes(tk) ? 2 : 0), 0);
    const prodUnit = normalizeUnit(prod.unit);
    if (targetUnit && prodUnit === targetUnit) score += 5;
    else if (targetUnit && prodUnit && prodUnit.includes(targetUnit)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = prod;
    }
  }
  return bestScore > 0 ? best : products[0];
}

async function scrapeWithTinyFetch({ pincode, platforms, items, fetchImpl = fetch, apiKey = getTinyFishKey() }) {
  const limitedItems = items.slice(0, MAX_ITEMS_PER_LIVE_CALL);
  const warnings = [];
  if (items.length > MAX_ITEMS_PER_LIVE_CALL) {
    warnings.push(`Live fetch capped at ${MAX_ITEMS_PER_LIVE_CALL} items per request.`);
  }

  const results = new Map();
  const tasks = [];
  for (const item of limitedItems) {
    for (const platform of platforms) {
      const ck = cacheKey('tinyfetch', pincode, platform.id, item.name);
      const cached = getCached(ck);
      if (cached) results.set(`${item.id}:${platform.id}`, cached);
      else tasks.push({ item, platform, ck });
    }
  }

  // Batch URLs per item (all missing platforms in a single TinyFetch call per item)
  const byItem = new Map();
  for (const t of tasks) {
    if (!byItem.has(t.item.id)) byItem.set(t.item.id, []);
    byItem.get(t.item.id).push(t);
  }

  const emptyPlatforms = new Set();

  await Promise.all([...byItem.values()].map(async (itemTasks) => {
    const urls = itemTasks.map((t) => `${t.platform.searchUrl}${encodeURIComponent(t.item.name)}`);
    try {
      const res = await fetchImpl(TINYFISH_FETCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': apiKey
        },
        body: JSON.stringify({ urls }),
        signal: AbortSignal.timeout(25000)
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`TinyFetch HTTP ${res.status}${txt ? ': ' + txt.slice(0, 120) : ''}`);
      }
      const data = await res.json();
      const resList = Array.isArray(data.results) ? data.results : [];

      for (const t of itemTasks) {
        const expectedUrl = `${t.platform.searchUrl}${encodeURIComponent(t.item.name)}`;
        const host = new URL(expectedUrl).hostname.replace(/^www\./, '');
        const matchRes = resList.find((r) => r.url === expectedUrl || String(r.url || '').includes(host));
        const products = parseTinyFetchProducts(matchRes?.text || '');
        const best = pickBestTinyFetchProduct(products, t.item);
        if (best) {
          const val = {
            price: best.price,
            mrp: best.mrp,
            inStock: true,
            title: best.title,
            source: 'tinyfetch'
          };
          results.set(`${t.item.id}:${t.platform.id}`, val);
          setCached(t.ck, val);
        } else {
          emptyPlatforms.add(t.platform.shortName);
          results.set(`${t.item.id}:${t.platform.id}`, { price: null, inStock: false, source: 'tinyfetch' });
        }
      }
    } catch (err) {
      warnings.push(`${itemTasks[0].item.name}: ${err.message}`);
    }
  }));

  if (emptyPlatforms.size > 0) {
    warnings.push(`No readable search prices via TinyFetch from: ${[...emptyPlatforms].join(', ')} (try TinyFish Agent or click cells to enter manually).`);
  }

  return {
    provider: 'tinyfetch',
    warnings,
    quotesByItem: limitedItems.map((it) => {
      const quotes = {};
      for (const p of platforms) {
        quotes[p.id] = results.get(`${it.id}:${p.id}`) || { price: null, inStock: false, source: 'tinyfetch' };
      }
      return { id: it.id, quotes };
    })
  };
}

module.exports = {
  resolveProvider,
  scrapeWithTinyFetch,
  scrapeWithTinyFish,
  scrapeWithFirecrawl,
  parseTinyFetchProducts,
  parseTinyFishResult,
  pickBestFirecrawlProduct,
  normalizePriceNumber
};
