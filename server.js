const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { parse } = require("csv-parse/sync");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const dominosPrices = require("./data/dominosPrices");

const app = express();

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const PYTHON_BIN = process.env.PYTHON_BIN || "python3";

const PUBLIC_DIR = path.join(__dirname, "Public");
const UPLOADS_DIR = path.join(__dirname, "uploads");

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

if (process.env.ALLOWED_ORIGIN) {
  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGIN,
    })
  );
}

const upload = multer({
  dest: UPLOADS_DIR,
});

// ─────────────────────────────────────────────────────────────
//  CRUST TYPES — used to detect and match crust variants
// ─────────────────────────────────────────────────────────────
const CRUST_TYPES = [
  "korean sweet chilli cheese burst",
  "hot n fiery cheese burst",
  "creamy makhani cheese burst",
  "cheese burst",
  "sourdough slim",
  "sourdough",
  "fresh pan",
  "100% wheat thin crust",
  "wheat thin crust",
  "thin crust",
  "classic hand tossed",
  "new hand tossed",
  "hand tossed",
  "fresh pan pizza",
];

// ─────────────────────────────────────────────────────────────
//  FUZZY WORD MATCHING (Option B)
//  Two words "fuzzy-match" if either:
//    (a) their spelling is close enough (Levenshtein edit distance), or
//    (b) they're listed as known culinary synonyms (e.g. tikka/tandoori)
//
//  (a) catches spelling variants/puns, e.g. "papaneer" vs "paneer"
//  (b) catches same-meaning-different-spelling cases that NO amount of
//      fuzzy spelling distance can ever catch on its own, e.g.
//      "tikka" vs "tandoori" — completely different letters, same dish family.
// ─────────────────────────────────────────────────────────────

// Standard Levenshtein edit distance — counts the minimum number of
// single-character inserts/deletes/substitutions to turn word A into word B.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
  }
  return dp[m][n];
}

// A small, hand-curated list of culinary terms that mean essentially the
// same flavor family even though they're spelled completely differently.
// This is NOT fuzzy spelling matching — it's an explicit "these mean the
// same thing" lookup, grown over time as new competitor naming quirks appear.
const SYNONYM_GROUPS = [
  ["tikka", "tandoori"],
  ["makhani", "butter masala", "butter"],
  ["paneer", "panir"],
  ["chicken", "murg", "murgh"],
  ["spicy", "fiery", "peri peri"],
  ["mexican", "salsa"],
];

// Builds a quick lookup: word -> the synonym group it belongs to (as a Set)
const SYNONYM_LOOKUP = new Map();
for (const group of SYNONYM_GROUPS) {
  const groupSet = new Set(group);
  for (const word of group) SYNONYM_LOOKUP.set(word, groupSet);
}

// Returns true if wordA and wordB should be treated as "the same" for
// matching purposes — either by close spelling or by known synonym group.
function fuzzyWordsMatch(wordA, wordB) {
  if (wordA === wordB) return true;

  // Synonym check first (cheap, and catches cases spelling distance can't)
  const groupA = SYNONYM_LOOKUP.get(wordA);
  if (groupA && groupA.has(wordB)) return true;

  // Fuzzy spelling check — allow small edit distances, scaled to word length
  // so short words need near-exact spelling, longer words tolerate more typos.
  // e.g. "paneer" (6 letters) vs "papaneer" (8 letters) -> distance 2, allowed.
  const maxLen = Math.max(wordA.length, wordB.length);
  if (maxLen < 4) return false; // too short to safely fuzzy-match (risk of false positives)
  const allowedDistance = maxLen <= 6 ? 1 : 2;
  return levenshtein(wordA, wordB) <= allowedDistance;
}

// Counts how many words in setA have a fuzzy match somewhere in setB.
// Used in place of plain Set intersection for the word-overlap score.
function fuzzyOverlapCount(setA, setB) {
  let count = 0;
  for (const wordA of setA) {
    for (const wordB of setB) {
      if (fuzzyWordsMatch(wordA, wordB)) {
        count++;
        break; // wordA already counted, move to next wordA
      }
    }
  }
  return count;
}

