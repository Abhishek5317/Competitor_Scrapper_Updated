const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
puppeteer.use(StealthPlugin());

const siteConfigs = {
  "pizzahut.co.in": {
    productSelector: ".product-title, .item-name, h3.name, [class*='product-name'], [class*='item-name']",
    priceSelector: ".product-price, .price, span.amount, [class*='product-price'], [class*='item-price']",
    waitFor: null,
  },
  "tacobell.in": {
    productSelector: ".menu-item-name, .dish-name, [class*='item-name']",
    priceSelector: ".menu-item-price, .dish-price, [class*='item-price']",
    waitFor: null,
  },
  "dominos.co.in": {
    productSelector: "[class*='product-name'], [class*='item-name'], h3, h4",
    priceSelector: "[class*='price'], [class*='amount']",
    waitFor: null,
  },
  default: {
    productSelector: "[class*='name'], [class*='title'], [class*='product'], h3, h4",
    priceSelector: "[class*='price'], [class*='amount'], [class*='cost']",
    waitFor: null,
  },
};

function getDomainConfig(url) {
  try {
    const hostname = new URL(url).hostname.replace("www.", "");
    for (const domain in siteConfigs) {
      if (hostname.includes(domain)) return siteConfigs[domain];
    }
    return siteConfigs.default;
  } catch {
    return siteConfigs.default;
  }
}

function parsePrice(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/[^\d.]/g, "").trim();
  const num = parseFloat(cleaned);
  return isNaN(num) ? null : num;
}

function normalizeName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function scrapeCompetitor(url) {
  const config = getDomainConfig(url);

  const browser = await puppeteer.launch({
    headless: "new",
    channel: "chrome",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-infobars",
      "--window-size=1366,768",
    ],
  });

  try {
    const page = await browser.newPage();

    await page.setViewport({ width: 1366, height: 768 });
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );

    // Extra headers to look like a real browser
    await page.setExtraHTTPHeaders({
      "Accept-Language": "en-IN,en;q=0.9",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    });

    await page.goto(url, { waitUntil: "networkidle2", timeout: 45000 });

    // Wait a bit for JS to render
    await new Promise((r) => setTimeout(r, 3000));

    // Scroll to trigger lazy loading
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const distance = 300;
        const timer = setInterval(() => {
          window.scrollBy(0, distance);
          totalHeight += distance;
          if (totalHeight >= document.body.scrollHeight) {
            clearInterval(timer);
            resolve();
          }
        }, 200);
      });
    });

    // Wait a bit more after scrolling
    await new Promise((r) => setTimeout(r, 2000));

    const items = await page.evaluate((config) => {
      const nameEls = document.querySelectorAll(config.productSelector);
      const priceEls = document.querySelectorAll(config.priceSelector);
      const results = [];

      if (
        nameEls.length > 0 &&
        priceEls.length > 0 &&
        nameEls.length === priceEls.length
      ) {
        nameEls.forEach((el, i) => {
          const name = el.innerText.trim();
          const price = priceEls[i]?.innerText.trim();
          if (name && price) results.push({ name, rawPrice: price });
        });
      } else {
        const containers = document.querySelectorAll(
          "[class*='item'], [class*='product'], [class*='card'], [class*='dish']"
        );
        containers.forEach((container) => {
          const nameEl = container.querySelector(config.productSelector);
          const priceEl = container.querySelector(config.priceSelector);
          if (nameEl && priceEl) {
            results.push({
              name: nameEl.innerText.trim(),
              rawPrice: priceEl.innerText.trim(),
            });
          }
        });
      }

      return results;
    }, config);

    const products = items
      .map((item) => ({
        name: item.name,
        price: parsePrice(item.rawPrice),
        rawPrice: item.rawPrice,
      }))
      .filter((item) => item.name.length > 1 && item.price !== null)
      .slice(0, 100);

    return { success: true, products };
  } catch (err) {
    return { success: false, error: err.message, products: [] };
  } finally {
    await browser.close();
  }
}

module.exports = { scrapeCompetitor, normalizeName };