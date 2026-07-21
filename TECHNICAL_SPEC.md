# PriceScout — Technical Specification

Internal competitor price-intelligence tool for Domino's: scrapes competitor menus from
Swiggy, matches items against Domino's own catalog, and reports price deltas. For
day-to-day operating instructions (starting the app, launching the Chrome debug session,
troubleshooting), see [RUNBOOK.md](RUNBOOK.md).

## 1. Architecture overview

```
┌─────────────────────┐        HTTP (fetch)        ┌──────────────────────┐
│  Public/index.html   │ ─────────────────────────▶ │   server.js           │
│  (single-page UI,    │ ◀───────────────────────── │   Express app (:3000) │
│   inline JS + CSS)   │          JSON               │                       │
└─────────────────────┘                              │  - matching engine    │
                                                       │  - snapshot store     │
                                                       │  - packaging notebook │
                                                       └──────────┬────────────┘
                                                                  │ spawn("python", ...)
                                                                  ▼
                                                  ┌───────────────────────────────┐
                                                  │ scrapers/swiggy_scraper.py     │
                                                  │  - reads cookies from a        │
                                                  │    locally running Chrome via  │
                                                  │    the DevTools protocol       │
                                                  │  - calls Swiggy's internal     │
                                                  │    dapi/* JSON endpoints       │
                                                  └────────────┬───────────────────┘
                                                                │ CDP (ws://localhost:9222)
                                                                ▼
                                                  ┌───────────────────────────────┐
                                                  │ Chrome, launched separately by  │
                                                  │ the operator with               │
                                                  │ --remote-debugging-port=9222    │
                                                  │ (logged into swiggy.com)        │
                                                  └───────────────────────────────┘
```

There is no database. Persistence is flat JSON files on disk (`snapshots/`,
`data/packagingCharges.json`) plus one static JS module (`data/dominosPrices.js`).

## 2. Components

### 2.1 Frontend — `Public/index.html`
Single HTML file: inline `<style>` for the whole UI and an inline `<script>` for all
client logic (~600 lines each). Five tabs, all client-side routed (no page reloads):
Swiggy Scrape, CSV Upload, Manual Entry, Price Trends (Chart.js, loaded from CDN), and
Packaging. State (`allData`, `filtered`, sort/filter/pagination) lives in plain JS
globals; results render via template-string HTML injection into `#table-body`.

`Public/app.js` and `Public/style.css` are **legacy/dead files** — `index.html` does not
reference either (`grep` confirms no `<script src="app.js">` or `<link>` to `style.css`
exists in the current HTML). They implement an older 3-tab version of the same UI. Safe
to delete once confirmed nobody depends on them, but harmless to leave as-is.

### 2.2 Backend — `server.js`
Single-file Express app. Responsibilities:
- Serves the static frontend (`express.static("public")` — see §6 for the casing gotcha).
- Exposes the REST API (see §4).
- Owns the entire **name-matching / categorization engine** (§5) — this is the most
  complex and most frequently-touched part of the codebase.
- Owns **snapshot persistence** for price history (§7).
- Owns the **packaging-charges** manual notebook (flat JSON, no scraping).
- Shells out to the Python scraper via `child_process.spawn` and parses its stdout as
  JSON (`runScraper()`).

### 2.3 Scraper — `scrapers/swiggy_scraper.py`
Pure-stdlib Python (no third-party deps, no `pip install` needed: `json`, `sys`,
`urllib`, `time`, `random`, `socket`, `struct`, `base64`, `gzip`, `zlib`). Invoked as
`python scrapers/swiggy_scraper.py "<query>"`, prints one JSON line to stdout, logs
progress to stderr (captured and forwarded to the Node console by `server.js`).