// ─────────────────────────────────────────────────────────────
//  NORMALIZE
// ─────────────────────────────────────────────────────────────
function normalizeName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Extract crust type from a normalized name, returns { crust, base }
function extractCrust(normalized) {
  for (const crust of CRUST_TYPES) {
    if (normalized.includes(crust)) {
      const base = normalized.replace(crust, "").replace(/\s+/g, " ").trim();
      return { crust, base };
    }
  }
  return { crust: null, base: normalized };
}

// ─────────────────────────────────────────────────────────────
//  BUILD DOMINO'S LOOKUP WITH CRUST INFO
// ─────────────────────────────────────────────────────────────
function buildNormalizedCatalog(catalogArray) {
  return catalogArray.map((item) => {
    const normalized = normalizeName(item.name);
    const { crust, base } = extractCrust(normalized);
    return { ...item, normalized, crust, base };
  });
}

// Static fallback catalog — used only if a live Domino's scrape isn't available
const STATIC_DOMINOS_NORMALIZED = buildNormalizedCatalog(dominosPrices);

// ─────────────────────────────────────────────────────────────
//  STRICT CATEGORY DEFINITIONS
//  Each item belongs to exactly one category.
//  Items can ONLY match Domino's items in the same category.
// ─────────────────────────────────────────────────────────────

// Items matching these are skipped entirely — no comparison
const SKIP_PATTERNS = [
  "combo", "meal for", "meal:", "5 course meal", "pack for", "box of",
  "party pack", "party for", "match day", "celebration", "@rs",
  "per pizza", "xtravaganza meal",
];

// Veg/non-veg detection
const NONVEG_KEYWORDS = ["chicken", "pepperoni", "keema", "mutton", "prawn", "non veg", "nonveg"];
const VEG_KEYWORDS = ["veg ", " veg", "paneer", "margherita", "farmhouse", "corn", "capsicum", "mushroom", "veggie", "onion", "tomato", "jalapeno", "pesto"];

function getMeatType(normalized) {
  for (const kw of NONVEG_KEYWORDS) {
    if (normalized.includes(kw)) return "nonveg";
  }
  for (const kw of VEG_KEYWORDS) {
    if (normalized.includes(kw)) return "veg";
  }
  return "unknown";
}

