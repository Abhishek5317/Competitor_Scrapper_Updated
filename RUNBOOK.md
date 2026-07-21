# PriceScout — Operator Runbook

This is the day-to-day guide for running the tool, refreshing competitor prices, and
recovering when the Swiggy scrape breaks. For system design and API details, see
[TECHNICAL_SPEC.md](TECHNICAL_SPEC.md).

## 1. What this tool does

PriceScout compares Domino's menu prices against competitors (Pizza Hut, Oven Story,
Starbucks, etc.) listed on Swiggy. You search a restaurant, it pulls their live Swiggy
menu, matches each item to the closest Domino's item, and shows you who's cheaper. It
also supports CSV upload and manual price entry for cases where scraping isn't an option,
tracks price history/trends over time, and has a manual notebook for packaging charges.

## 2. One-time setup

1. Install Node.js (v18+) and Python 3 (stdlib only — no `pip install` needed, the
   scraper uses only built-in modules).
2. From the project root:
   ```
   npm install
   ```
3. Make sure Google Chrome is installed at the default path
   (`C:\Program Files\Google\Chrome\Application\chrome.exe`).

## 3. Every time you want to scrape: launch debug Chrome first

The Python scraper does **not** log into Swiggy itself. It reuses a session that's
already logged in inside a real Chrome window, by reading cookies out of Chrome via the
**Chrome DevTools remote debugging port**. This step is mandatory before every scrape
session (or at least before the first scrape after a fresh reboot / after cookies expire).

This exact command is documented as a comment at the top of
[scrapers/swiggy_scraper.py](scrapers/swiggy_scraper.py#L11) — it's commented out because
it's meant to be run in your own terminal, not by the script itself:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-debug"
```

What this does:
- `--remote-debugging-port=9222` opens the Chrome DevTools Protocol (CDP) on
  `http://localhost:9222`, which is how the Python scraper reads cookies
  (`get_cookies_from_chrome()` in `swiggy_scraper.py`).
- `--user-data-dir="C:\chrome-debug"` points this Chrome instance at a **separate**
  profile folder, so it doesn't collide with your everyday Chrome (which normally can't
  be launched twice with different debug flags) and doesn't touch your personal browsing
  data/cookies.

**Steps:**
1. Open PowerShell and run the command above. A new Chrome window opens using the
   `C:\chrome-debug` profile.
2. In that window, go to `https://www.swiggy.com` and log in (or just browse — Swiggy
   sets tracking/session cookies even without login, but logging in gives a more stable
   session).
3. Leave this Chrome window **open** in the background. Do not close it while scraping —
   the scraper connects to it on-demand every time you hit "Scout it" in the UI.
4. Start the server (next section) and run scrapes as needed.

> Only need to do step 1–2 once per Chrome debug session. If you reboot your machine or
> close that Chrome window, redo steps 1–2 before scraping again.

## 4. Running the app

```
npm start
```

This starts the Express server on **http://localhost:3000**. Open that URL in your normal
browser (not the debug Chrome — that one is just a cookie source) to use the UI.

## 5. Using the tool

- **Swiggy Scrape tab** — type a restaurant name (e.g. "Pizza Hut Gurugram"), click
  "Scout it". Takes ~15–30s. Requires debug Chrome running (Section 3).
- **CSV Upload tab** — upload a CSV with `name` and `price` columns for restaurants you
  can't scrape (no Swiggy listing, scrape failing, etc.).
- **Manual Entry tab** — type in items/prices by hand, same comparison engine runs.
- **Price Trends tab** — shows how a competitor's average price has moved vs. Domino's
  over time. Needs at least two scrapes of the same restaurant on different days (the
  tool snapshots every scrape automatically — see Section 7).
- **Packaging tab** — a manual notebook only. Nothing here is scraped; you check a
  competitor's packaging charge yourself in their Swiggy cart and type it in.