Flow:
1. **`get_cookies_from_chrome()`** — connects to `http://localhost:9222/json` (Chrome
   DevTools HTTP endpoint) to find an open page's WebSocket debugger URL, opens a raw
   WebSocket to it (hand-rolled WS frame encode/decode, no `websockets` library
   dependency), and issues the CDP command `Network.getAllCookies`. Filters the result
   down to cookies whose domain contains `"swiggy"`, and builds a `Cookie:` header string.
   This is how the scraper "logs in" — it borrows an already-authenticated session from a
   real Chrome window instead of automating a login flow itself. The exact command to
   launch that Chrome instance is documented as a comment at the top of the file
   (`scrapers/swiggy_scraper.py:11`):
   ```
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-debug"
   ```
   It's commented out because it's meant to be run manually by the operator in their own
   terminal before scraping, not executed by the script — see
   [RUNBOOK.md §3](RUNBOOK.md#3-every-time-you-want-to-scrape-launch-debug-chrome-first)
   for the operational procedure.
2. **`search_restaurants(query, cookie_str)`** — hits Swiggy's
   `dapi/restaurants/search/v3` with a hardcoded lat/lng (`LAT=28.5318623,
   LNG=77.3622723` — a fixed Delhi-NCR location; results are location-scoped by Swiggy,
   so searches are implicitly anchored there regardless of operator location).
3. **`extract_restaurant_id()`** — walks Swiggy's nested `groupedCard.cardGroupMap`
   response shape looking for a restaurant card whose name contains the first word of the
   query (`brand_name`), and returns its ID + display name.
4. **`fetch_menu(restaurant_id, cookie_str)`** — hits `dapi/menu/pl` for the full menu.
5. **`extract_menu_items()`** — walks two possible menu shapes (`itemCards` directly
   under a grouped card, and `categories[].itemCards`), dedupes by lowercased name, and
   computes `price` as the **customer-facing** price: `finalPrice` if Swiggy is running a
   discount (`hasOffer`), otherwise list `price`. `originalPrice` is only populated when
   there's an offer (so the frontend can render a strikethrough).
6. **`extract_deals()`** — pulls the "Deals for you" widget
   (`offerCollectionWidget...`). Distinguishes restaurant-specific deals from generic
   bank/card offers using `couponCode == null` as the signal (documented in the function
   docstring) — coupon-gated offers are near-universal bank promos, no-coupon "Deal of
   the Day"-style entries are treated as the restaurant's own pricing move.
7. Every HTTP call goes through `fetch_url()`, which retries 3x with exponential
   backoff + jitter, randomizes `User-Agent` per request from a small pool, and raises a
   dedicated `SessionExpiredError` (no retry) if Swiggy responds with an HTML page instead
   of JSON — the standard signal that the session cookie is dead.

Debug artifacts (`debug_*.json`, `debug_*.png` at the project root) are leftover dumps
from earlier development/debugging of the Swiggy response shapes; not required at
runtime.

### 2.4 `scrapers/genericScraper.js` — unused
A Puppeteer(+stealth-plugin) based scraper for arbitrary competitor websites
(`pizzahut.co.in`, `tacobell.in`, `dominos.co.in`, plus a generic CSS-selector fallback).
**Not required by `server.js` or anything else** — confirmed via repo-wide grep. It
appears to predate the Swiggy-API approach and was likely superseded by it (scraping
Swiggy's JSON API is far more reliable than scraping rendered competitor HTML). Kept in
the repo but effectively dead code. If ever revived, note it depends on `puppeteer`,
`puppeteer-extra`, and `puppeteer-extra-plugin-stealth`, which are present in
`node_modules`/`package-lock.json` but **missing from `package.json`'s `dependencies`**
— a fresh `npm install` elsewhere would not pull them in; this should be fixed before
relying on this file again.

## 3. Data model (JSON shapes)

**Scraped product** (from Python, and CSV/manual paths normalize to the same shape):
```ts
{
  name: string,
  price: number,            // what the customer actually pays today
  originalPrice: number | null,  // pre-discount price, only set if hasOffer
  hasOffer: boolean,
  isBestseller: boolean,
}
```

**Comparison row** (`buildComparison()` output, one per scraped product):
```ts
{
  competitorProduct: string,
  competitorPrice: number,
  competitorOriginalPrice: number | null,
  competitorHasOffer: boolean,
  competitorBestseller: boolean,
  competitorPriceChange7d: number | null,   // % change vs snapshot ~7 days ago
  competitorPriceChange30d: number | null,  // % change vs snapshot ~30 days ago
  dominosProduct: string | null,
  dominosPrice: number | null,
  difference: number | null,       // competitorPrice - dominosPrice
  priceDeviation: number | null,   // abs(difference)/dominosPrice, as %
  needsManualCheck: boolean,       // true if priceDeviation > 20%, or "mania" item with no match
  status: "equal" | "we_cheaper" | "we_pricier" | "no_match",
}
```

**Snapshot file** (`snapshots/<slug>_<date>.json`):
```ts
{ restaurant: string, date: string /* ISO */, products: Product[] }
```

**Packaging entry** (`data/packagingCharges.json`, keyed by restaurant slug):
```ts
{ restaurant: string, charge: number, lastChecked: string /* YYYY-MM-DD */ }
```

## 4. API reference

All routes in `server.js`, JSON in/out unless noted.

| Method & Path | Purpose |
|---|---|
| `GET /api/dominos-prices` | Returns the static fallback catalog (`data/dominosPrices.js`) as-is. |
| `GET /api/history/restaurants` | Lists every restaurant with ≥1 saved snapshot (slug, name, snapshot count, date range). Excludes Domino's own snapshot series. |
| `GET /api/history/trends?restaurant=<slug\|name>` | Per-snapshot-date average competitor price vs. average Domino's price (matched items only), plus a summary of current average deviation %. |
| `POST /api/scrape` | Body `{ query }`. Runs the Python scraper, attaches 7d/30d price-history deltas, saves today's snapshot, fetches/loads the Domino's catalog, builds the comparison. Returns `{ comparison, summary, restaurant_url, dominosSource, dominosAsOf, deals, packaging }`. |
| `POST /api/upload-csv` | Multipart form, field `file`. CSV must have `name`/`Name`/`item`/`Item`/`product`/`Product` and `price`/`Price`/`amount`/`Amount`/`cost`/`Cost` columns (case variants accepted). No snapshot/history is recorded for this path. |
| `POST /api/manual-compare` | Body `{ items: [{name, price}] }`. Runs the same comparison engine, no snapshot recorded. |
| `GET /api/packaging-charges` | Lists all manually recorded packaging charges, sorted by restaurant name. |
| `POST /api/packaging-charges` | Body `{ restaurant, charge }`. Upserts one entry, stamped with today's date. |
| `DELETE /api/packaging-charges/:slug` | Removes one entry. |

`dominosSource` in scrape/upload/manual-compare responses is `"live"` (today's Domino's
menu was successfully scraped and cached as a snapshot) or `"fallback"` (live scrape
failed today; `data/dominosPrices.js` was used instead). `dominosAsOf` is the date of the
live snapshot, or `null` under fallback.

## 5. Matching engine (`server.js`)

This is the core domain logic and the most likely place future changes will be needed as
new competitors/menu items appear. Pipeline, in order:

1. **`normalizeName()`** — lowercase, strip non-alphanumerics, collapse whitespace.
2. **`getCategory()`** — classifies the normalized name into one bucket (`pizza`,
   `beverage`, `dessert`, `dip`, `sandwich`, `tart`, `pasta`, `breadstix`,
   `garlic_bread`, `taco`, `parcel`, `wings`, `nuggets`, `cheesiken`, `burger_pizza`,
   `cheesebowl`, `cheesevolcano`, `big6`, `pizza_mania`, `flatzz`, `meal`, `other`, or
   `skip`) by substring-matching against ordered pattern lists in `CAT_PATTERNS`. Order
   matters — more specific categories are checked before the broad `pizza` catch-all so
   e.g. "corn jalapeno pasta" lands in `pasta` and not `pizza` (which also matches on
   "corn"). Items matching `SKIP_PATTERNS` (combos, party packs, "@rs" bundle pricing,
   etc.) are excluded from comparison entirely — bundle pricing isn't comparable
   item-for-item.
3. **`findDominosMatch()`** — three passes, first hit wins:
   - **Pass 1 — exact match**: normalized string equality.
   - **Pass 2 — near-exact**: same as Pass 1 but with `(reg)`/`(med)` size suffixes
     stripped first.
   - **Pass 3 — scored fuzzy match**: candidate pool is filtered to the same category,
     same veg/non-veg classification (`getMeatType()`, keyword-based — only enforced for
     food categories where it's meaningful), and same crust (`extractCrust()`, checked
     against a fixed `CRUST_TYPES` list — pizzas with no detected crust only match other
     items with no detected crust). Within that pool, score by **fuzzy word overlap**
     (`fuzzyOverlapCount()`): words match if identical, in the same hand-curated
     `SYNONYM_GROUPS` entry (e.g. "tikka"/"tandoori", "makhani"/"butter masala"), or
     within a Levenshtein distance of 1 (words ≤6 chars) or 2 (longer words) — this
     catches spelling variants like "papaneer" vs "paneer" without a synonym-list entry.
     A match needs overlap ≥ 50% of the smaller word set (70% for `garlic_bread`, which
     needs stricter matching since nearly every item in that category shares the literal
     words "garlic bread"). Highest-scoring candidate above threshold wins.
4. Deviations >20% between matched prices, or any unmatched item containing "mania", are
   flagged `needsManualCheck` — these are the rows most likely to be a bad match rather
   than a genuine price gap, so the UI surfaces them for human review rather than trusting
   the algorithm blindly.

**To extend for a new competitor's menu naming conventions**: add specific patterns to
the relevant `CAT_PATTERNS` entry (most-specific-first), add veg/non-veg keywords to
`VEG_KEYWORDS`/`NONVEG_KEYWORDS` if new ingredient words appear, and add synonym pairs to
`SYNONYM_GROUPS` for same-dish/different-name cases the fuzzy-spelling check can't catch
on its own (i.e. words that are genuinely different letters, not typos).

## 6. Known issues / tech debt

- **Static folder casing mismatch**: `Public/` on disk vs. `express.static("public")` in
  `server.js`. Works today only because the deployment filesystem (Windows) is
  case-insensitive. Breaks silently (404s on all static assets) if ever deployed to a
  case-sensitive filesystem (Linux, most Docker base images) without fixing the casing
  first.
- **`genericScraper.js` is dead code** (§2.4) and its dependencies
  (`puppeteer`/`puppeteer-extra`/`puppeteer-extra-plugin-stealth`) are installed in
  `node_modules` but absent from `package.json`. Either wire it back in (and fix
  `package.json`) or remove it to avoid confusion.
- **`Public/app.js` and `Public/style.css` are unreferenced** by the current
  `index.html` (§2.1) — leftover from an earlier UI iteration.
- **No automated tests.** The matching engine in particular (§5) is pattern-list-driven
  and easy to regress silently when adding new categories/keywords; changes there are
  currently verified only by eyeballing the UI's comparison table after a scrape.
- **No `.gitignore`/VCS observed** in the working copy at the time of writing — snapshot
  files, `node_modules`, and `uploads/` should be excluded if/when this is put under
  version control.
- **Hardcoded scrape location** (`LAT`/`LNG` in `swiggy_scraper.py`, fixed to a
  Delhi-NCR point) — searches are implicitly scoped to that location by Swiggy regardless
  of which city's competitor you're trying to look up. Fine for the tool's current single-
  market use case; would need to become a parameter if used for other cities.
- **Chrome-cookie dependency is inherently fragile**: the whole scrape path depends on an
  operator-managed, always-open Chrome window with a live Swiggy session (see
  [RUNBOOK.md](RUNBOOK.md)). There's no fallback scrape path if that Chrome instance isn't
  running — `POST /api/scrape` will fail outright (CSV upload / manual entry remain
  available as a manual workaround).