// Category patterns — order matters, most specific first
const CAT_PATTERNS = [
  // Toppings — treated as pizzas for matching purposes
  // (Pizza Hut sells these as full pizzas, Domino's lists them as toppings)
  // They will match against the closest pizza in the pizza category
  { cat: "pizza", patterns: [
    "veg loaded", "non veg loaded", "golden corn",
    "pepper barbecue chicken", "chicken sausage", "spiced double chicken",
  ]},
  // Beverages
  { cat: "beverage", patterns: [
    "pepsi", "mirinda", "7up", "mountain dew", "lipton ice tea", "aquafina",
    "tropicana", "water bottle", "packaged water", "cold coffee", "cold chocolate",
    "frappe", "cappuccino", "hot chocolate", "masala chai", "masala lemonade",
    "masala pepsi", "masala mirinda", "masala pop", "masala guava", "coca cola",
    "thums up", "sprite", "fanta", "maaza", "b natural", "mini coke",
    "strawberry shake", "chocolate shake", "double the fizz", "iced americano",
    "iced coffee", "latte", "mocha frappe", "coffee frappe", "mocha",
    "cold coffee 300", "classic cold coffee",
  ]},
  // Desserts
  { cat: "dessert", patterns: [
    "choco lava", "lava cake", "brownie", "mousse cake", "red velvet lava",
    "mousse", "blueberry cheesecake", "chocolate brownie", "chocolate lava",
    "choco chip muffin",
  ]},
  // Dips — exact standalone dip names only
  { cat: "dip", patterns: [
    "jalapeno pepper dip", "veg mayonnaise dip", "momo dip",
    "cream and onion dip", "peri peri dip", "tomato ketchup", "cheesy dip",
  ]},
  // Sandwiches
  { cat: "sandwich", patterns: [
    "loaded veggie bbq", "cheesy cheese veg", "loaded chicken bbq",
    "cheezy cheese chicken", "veg cheese toasty", "chicken cheesy toasty",
  ]},
  // Tarts — standalone tarts ONLY, not pizzas that happen to say "tart"
  { cat: "tart", patterns: [
    "veggie tart", "paneer tart", "chicken keema tart", "truffle mushroom tart",
  ]},
  // Pasta — checked BEFORE pizza so "corn jalapeno pasta" is not caught by pizza's "corn" keyword
  { cat: "pasta", patterns: [
    "pasta", "mac and cheese",
    "corn  jalapeno pasta", "corn and jalapeno pasta",
    "paneer tikka pasta", "chicken tikka pasta",
    "tikka masala pasta", "cheesy jalapeno pasta",
    "italian red sauce pasta", "creamy tomato mix sauce",
    "classic white sauce pasta",
  ]},
  // Breadstix — NOT stuffed garlic bread
  { cat: "breadstix", patterns: [
    "bread stix", "garlic breadstick",
  ]},
  // Garlic bread
  { cat: "garlic_bread", patterns: [
    "stuffed garlic bread", "stuffed paneer bread", "stuffed chicken bread",
    "double cheese garlic bread", "cheese garlic bread supreme",
    "cheese garlic bread", "garlic bread spicy supreme",
    "makhani paneer tikka garlic bread", "fiery corn", "korean corn",
    "fiery paneer tikka garlic bread", "korean paneer tikka garlic bread",
    "korean pepperoni garlic bread", "makhani pepperoni garlic bread",
    "fiery pepperoni garlic bread", "chicken pepperoni stuffed garlic bread",
    "sourdough garlic bread", "garlic bread",
  ]},
  // Taco
  { cat: "taco", patterns: ["taco"] },
  // Parcel
  { cat: "parcel", patterns: ["parcel"] },
  // Wings
  { cat: "wings", patterns: [
    "chicken wings", "grilled wings", "roasted chicken wings",
    "spicy chicken pops", "spicy chicken bombs", "saucy chicken pops",
    "saucy boneless chicken", "juicy boneless chicken",
    "chicken platter",
  ]},
  // Nuggets and strips
  { cat: "nuggets", patterns: [
    "nuggets", "crunchy masala strips", "crunchy jalapeno strips",
    "spicy baked chicken wings", "bbq baked chicken wings",
  ]},
  // Cheesiken
  { cat: "cheesiken", patterns: ["cheesiken"] },
  // Burger pizza
  { cat: "burger_pizza", patterns: ["burger pizza"] },
  // Cheese bowl
  { cat: "cheesebowl", patterns: ["bowl-o-bonanza", "bowl-cano", "cheese bowl"] },
  // Cheese volcano
  { cat: "cheesevolcano", patterns: ["cheese volcano"] },
  // Big 6in1
  { cat: "big6", patterns: ["big big 6in1"] },
  // Mania
  { cat: "pizza_mania", patterns: ["pizza mania"] },
  // Flatzz
  { cat: "flatzz", patterns: ["flatzz"] },
  // Meals (Domino's side only — competitor meals are skipped)
  { cat: "meal", patterns: ["classic veg meal", "classic non veg meal", "premium veg meal", "premium non veg meal"] },
  // Pizza category — catches any item that is clearly a pizza
  // Uses ingredient/style keywords that apply to ANY pizza brand
  { cat: "pizza", patterns: [
    // explicit pizza keyword
    "pizza",
    // classic pizza bases
    "margherita", "farmhouse",
    // cheese styles
    "double cheese", "cheese burst", "cheese n corn", "cheese overload",
    "cheese volcano",
    // paneer variants (common across all Indian pizza brands)
    "paneer", "peppy paneer", "paneer makhani", "paneer tikka",
    "indi tandoori paneer",
    // chicken variants
    "chicken tikka", "chicken pepperoni", "chicken sausage",
    "chicken dominator", "chicken supreme", "chicken feast",
    "triple chicken", "the 5 chicken", "murg", "nawabi",
    "keema", "pepper barbecue chicken", "spiced double chicken",
    // veggie variants
    "veggie", "veg extravaganza", "veg supreme", "veg paradise",
    "farmhouse", "mexican green wave", "caribbean delight",
    "deluxe veggie", "golden corn", "veg loaded", "non veg loaded",
    // style/cuisine variants
    "tandoori", "tikka", "makhani", "schezwan", "korean",
    "shawarma", "fiery", "sourdough", "bbq vegg",
    // toppings sold as full pizzas
    "onion capsicum", "cheese n corn", "achari",
  ]},
];