Each scrape/upload/manual-compare result shows: total items, matched count, cheaper/
pricier/equal counts, and a "Manual Check" flag for anything with >20% price deviation
from the matched Domino's item (worth eyeballing — could be a bad match, not a real gap).

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Cannot connect to Chrome debug port` | Debug Chrome (Section 3) isn't running | Launch it with the command above, keep the window open |
| `No usable Chrome page found on debug port` | Debug Chrome is running but has zero tabs open | Open any tab (e.g. swiggy.com) in that Chrome window |
| `No Swiggy cookies in Chrome. Visit swiggy.com in Chrome first, then retry.` | Debug Chrome has never visited swiggy.com | Go to swiggy.com in the debug Chrome window, then retry the scrape |
| `Swiggy returned HTML — session expired` (`SessionExpiredError`) | Cookies are stale/expired | Reload swiggy.com in the debug Chrome window (re-establishes session), then retry |
| `Could not find '<query>' on Swiggy. Try a shorter name like 'Pizza Hut'` | Search query too specific/misspelled | Search with just the brand name, optionally + city, and drop suffixes like "- Sector 14" |
| `Menu found but no items extracted.` | Restaurant found but Swiggy's menu payload shape didn't match the parser, or menu is genuinely empty | Check `debug_restaurant_info.json` / re-run; if it persists the site's response shape likely changed (see Tech Spec §6) |
| Comparison shows mostly "No match" | New competitor item names not covered by matching keywords in `server.js` | See Tech Spec §5 for how to extend `CAT_PATTERNS` |
| Scrape works but is slow / flaky | Swiggy rate-limiting or network hiccups | The scraper already retries 3x with backoff per request; if it still fails, wait a minute and retry — avoid rapid repeated scrapes of the same restaurant |
| Domino's prices look outdated | Live Domino's scrape failed today and tool fell back to the static catalog | Check the "🟡 Static fallback catalog" badge in the UI; check server console log for the live-scrape failure reason |

## 7. Price history & snapshots

Every successful scrape (including the tool's own Domino's-menu scrape) is saved as a
dated JSON file under `snapshots/`, one file per restaurant per day
(`snapshots/<restaurant-slug>_<YYYY-MM-DD>.json`). This is what powers the Price Trends
tab — there's no separate "start tracking" step, it just accumulates automatically every
time you scrape. To build a trend line for a competitor, scrape it periodically (e.g.
daily) over several days.

Re-scraping the same restaurant on the same day overwrites that day's snapshot rather
than creating a duplicate.

## 8. Data you may need to maintain by hand

- `data/dominosPrices.js` — static fallback Domino's catalog, only used when the live
  Domino's scrape fails for the day. Update this occasionally so the fallback doesn't go
  too stale.
- `data/packagingCharges.json` — manual packaging-charge notebook, edited only via the
  Packaging tab (or by hand if needed).
- `snapshots/` — auto-generated, safe to delete individual old files if disk space
  matters; deleting a restaurant's snapshots just resets its price-trend history.
- `uploads/` — temporary CSV upload staging folder (files are deleted immediately after
  parsing); safe to clear if it ever accumulates leftovers from a crashed request.

## 9. Known operational gotchas

- The static site folder is `Public/` (capital P) but `server.js` serves it as
  `express.static("public")` (lowercase). This only works because Windows filesystems are
  case-insensitive — don't rename or move this to a case-sensitive filesystem (e.g. Linux
  server, Docker Linux image) without fixing the casing, or static assets will 404.
- `scrapers/genericScraper.js` (Puppeteer-based generic-site scraper) is not wired into
  `server.js` and isn't currently used by anything — only the Swiggy/Python path is live.
- `puppeteer` and related packages are present in `node_modules`/`package-lock.json` but
  are **not** listed in `package.json` `dependencies`. A clean `npm install` on another
  machine will not install them. This only matters if `genericScraper.js` is ever wired
  back in — see Tech Spec §6.
