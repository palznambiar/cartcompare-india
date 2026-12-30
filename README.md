# CartCompare India

Pincode-based grocery price comparator for **Zepto**, **Swiggy Instamart**, **BigBasket**, **JioMart**, and **Blinkit**.

Compares your shopping list **line by line**, accounts for **delivery, handling, small-cart fees, and free-delivery thresholds**, and tells you:
1. **Best Single App** (cheapest if ordering everything in one place)
2. **Smart 2-App Split** (convenient split maximizing savings without juggling 5 apps)
3. **Absolute Lowest Split** (exact optimization across all 5 apps)

## Live Web Scraping with TinyFish or Firecrawl

[`scrapers.js`](scrapers.js) integrates both **TinyFish TinyAgent** and **Firecrawl v2 Scrape** with zero extra npm packages:

### Option A: TinyFish TinyAgent (`TINYFISH_API_KEY`) — Recommended for pincode popups
Uses `POST https://agent.tinyfish.ai/v1/automation/run-batch` to spin up one goal-driven browser agent per platform in parallel. Each agent sets your delivery pincode when prompted, looks up your items, and returns structured JSON prices and stock status.

```bash
export TINYFISH_API_KEY="your_tinyfish_key"
export LIVE_API_PROVIDER=tinyfish
node server.js
```

### Option B: Firecrawl v2 (`FIRECRAWL_API_KEY`)
Uses `POST https://api.firecrawl.dev/v2/scrape` with `location: { country: "IN", languages: ["en-IN"] }` and structured JSON schema extraction across the 5 platform search URLs.

```bash
export FIRECRAWL_API_KEY="your_firecrawl_key"
export LIVE_API_PROVIDER=firecrawl
node server.js
```

> **Note:** Many Indian quick-commerce storefronts use dynamic dark-store sessions, login prompts, or bot protection. Whenever a live scrape fails or returns empty results for a platform, CartCompare automatically surfaces the warning and falls back to reference prices so you can also override any cell inline.

### Caching & Cost Controls
- `SCRAPE_CACHE_TTL_MS` (default `900000` / 15 min): avoids re-scraping the same `pincode + platform + item` when you adjust quantities or fee settings.
- `MAX_LIVE_ITEMS` (default `10`): caps live scrape items per request to keep latency and API credit usage predictable.

## Run Locally

Requires Node.js 18+ (zero external dependencies):

```bash
node server.js
```

Open `http://localhost:3000` and pick **Auto**, **TinyFish Agent**, **Firecrawl v2**, or **Demo Prices** in the header selector.