function getCategory(normalized) {
  // Check global skip first
  for (const p of SKIP_PATTERNS) {
    if (normalized.includes(p)) return "skip";
  }
  for (const { cat, patterns } of CAT_PATTERNS) {
    for (const p of patterns) {
      if (normalized.includes(p)) return cat;
    }
  }
  return "other";
}

function findDominosMatch(competitorName, catalogNormalized) {
  const cnorm = normalizeName(competitorName);
  const compCategory = getCategory(cnorm);

  // Skip these entirely
  if (compCategory === "skip" || compCategory === "skip_item") return null;

  // ── Pass 1: exact full name match ──
  const exact = catalogNormalized.find((d) => d.normalized === cnorm);
  if (exact) return exact;

  // ── Pass 2: near-exact ignoring size indicators ──
  const cnormClean = cnorm.replace(/\(reg\)|\(med\)/g, "").trim();
  const nearExact = catalogNormalized.find((d) => {
    const dClean = d.normalized.replace(/\(reg\)|\(med\)/g, "").trim();
    return dClean === cnormClean;
  });
  if (nearExact) return nearExact;

  // ── Pass 3: category + veg/nonveg + word overlap ──
  const { crust: compCrust } = extractCrust(cnorm);
  const compMeat = getMeatType(cnorm);

  const stopWords = new Set(["with", "and", "the", "reg", "per", "med", "single", "sauce", "mix", "red", "italian", "creamy", "white", "classic", "garlic", "bread"]);
  const compWords = new Set(
    cnormClean.split(" ").filter((w) => w.length > 2 && !stopWords.has(w))
  );

  let bestScore = 0;
  let bestMatch = null;

  for (const d of catalogNormalized) {
    const domCategory = getCategory(d.normalized);

    // Skip items that should never be matched
    if (domCategory === "skip" || domCategory === "skip_item") continue;

    // Category must match — "other" can only match "other"
    if (compCategory !== domCategory) continue;

    // Veg/non-veg must match for food categories
    const meatCategories = ["pizza", "pizza_mania", "flatzz", "cheesevolcano", "cheesebowl", "burger_pizza", "pasta", "taco", "parcel", "wings", "garlic_bread"];
    if (meatCategories.includes(compCategory)) {
      const domMeat = getMeatType(d.normalized);
      if (compMeat !== "unknown" && domMeat !== "unknown" && compMeat !== domMeat) continue;
    }

    // Crust must match
    if (compCrust && d.crust !== compCrust) continue;
    if (!compCrust && d.crust) continue;

    const dClean = d.normalized.replace(/\(reg\)|\(med\)/g, "").trim();
    const domWords = new Set(
      dClean.split(" ").filter((w) => w.length > 2 && !stopWords.has(w))
    );

    // Using FUZZY overlap instead of exact-string overlap.
    // This lets "papaneer" count as overlapping with "paneer" (close spelling),
    // and lets "tikka" count as overlapping with "tandoori" (known synonym),
    // even though neither pair is byte-for-byte identical text.
    const overlap = fuzzyOverlapCount(compWords, domWords);
    const minWords = Math.min(compWords.size, domWords.size);

    // Garlic bread needs stricter matching since all items share "garlic bread"
    const isGarlicBread = compCategory === "garlic_bread";

    // NOTE: removed the old "minWords <= 2 -> just need 1 word" shortcut.
    // That loophole let sparse names (e.g. "Papa-neer Tikka" after stop-word
    // stripping) auto-match almost anything in the same category, since there
    // was barely anything left to compare. Now short names get the same
    // 50%/70% scrutiny as everything else — fuzzy matching above already
    // gives short names a fair chance without needing this separate escape hatch.
    const required = isGarlicBread ? Math.ceil(minWords * 0.7) : Math.ceil(minWords * 0.5);

    if (overlap >= required && overlap > bestScore) {
      bestScore = overlap;
      bestMatch = d;
    }
  }

  return bestMatch;
}


