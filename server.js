/**
 * CartCompare India — Zero-dependency Node.js server
 *
 * Serves the static frontend from ./public and exposes:
 *   GET  /api/health
 *   GET  /api/pincode/:pincode
 *   POST /api/compare
 *
 * Live API Adapter:
 *   Zepto, Swiggy Instamart, BigBasket, JioMart, and Blinkit do not provide free
 *   public APIs. Out of the box, this server runs in "demo" mode using deterministic,
 *   pincode-adjusted reference prices so you can test the full comparison and
 *   split-cart optimizer immediately.
 *
 *   To connect a live third-party provider (e.g. QuickCommerceAPI, Apify, DataBlue,
 *   or your own licensed feed), set LIVE_API_PROVIDER=custom, LIVE_API_URL, and
 *   LIVE_API_KEY in your environment.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

function loadDotEnv(filePath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx === -1) continue;
    const key = stripped.slice(0, eqIdx).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let val = stripped.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadDotEnv();

const {
  resolveProvider,
  scrapeWithTinyFetch,
  scrapeWithTinyFish,
  scrapeWithFirecrawl
} = require('./scrapers');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(__dirname, 'public');
const LIVE_API_PROVIDER = (process.env.LIVE_API_PROVIDER || 'auto').toLowerCase();
const LIVE_API_URL = process.env.LIVE_API_URL || '';
const LIVE_API_KEY = process.env.LIVE_API_KEY || '';

const PLATFORMS = [
  {
    id: 'zepto',
    name: 'Zepto',
    shortName: 'Zepto',
    baseDeliveryFee: 25,
    freeDeliveryMin: 199,
    handlingFee: 9,
    smallCartFee: 15,
    smallCartThreshold: 99,
    baseEta: '9 min',
    searchUrl: 'https://www.zeptonow.com/search?query=',
    accent: '#9B2CFF'
  },
  {
    id: 'instamart',
    name: 'Swiggy Instamart',
    shortName: 'Instamart',
    baseDeliveryFee: 25,
    freeDeliveryMin: 199,
    handlingFee: 10,
    smallCartFee: 15,
    smallCartThreshold: 99,
    baseEta: '11 min',
    searchUrl: 'https://www.swiggy.com/instamart/search?query=',
    accent: '#FC8019'
  },
  {
    id: 'bigbasket',
    name: 'BigBasket',
    shortName: 'BigBasket',
    baseDeliveryFee: 30,
    freeDeliveryMin: 500,
    handlingFee: 5,
    smallCartFee: 0,
    smallCartThreshold: 0,
    baseEta: '25 min',
    searchUrl: 'https://www.bigbasket.com/ps/?q=',
    accent: '#689F38'
  },
  {
    id: 'jiomart',
    name: 'JioMart',
    shortName: 'JioMart',
    baseDeliveryFee: 20,
    freeDeliveryMin: 249,
    handlingFee: 0,
    smallCartFee: 0,
    smallCartThreshold: 0,
    baseEta: '35 min',
    searchUrl: 'https://www.jiomart.com/search/',
    accent: '#0078AD'
  },
  {
    id: 'blinkit',
    name: 'Blinkit',
    shortName: 'Blinkit',
    baseDeliveryFee: 25,
    freeDeliveryMin: 199,
    handlingFee: 9,
    smallCartFee: 15,
    smallCartThreshold: 99,
    baseEta: '10 min',
    searchUrl: 'https://blinkit.com/s/?q=',
    accent: '#C99600'
  }
];

const REGION_BY_PREFIX = {
  '11': { city: 'New Delhi / NCR', tier: 'metro', mult: 1.00, etaShift: 0 },
  '12': { city: 'Gurugram / Haryana', tier: 'metro', mult: 1.01, etaShift: 1 },
  '14': { city: 'Punjab', tier: 'tier2', mult: 0.99, etaShift: 4 },
  '20': { city: 'Noida / Western UP', tier: 'metro', mult: 0.99, etaShift: 1 },
  '22': { city: 'Lucknow / UP', tier: 'tier2', mult: 0.97, etaShift: 5 },
  '30': { city: 'Jaipur / Rajasthan', tier: 'tier2', mult: 0.98, etaShift: 4 },
  '38': { city: 'Ahmedabad / Gujarat', tier: 'metro', mult: 0.97, etaShift: 2 },
  '39': { city: 'Surat / Vadodara', tier: 'tier2', mult: 0.97, etaShift: 4 },
  '40': { city: 'Mumbai / MMR', tier: 'metro', mult: 1.03, etaShift: 0 },
  '41': { city: 'Pune / Maharashtra', tier: 'metro', mult: 1.00, etaShift: 1 },
  '44': { city: 'Nagpur / Vidarbha', tier: 'tier2', mult: 0.96, etaShift: 5 },
  '45': { city: 'Indore / MP', tier: 'tier2', mult: 0.96, etaShift: 4 },
  '50': { city: 'Hyderabad / Telangana', tier: 'metro', mult: 0.99, etaShift: 0 },
  '53': { city: 'Visakhapatnam / AP', tier: 'tier2', mult: 0.98, etaShift: 5 },
  '56': { city: 'Bengaluru / Karnataka', tier: 'metro', mult: 1.02, etaShift: 0 },
  '60': { city: 'Chennai / Tamil Nadu', tier: 'metro', mult: 0.99, etaShift: 1 },
  '64': { city: 'Coimbatore / TN', tier: 'tier2', mult: 0.97, etaShift: 4 },
  '68': { city: 'Kochi / Kerala', tier: 'tier2', mult: 1.01, etaShift: 4 },
  '70': { city: 'Kolkata / West Bengal', tier: 'metro', mult: 0.98, etaShift: 1 },
  '75': { city: 'Bhubaneswar / Odisha', tier: 'tier2', mult: 0.97, etaShift: 6 },
  '80': { city: 'Patna / Bihar', tier: 'tier2', mult: 0.96, etaShift: 7 }
};

const EXACT_PINCODES = {
  '560034': { area: 'Koramangala', city: 'Bengaluru', state: 'Karnataka' },
  '560001': { area: 'MG Road', city: 'Bengaluru', state: 'Karnataka' },
  '560038': { area: 'Indiranagar', city: 'Bengaluru', state: 'Karnataka' },
  '560066': { area: 'Whitefield', city: 'Bengaluru', state: 'Karnataka' },
  '400001': { area: 'Fort', city: 'Mumbai', state: 'Maharashtra' },
  '400050': { area: 'Bandra West', city: 'Mumbai', state: 'Maharashtra' },
  '400076': { area: 'Powai', city: 'Mumbai', state: 'Maharashtra' },
  '110001': { area: 'Connaught Place', city: 'New Delhi', state: 'Delhi' },
  '110017': { area: 'Saket / Malviya Nagar', city: 'New Delhi', state: 'Delhi' },
  '122001': { area: 'Old Gurugram', city: 'Gurugram', state: 'Haryana' },
  '201301': { area: 'Sector 18 / 62', city: 'Noida', state: 'Uttar Pradesh' },
  '500081': { area: 'HITEC City / Madhapur', city: 'Hyderabad', state: 'Telangana' },
  '500034': { area: 'Banjara Hills', city: 'Hyderabad', state: 'Telangana' },
  '600001': { area: 'Parrys / George Town', city: 'Chennai', state: 'Tamil Nadu' },
  '600020': { area: 'Adyar', city: 'Chennai', state: 'Tamil Nadu' },
  '411001': { area: 'Camp / Koregaon Park', city: 'Pune', state: 'Maharashtra' },
  '411057': { area: 'Hinjawadi', city: 'Pune', state: 'Maharashtra' },
  '700001': { area: 'BBD Bagh', city: 'Kolkata', state: 'West Bengal' },
  '380009': { area: 'Navrangpura', city: 'Ahmedabad', state: 'Gujarat' }
};

function isValidPincode(pin) {
  return /^[1-9]\d{5}$/.test(String(pin || '').trim());
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

function resolvePincode(pincode) {
  const pin = String(pincode || '').trim();
  if (!isValidPincode(pin)) return null;
  const prefix = pin.slice(0, 2);
  const region = REGION_BY_PREFIX[prefix] || {
    city: `India Zone ${pin[0]}`,
    tier: 'tier2',
    mult: 0.99,
    etaShift: 5
  };
  const exact = EXACT_PINCODES[pin];
  const serviceability = PLATFORMS.map((p) => {
    const h = hashString(`${pin}:${p.id}`);
    const baseMin = parseInt(p.baseEta, 10);
    const jitter = (h % 5) - 1;
    const isTier2Slower = region.tier === 'tier2' && ['zepto', 'instamart', 'blinkit'].includes(p.id);
    const available = isTier2Slower ? (h % 10 !== 0) : true;
    const etaMinutes = Math.max(7, baseMin + region.etaShift + jitter + (isTier2Slower ? 4 : 0));
    return {
      platformId: p.id,
      available,
      etaMinutes: available ? etaMinutes : null,
      etaLabel: available ? `${etaMinutes} min` : 'Not served',
      darkStoreCode: available ? `${p.id.slice(0, 2).toUpperCase()}-${pin.slice(2)}` : null
    };
  });
  return {
    pincode: pin,
    area: exact ? exact.area : `PIN ${pin}`,
    city: exact ? exact.city : region.city,
    state: exact ? exact.state : '',
    tier: region.tier,
    priceMultiplier: region.mult,
    serviceability
  };
}

function buildDemoQuotes(pincodeInfo, items) {
  const pin = pincodeInfo.pincode;
  const serviceMap = new Map(pincodeInfo.serviceability.map((s) => [s.platformId, s]));

  // Platform typical pricing bias (realistic Indian market tendencies)
  const platformBias = {
    zepto: 0.96,
    instamart: 0.97,
    bigbasket: 0.92,
    jiomart: 0.90,
    blinkit: 0.96
  };

  return items.map((item) => {
    const mrp = Math.max(10, Number(item.mrp) || 100);
    const quotes = {};
    for (const p of PLATFORMS) {
      const svc = serviceMap.get(p.id);
      if (!svc || !svc.available) {
        quotes[p.id] = { price: null, inStock: false, source: 'demo' };
        continue;
      }
      const h = hashString(`${pin}:${item.id || item.name}:${p.id}`);
      const spread = ((h % 13) - 6) / 100; // -6% to +6%
      const oosRoll = h % 29;
      const inStock = oosRoll !== 0; // ~3.4% out of stock chance for realism
      if (!inStock) {
        quotes[p.id] = { price: null, inStock: false, source: 'demo' };
        continue;
      }
      const raw = mrp * platformBias[p.id] * pincodeInfo.priceMultiplier * (1 + spread);
      const clamped = Math.max(Math.round(mrp * 0.72), Math.min(mrp, Math.round(raw)));
      quotes[p.id] = { price: clamped, inStock: true, source: 'demo' };
    }
    return {
      ...item,
      mrp,
      quotes
    };
  });
}

async function fetchLiveQuotes(pincodeInfo, items, requestedProvider) {
  const pref = String(requestedProvider || LIVE_API_PROVIDER || 'auto').toLowerCase();
  const demoItems = buildDemoQuotes(pincodeInfo, items);

  if (pref === 'custom' && LIVE_API_URL) {
    try {
      const response = await fetch(LIVE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(LIVE_API_KEY ? { Authorization: `Bearer ${LIVE_API_KEY}` } : {})
        },
        body: JSON.stringify({
          pincode: pincodeInfo.pincode,
          platforms: PLATFORMS.map((p) => p.id),
          items: items.map((it) => ({ id: it.id, name: it.name, unit: it.unit, quantity: it.quantity }))
        }),
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload.items)) throw new Error('Unexpected provider schema: missing items array');
      return { mode: 'live', provider: 'custom', items: payload.items, warnings: [], note: 'Live prices fetched via custom endpoint.' };
    } catch (err) {
      return { mode: 'demo-fallback', provider: 'demo', items: demoItems, warnings: [err.message], note: `Custom API unavailable (${err.message}). Showing reference prices.` };
    }
  }

  const chosen = resolveProvider(pref);
  if (chosen.active === 'demo') {
    return {
      mode: 'demo',
      provider: 'demo',
      missingKey: chosen.missingKey || null,
      items: demoItems,
      warnings: chosen.missingKey ? [`Set ${chosen.missingKey} to enable ${pref} scraping.`] : [],
      note: chosen.reason || 'Demo reference prices adjusted by pincode.'
    };
  }

  try {
    const scrapeResult = chosen.active === 'tinyfetch'
      ? await scrapeWithTinyFetch({ pincode: pincodeInfo.pincode, platforms: PLATFORMS, items })
      : chosen.active === 'tinyfish'
        ? await scrapeWithTinyFish({ pincode: pincodeInfo.pincode, platforms: PLATFORMS, items })
        : await scrapeWithFirecrawl({ pincode: pincodeInfo.pincode, platforms: PLATFORMS, items });

    const liveMap = new Map(scrapeResult.quotesByItem.map((r) => [r.id, r.quotes]));
    let filledCount = 0;

    const mergedItems = items.map((item, idx) => {
      const liveQuotes = liveMap.get(item.id);
      if (!liveQuotes) return demoItems[idx];
      const quotes = {};
      for (const p of PLATFORMS) {
        const lq = liveQuotes[p.id];
        if (lq && lq.price !== null) {
          quotes[p.id] = lq;
          filledCount++;
        } else {
          // Keep reference price for stores that couldn't be read automatically (clearly flagged as demo)
          quotes[p.id] = demoItems[idx]?.quotes?.[p.id] || { price: null, inStock: false, source: 'demo' };
        }
      }
      return { ...item, mrp: Number(item.mrp) || 100, quotes };
    });

    if (filledCount === 0) {
      return {
        mode: 'demo-fallback',
        provider: chosen.active,
        items: demoItems,
        warnings: scrapeResult.warnings,
        note: `${chosen.active} returned no live prices (sites may require setting a location popup or block automated access). Showing reference prices.`
      };
    }

    const label = chosen.active === 'tinyfetch'
      ? 'TinyFish Fetch'
      : chosen.active === 'tinyfish'
        ? 'TinyFish TinyAgent'
        : 'Firecrawl v2';

    return {
      mode: 'live',
      provider: chosen.active,
      items: mergedItems,
      warnings: scrapeResult.warnings,
      note: `${filledCount} live price quote(s) fetched via ${label}; remaining cells show reference prices.`
    };
  } catch (err) {
    return {
      mode: 'demo-fallback',
      provider: chosen.active,
      items: demoItems,
      warnings: [err.message],
      note: `${chosen.active} scrape failed (${err.message}). Showing pincode-adjusted reference prices.`
    };
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/api/health' && req.method === 'GET') {
    const resolved = resolveProvider(LIVE_API_PROVIDER);
    return sendJson(res, 200, {
      ok: true,
      mode: resolved.active === 'demo' ? 'demo' : 'live',
      provider: resolved.active,
      configured: {
        tinyfish: Boolean(process.env.TINYFISH_API_KEY_RAW || process.env.TINYFISH_API_KEY_V2 || process.env.TINYFISH_API_KEY),
        firecrawl: Boolean(process.env.FIRECRAWL_API_KEY),
        custom: Boolean(LIVE_API_URL)
      },
      platforms: PLATFORMS.map((p) => p.id)
    });
  }

  if (url.pathname.startsWith('/api/pincode/') && req.method === 'GET') {
    const pin = decodeURIComponent(url.pathname.replace('/api/pincode/', ''));
    const info = resolvePincode(pin);
    if (!info) {
      return sendJson(res, 400, { error: 'Enter a valid 6-digit Indian pincode (e.g. 560034).' });
    }
    return sendJson(res, 200, { pincode: info, platforms: PLATFORMS });
  }

  if (url.pathname === '/api/compare' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const pinInfo = resolvePincode(body.pincode);
      if (!pinInfo) {
        return sendJson(res, 400, { error: 'Enter a valid 6-digit Indian pincode (e.g. 560034).' });
      }
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      const result = await fetchLiveQuotes(pinInfo, items, body.provider);
      return sendJson(res, 200, {
        pincode: pinInfo,
        platforms: PLATFORMS,
        fetchedAt: new Date().toISOString(),
        ...result
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // Static files from ./public
  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

if (require.main === module) {
  const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
  server.listen(PORT, host, () => {
    const resolved = resolveProvider(LIVE_API_PROVIDER);
    console.log(`CartCompare India running at http://localhost:${PORT} (provider: ${resolved.active})`);
  });
}

module.exports = { server, resolvePincode, buildDemoQuotes, PLATFORMS };