// ─────────────────────────────────────────────────────────────
//  BUILD COMPARISON
// ─────────────────────────────────────────────────────────────
// ── PRICE HISTORY (snapshots) ──
const SNAPSHOTS_DIR = path.join(__dirname, "snapshots");
fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });

function slugifyRestaurant(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// ── MANUAL PACKAGING CHARGES (user-entered, no automation) ──
const PACKAGING_FILE = path.join(__dirname, "data", "packagingCharges.json");

function loadPackagingCharges() {
  try {
    if (!fs.existsSync(PACKAGING_FILE)) return {};
    return JSON.parse(fs.readFileSync(PACKAGING_FILE, "utf8"));
  } catch {
    return {};
  }
}

function savePackagingCharges(data) {
  fs.writeFileSync(PACKAGING_FILE, JSON.stringify(data, null, 2));
}

function getPackagingCharge(restaurantName) {
  const slug = slugifyRestaurant(restaurantName);
  const all = loadPackagingCharges();
  return all[slug] || null; // { restaurant, charge, lastChecked } or null if never recorded
}

// Load all saved snapshots for a restaurant, sorted oldest -> newest
function loadSnapshots(restaurantName) {
  const slug = slugifyRestaurant(restaurantName);
  const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.startsWith(slug + "_"));
  return files
    .map((f) => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, f), "utf8"));
        return { file: f, date: new Date(data.date), products: data.products };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.date - b.date);
}

// Find the snapshot closest to `daysAgo` days back (must be at least 1 day old, so we never compare against today)
function findClosestSnapshot(snapshots, daysAgo) {
  const target = new Date();
  target.setDate(target.getDate() - daysAgo);

  const eligible = snapshots.filter((s) => {
    const ageMs = Date.now() - s.date.getTime();
    return ageMs >= 1000 * 60 * 60 * 20; // at least ~20 hours old, avoids same-day matches
  });
  if (eligible.length === 0) return null;

  let best = eligible[0];
  let bestDiff = Math.abs(eligible[0].date - target);
  for (const s of eligible) {
    const diff = Math.abs(s.date - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = s;
    }
  }
  return best;
}

// Attach priceChange7d / priceChange30d to each product by matching against historical snapshots
function attachPriceHistory(restaurantName, products) {
  const snapshots = loadSnapshots(restaurantName);
  const snap7 = findClosestSnapshot(snapshots, 7);
  const snap30 = findClosestSnapshot(snapshots, 30);

  const pctChange = (oldPrice, newPrice) =>
    oldPrice > 0 ? Math.round(((newPrice - oldPrice) / oldPrice) * 100 * 10) / 10 : null;

  return products.map((p) => {
    const key = p.name.toLowerCase().trim();
    const old7 = snap7 ? snap7.products.find((x) => x.name.toLowerCase().trim() === key) : null;
    const old30 = snap30 ? snap30.products.find((x) => x.name.toLowerCase().trim() === key) : null;
    return {
      ...p,
      priceChange7d: old7 ? pctChange(old7.price, p.price) : null,
      priceChange30d: old30 ? pctChange(old30.price, p.price) : null,
    };
  });
}

// Save today's scrape as a snapshot (one per restaurant per day — overwrites if scraped twice same day)
function saveSnapshot(restaurantName, products) {
  const slug = slugifyRestaurant(restaurantName);
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const filePath = path.join(SNAPSHOTS_DIR, `${slug}_${today}.json`);
  fs.writeFileSync(
    filePath,
    JSON.stringify({ restaurant: restaurantName, date: new Date().toISOString(), products }, null, 2)
  );
}

// ── LIVE DOMINO'S CATALOG (replaces relying solely on the static dominosPrices.js) ──
const DOMINOS_QUERY = "Domino's Pizza"; // same query style used to find competitors via search_restaurants

// Runs swiggy_scraper.py and resolves with the parsed JSON result. Reused for both
// competitor scrapes and the live Domino's-own-menu scrape.
function runScraper(query) {
  return new Promise((resolve, reject) => {
    const python = spawn(
      PYTHON_BIN,
      [
        path.join(__dirname, "scrapers", "swiggy_scraper.py"),
        query,
      ],
      {
        cwd: __dirname,
      }
    );
    python.on("error", (err) => {
      reject(
        new Error(
          `Could not start Python using "${PYTHON_BIN}": ${err.message}`
        )
      );
    });
    let output = "";
    let errorOutput = "";

    python.stdout.on("data", (data) => {
      output += data.toString();
    });
    python.stderr.on("data", (data) => {
      errorOutput += data.toString();
      console.log(`[Python] ${data.toString().trim()}`);
    });
    python.on("close", (code) => {
      console.log(`[Python] Exit code: ${code}`);
      try {
        resolve(JSON.parse(output.trim()));
      } catch (e) {
        reject(new Error("Scraper failed: " + errorOutput.slice(-300)));
      }
    });
  });
}

// Pick the snapshot whose date is nearest to a given target date (used to line up
// a competitor snapshot with the Domino's snapshot taken on/near that same day)
function findSnapshotClosestToDate(snapshots, targetDate) {
  if (snapshots.length === 0) return null;
  let best = snapshots[0];
  let bestDiff = Math.abs(snapshots[0].date - targetDate);
  for (const s of snapshots) {
    const diff = Math.abs(s.date - targetDate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = s;
    }
  }
  return best;
}

// Returns today's live Domino's catalog (cached once per day as a snapshot, same
// mechanism as competitor history). Falls back to the static dominosPrices.js file
// if a live scrape isn't available for any reason, so comparisons never break.
async function getDominosCatalog() {
  const today = new Date().toISOString().slice(0, 10);
  const existingToday = loadSnapshots(DOMINOS_QUERY).find(
    (s) => s.date.toISOString().slice(0, 10) === today
  );
  if (existingToday) {
    return {
      catalogNormalized: buildNormalizedCatalog(existingToday.products),
      source: "live",
      asOfDate: today,
    };
  }

  try {
    const result = await runScraper(DOMINOS_QUERY);
    if (result.success && result.products && result.products.length > 0) {
      saveSnapshot(DOMINOS_QUERY, result.products);
      return {
        catalogNormalized: buildNormalizedCatalog(result.products),
        source: "live",
        asOfDate: today,
      };
    }
    throw new Error(result.error || "Live Domino's menu came back empty");
  } catch (e) {
    console.log(`[Server] Live Domino's scrape failed, using static fallback catalog: ${e.message}`);
    return { catalogNormalized: STATIC_DOMINOS_NORMALIZED, source: "fallback", asOfDate: null };
  }
}

function buildComparison(products, catalogNormalized) {
  const comparison = products.map((item) => {
    const match = findDominosMatch(item.name, catalogNormalized);
    let status = "no_match";
    let dominosPrice = null;
    let dominosProduct = null;
    let difference = null;
    let priceDeviation = null;
    let needsManualCheck = false;

    if (match) {
      dominosPrice = match.price;
      dominosProduct = match.name;
      // Round to 2 decimal places to avoid floating point display issues
      difference = Math.round((item.price - dominosPrice) * 100) / 100;

      // Price deviation as a percentage relative to Domino's price
      if (dominosPrice > 0) {
        priceDeviation = Math.round(Math.abs(difference / dominosPrice) * 10000) / 100;
        needsManualCheck = priceDeviation > 20;
      }

      if (item.price === dominosPrice) status = "equal";
      else if (item.price > dominosPrice) status = "we_cheaper";
      else status = "we_pricier";
    }

    // Flag Mania items with no match for manual check
    const cnorm = normalizeName(item.name);
    const isMania = cnorm.includes("mania");
    if (isMania && status === "no_match") needsManualCheck = true;

    return {
      competitorProduct: item.name,
      competitorPrice: item.price,
      competitorOriginalPrice: item.originalPrice ?? null,
      competitorHasOffer: item.hasOffer || false,
      competitorBestseller: item.isBestseller || false,
      competitorPriceChange7d: item.priceChange7d ?? null,
      competitorPriceChange30d: item.priceChange30d ?? null,
      dominosProduct,
      dominosPrice,
      difference,
      priceDeviation,
      needsManualCheck,
      status,
    };
  });

  const matched = comparison.filter((c) => c.status !== "no_match");
  const summary = {
    totalScraped: products.length,
    totalMatched: matched.length,
    weCheaper: matched.filter((c) => c.status === "we_cheaper").length,
    equal: matched.filter((c) => c.status === "equal").length,
    wePricier: matched.filter((c) => c.status === "we_pricier").length,
  };

  return { comparison, summary };
}

// ─────────────────────────────────────────────────────────────
//  ROUTES
// ─────────────────────────────────────────────────────────────

app.get("/api/dominos-prices", (req, res) => {
  res.json({ prices: dominosPrices });
});

// GET /api/history/restaurants — list restaurants that have at least one saved snapshot
app.get("/api/history/restaurants", (req, res) => {
  try {
    const dominosSlug = slugifyRestaurant(DOMINOS_QUERY);
    const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith(".json"));
    const bySlug = {};
    for (const f of files) {
      const base = f.replace(/\.json$/, "");
      const idx = base.lastIndexOf("_");
      if (idx === -1) continue;
      const slug = base.slice(0, idx);
      if (slug === dominosSlug) continue; // Domino's own catalog isn't a "competitor" to list
      try {
        const data = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, f), "utf8"));
        if (!bySlug[slug]) bySlug[slug] = { slug, restaurant: data.restaurant, dates: [] };
        bySlug[slug].dates.push(data.date);
      } catch {
        // skip unreadable snapshot file
      }
    }
    const restaurants = Object.values(bySlug).map((r) => ({
      slug: r.slug,
      restaurant: r.restaurant,
      snapshotCount: r.dates.length,
      earliestDate: r.dates.slice().sort()[0],
      latestDate: r.dates.slice().sort().slice(-1)[0],
    }));
    res.json({ restaurants });
  } catch (e) {
    res.status(500).json({ error: "Could not list history: " + e.message });
  }
});

// GET /api/history/trends?restaurant=<slug or name> — price trend vs current Domino's catalog over time
app.get("/api/history/trends", (req, res) => {
  const { restaurant } = req.query;
  if (!restaurant) return res.status(400).json({ error: "restaurant query param required" });

  try {
    const snapshots = loadSnapshots(restaurant);
    if (snapshots.length === 0) return res.json({ trend: [], summary: null });

    // Domino's own snapshots (built up daily by getDominosCatalog). If none exist yet
    // (e.g. brand new install), fall back to the static catalog for every date.
    const dominosSnapshots = loadSnapshots(DOMINOS_QUERY);

    const trend = snapshots.map((snap) => {
      const domSnap = findSnapshotClosestToDate(dominosSnapshots, snap.date);
      const catalogNormalized = domSnap
        ? buildNormalizedCatalog(domSnap.products)
        : STATIC_DOMINOS_NORMALIZED;

      const matched = snap.products
        .map((p) => {
          const match = findDominosMatch(p.name, catalogNormalized);
          return match ? { competitorPrice: p.price, dominosPrice: match.price } : null;
        })
        .filter(Boolean);

      const avg = (arr, key) =>
        arr.length ? Math.round((arr.reduce((s, m) => s + m[key], 0) / arr.length) * 100) / 100 : null;

      const avgDeviationPercent = matched.length
        ? Math.round(
            (matched.reduce((s, m) => s + ((m.competitorPrice - m.dominosPrice) / m.dominosPrice) * 100, 0) /
              matched.length) *
              10
          ) / 10
        : null;

      return {
        date: snap.date.toISOString().slice(0, 10),
        avgCompetitorPrice: avg(matched, "competitorPrice"),
        avgDominosPrice: avg(matched, "dominosPrice"),
        avgDeviationPercent,
        matchedCount: matched.length,
        dominosSource: domSnap ? "live" : "fallback",
      };
    });

    const latest = trend[trend.length - 1];
    const summary = latest
      ? {
          avgDeviationPercent: latest.avgDeviationPercent,
          asOfDate: latest.date,
        }
      : null;

    res.json({ trend, summary });
  } catch (e) {
    res.status(500).json({ error: "Could not compute trends: " + e.message });
  }
});

app.post("/api/scrape", async (req, res) => {
  const { query } = req.body;
  if (!query) return res.status(400).json({ error: "Search query required" });

  console.log(`[Server] Scraping: ${query}`);

  try {
    const result = await runScraper(query);
    if (!result.success) {
      return res.status(500).json({ error: result.error });
    }

    // Attach price history BEFORE saving today's snapshot, so we never compare a restaurant against itself
    const restaurantName = result.restaurant_name || result.restaurant_url || query;
    const productsWithHistory = attachPriceHistory(restaurantName, result.products);
    saveSnapshot(restaurantName, result.products);

    const { catalogNormalized, source: dominosSource, asOfDate: dominosAsOf } = await getDominosCatalog();
    const { comparison, summary } = buildComparison(productsWithHistory, catalogNormalized);
    res.json({
      comparison,
      summary,
      restaurant_url: result.restaurant_url,
      dominosSource,
      dominosAsOf,
      deals: result.deals || [],
      packaging: getPackagingCharge(restaurantName), // null if never manually recorded
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/upload-csv", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  try {
    const content = fs.readFileSync(req.file.path, "utf8");
    const records = parse(content, { columns: true, skip_empty_lines: true, trim: true });
    fs.unlinkSync(req.file.path);

    const products = records
      .map((r) => ({
        name: r.name || r.Name || r.item || r.Item || r.product || r.Product,
        price: parseFloat(r.price || r.Price || r.amount || r.Amount || r.cost || r.Cost),
      }))
      .filter((p) => p.name && !isNaN(p.price));

    if (products.length === 0) {
      return res.status(400).json({ error: 'CSV must have columns named "name" and "price"' });
    }

    const { catalogNormalized, source: dominosSource, asOfDate: dominosAsOf } = await getDominosCatalog();
    const { comparison, summary } = buildComparison(products, catalogNormalized);
    res.json({ comparison, summary, dominosSource, dominosAsOf });
  } catch (e) {
    res.status(500).json({ error: "CSV parse error: " + e.message });
  }
});

app.post("/api/manual-compare", async (req, res) => {
  const { items } = req.body;
  if (!items || items.length === 0) {
    return res.status(400).json({ error: "No products provided" });
  }

  try {
    const { catalogNormalized, source: dominosSource, asOfDate: dominosAsOf } = await getDominosCatalog();
    const { comparison, summary } = buildComparison(items, catalogNormalized);
    res.json({ comparison, summary, dominosSource, dominosAsOf });
  } catch (e) {
    res.status(500).json({ error: "Comparison error: " + e.message });
  }
});

// GET /api/packaging-charges — list everything recorded so far
app.get("/api/packaging-charges", (req, res) => {
  const all = loadPackagingCharges();
  res.json({ entries: Object.values(all).sort((a, b) => a.restaurant.localeCompare(b.restaurant)) });
});

// POST /api/packaging-charges — add or update one entry (manual, user-entered)
app.post("/api/packaging-charges", (req, res) => {
  const { restaurant, charge } = req.body;
  if (!restaurant || charge === undefined || charge === null || isNaN(parseFloat(charge))) {
    return res.status(400).json({ error: "restaurant name and a numeric charge are required" });
  }

  const all = loadPackagingCharges();
  const slug = slugifyRestaurant(restaurant);
  all[slug] = {
    restaurant,
    charge: parseFloat(charge),
    lastChecked: new Date().toISOString().slice(0, 10),
  };
  savePackagingCharges(all);
  res.json({ success: true, entry: all[slug] });
});

// DELETE /api/packaging-charges/:slug — remove an entry
app.delete("/api/packaging-charges/:slug", (req, res) => {
  const all = loadPackagingCharges();
  delete all[req.params.slug];
  savePackagingCharges(all);
  res.json({ success: true });
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on ${HOST}:${PORT}`);
});