import json
import sys
import urllib.request
import urllib.parse
import urllib.error
import time
import random
import os

LAT = float(os.getenv("SWIGGY_LAT", "28.5318623"))
LNG = float(os.getenv("SWIGGY_LNG", "77.3622723"))

CHROME_DEBUG_URL = os.getenv(
    "CHROME_DEBUG_URL",
    "http://127.0.0.1:9222"
).rstrip("/")

SWIGGY_COOKIE_FILE = os.getenv(
    "SWIGGY_COOKIE_FILE",
    ""
).strip()
# & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-debug"

#  mimics different real browsers
USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36 Edg/118.0.2088.76",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
]

def get_headers(cookie_str):
    """Returns headers with a randomly picked user agent each time."""
    return {
        "accept": "application/json, text/plain, */*",
        "accept-language": "en-IN,en;q=0.9,hi;q=0.8",
        "accept-encoding": "gzip, deflate",
        "content-type": "application/json",
        "user-agent": random.choice(USER_AGENTS),
        "referer": "https://www.swiggy.com/",
        "origin": "https://www.swiggy.com",
        "__fetch_req__": "true",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "cookie": cookie_str,
    }

def random_delay(min_sec=1.0, max_sec=3.0):
    """Random delay between requests to avoid rate limiting."""
    delay = random.uniform(min_sec, max_sec)
    print(f"[Scraper] Waiting {delay:.1f}s...", file=sys.stderr)
    time.sleep(delay)

#  GET COOKIES FROM CHROME VIA REMOTE DEBUGGING PORT
#  Chrome must be running with: --remote-debugging-port=9222
def get_cookies_from_chrome():
    """
    Connects to Chrome's remote debugging port and extracts
    all swiggy.com cookies automatically. No manual work needed.
    """
    if SWIGGY_COOKIE_FILE:
        try:
            with open(
                SWIGGY_COOKIE_FILE,
                "r",
                encoding="utf-8"
            ) as cookie_file:
                cookie_str = cookie_file.read().strip()

            if cookie_str.lower().startswith("cookie:"):
                cookie_str = cookie_str.split(":", 1)[1].strip()

            if not cookie_str:
                raise RuntimeError("Swiggy cookie file is empty")

            print(
                f"[Scraper] Using Swiggy cookies from {SWIGGY_COOKIE_FILE}",
                file=sys.stderr
            )

            return cookie_str

        except Exception as e:
            raise RuntimeError(
                f"Could not read Swiggy cookie file: {e}"
            )
    import socket, struct, base64

    # Step 1: get a page websocket URL from Chrome 
    try:
        raw = urllib.request.urlopen(
            f"{CHROME_DEBUG_URL}/json",
            timeout=3
        ).read()
        pages = json.loads(raw)
    except Exception as e:
        raise RuntimeError(
            f"Cannot connect to Chrome debug port: {e}\n"
            "Make sure Chrome is running with --remote-debugging-port=9222\n"
            "Run: chrome.exe --remote-debugging-port=9222 --user-data-dir=C:\\chrome-debug"
        )

    ws_url = None
    for p in pages:
        if p.get("type") == "page" and p.get("webSocketDebuggerUrl"):
            ws_url = p["webSocketDebuggerUrl"]
            break

    if not ws_url:
        raise RuntimeError("No usable Chrome page found on debug port")

    #  Step 2: connect via WebSocket 
    ws_url_stripped = ws_url.replace("ws://", "")
    host, path = ws_url_stripped.split("/", 1)
    path = "/" + path
    hostname, port = host.split(":")
    port = int(port)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(10)
    sock.connect((hostname, port))

    key = base64.b64encode(b"swiggy_cookie_key").decode()
    handshake = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {host}\r\n"
        f"Upgrade: websocket\r\n"
        f"Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        f"Sec-WebSocket-Version: 13\r\n\r\n"
    )
    sock.send(handshake.encode())

    response = b""
    while b"\r\n\r\n" not in response:
        response += sock.recv(1024)

    # Step 3: send CDP command to get cookies
    def ws_send(sock, message):
        data = json.dumps(message).encode()
        length = len(data)
        mask = b'\x00\x00\x00\x00'
        if length < 126:
            header = bytes([0x81, 0x80 | length]) + mask
        elif length < 65536:
            header = bytes([0x81, 0xFE]) + struct.pack(">H", length) + mask
        else:
            header = bytes([0x81, 0xFF]) + struct.pack(">Q", length) + mask
        sock.send(header + data)

    def ws_recv(sock):
        header = b""
        while len(header) < 2:
            header += sock.recv(2 - len(header))
        payload_len = header[1] & 0x7F
        if payload_len == 126:
            ext = sock.recv(2)
            payload_len = struct.unpack(">H", ext)[0]
        elif payload_len == 127:
            ext = sock.recv(8)
            payload_len = struct.unpack(">Q", ext)[0]
        payload = b""
        while len(payload) < payload_len:
            chunk = sock.recv(payload_len - len(payload))
            if not chunk:
                break
            payload += chunk
        return json.loads(payload.decode("utf-8"))

    ws_send(sock, {"id": 1, "method": "Network.getAllCookies", "params": {}})

    result = None
    for _ in range(10):
        msg = ws_recv(sock)
        if msg.get("id") == 1:
            result = msg
            break

    sock.close()

    if not result or "result" not in result:
        raise RuntimeError("Could not get cookies from Chrome")

    all_cookies = result["result"]["cookies"]
    swiggy_cookies = {
        c["name"]: c["value"]
        for c in all_cookies
        if "swiggy" in c.get("domain", "")
    }

    if not swiggy_cookies:
        raise RuntimeError(
            "No Swiggy cookies in Chrome. Visit swiggy.com in Chrome first, then retry."
        )

    cookie_str = "; ".join(f"{k}={v}" for k, v in swiggy_cookies.items())
    print(f"[Scraper] Got {len(swiggy_cookies)} Swiggy cookies from Chrome", file=sys.stderr)
    return cookie_str
#  CORE SCRAPER
class SessionExpiredError(Exception):
    pass


def fetch_url(url, cookie_str, retries=3):
    import gzip
    import zlib

    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers=get_headers(cookie_str)
            )

            with urllib.request.urlopen(req, timeout=20) as resp:
                status = getattr(resp, "status", 200)
                raw_bytes = resp.read()
                encoding = resp.headers.get(
                    "Content-Encoding",
                    ""
                ).lower()

            if "gzip" in encoding:
                raw = gzip.decompress(raw_bytes).decode(
                    "utf-8",
                    errors="replace"
                )
            elif "deflate" in encoding:
                raw = zlib.decompress(raw_bytes).decode(
                    "utf-8",
                    errors="replace"
                )
            else:
                raw = raw_bytes.decode(
                    "utf-8",
                    errors="replace"
                )

            raw = raw.lstrip("\ufeff").strip()

            if not raw:
                if status == 202:
                    if attempt == retries:
                        raise RuntimeError(
                            "Swiggy menu request remained pending after all retries"
                        )

                    wait = random.uniform(5, 8)

                    print(
                        f"[Scraper] Swiggy returned HTTP 202. "
                        f"Retrying in {wait:.1f}s...",
                        file=sys.stderr
                    )

                    time.sleep(wait)
                    continue

                raise RuntimeError(
                    f"Swiggy returned an empty response (HTTP {status})"
                )

            if raw.startswith("<"):
                raise SessionExpiredError(
                    "Swiggy returned HTML — session expired"
                )

            if not raw.startswith(("{", "[")):
                raise RuntimeError(
                    f"Swiggy returned a non-JSON response "
                    f"(HTTP {status}): {raw[:150]}"
                )

            return json.loads(raw)

        except SessionExpiredError:
            raise

        except urllib.error.HTTPError as e:
            body = e.read().decode(
                "utf-8",
                errors="replace"
            ).strip()

            error = RuntimeError(
                f"Swiggy HTTP {e.code}: "
                f"{body[:150] or e.reason}"
            )

            if attempt == retries:
                raise error

            wait = random.uniform(
                2 ** attempt,
                2 ** attempt + 2
            )

            print(
                f"[Scraper] Attempt {attempt} failed: "
                f"{error}. Retrying in {wait:.1f}s...",
                file=sys.stderr
            )

            time.sleep(wait)

        except Exception as e:
            if attempt == retries:
                raise

            wait = random.uniform(
                2 ** attempt,
                2 ** attempt + 2
            )

            print(
                f"[Scraper] Attempt {attempt} failed: "
                f"{e}. Retrying in {wait:.1f}s...",
                file=sys.stderr
            )

            time.sleep(wait)


def search_restaurants(query, cookie_str):
    encoded = urllib.parse.quote(query)
    url = (
        f"https://www.swiggy.com/dapi/restaurants/search/v3"
        f"?lat={LAT}&lng={LNG}&str={encoded}"
        f"&trackingId=undefined&submitAction=ENTER&queryUniqueId=1"
    )
    print(f"[Scraper] Search URL: {url}", file=sys.stderr)
    return fetch_url(url, cookie_str)


def fetch_menu(restaurant_id, cookie_str):
    url = (
        f"https://www.swiggy.com/dapi/menu/pl"
        f"?page-type=REGULAR_MENU"
        f"&complete-menu=true"
        f"&lat={LAT}"
        f"&lng={LNG}"
        f"&restaurantId={restaurant_id}"
        f"&catalog_qa=undefined"
        f"&isMenuUx4=true"
        f"&submitAction=ENTER"
    )

    print(f"[Scraper] Menu URL: {url}", file=sys.stderr)

    return fetch_url(
        url,
        cookie_str,
        retries=6
    )


def extract_restaurant_id(search_data, query):
    def get_words(text):
        cleaned = "".join(
            char.lower() if char.isalnum() else " "
            for char in text
        )
        return set(cleaned.split())

    query_words = get_words(query)
    query_parts = query.lower().split()

    brand_phrase = (
        " ".join(query_parts[:2])
        if len(query_parts) >= 2
        else query_parts[0]
    )

    candidates = []

    def add_candidate(info):
        name = str(info.get("name", "")).strip()
        restaurant_id = str(info.get("id", "")).strip()

        if not name or not restaurant_id:
            return

        name_lower = name.lower()
        name_words = get_words(name)

        score = len(query_words.intersection(name_words))

        if brand_phrase and brand_phrase in name_lower:
            score += 100

        if score > 0:
            candidates.append({
                "score": score,
                "id": restaurant_id,
                "name": name,
                "info": info
            })

    try:
        cards = search_data.get("data", {}).get("cards", [])

        for card in cards:
            restaurants = (
                card.get("groupedCard", {})
                .get("cardGroupMap", {})
                .get("RESTAURANT", {})
                .get("cards", [])
            )

            for restaurant in restaurants:
                info = (
                    restaurant
                    .get("card", {})
                    .get("card", {})
                    .get("info", {})
                )
                add_candidate(info)

            direct_info = (
                card.get("card", {})
                .get("card", {})
                .get("info", {})
            )
            add_candidate(direct_info)

        if not candidates:
            return None, None

        best = max(
            candidates,
            key=lambda item: item["score"]
        )

        print(
            f"[Scraper] Found: {best['name']} "
            f"(ID: {best['id']})",
            file=sys.stderr
        )

        with open(
            "debug_restaurant_info.json",
            "w",
            encoding="utf-8"
        ) as file:
            json.dump(
                best["info"],
                file,
                indent=2
            )

        return best["id"], best["name"]

    except Exception as e:
        print(
            f"[Scraper] Error extracting ID: {e}",
            file=sys.stderr
        )
        return None, None


def extract_menu_items(menu_data):
    products = []
    try:
        cards = menu_data.get("data", {}).get("cards", [])
        for card in cards:
            grouped = (
                card.get("groupedCard", {})
                    .get("cardGroupMap", {})
                    .get("REGULAR", {})
                    .get("cards", [])
            )
            for g in grouped:
                cd = g.get("card", {}).get("card", {})
                for item in cd.get("itemCards", []):
                    info = item.get("card", {}).get("info", {})
                    name = info.get("name", "")
                    list_price = info.get("price", 0) or info.get("defaultPrice", 0)
                    final_price_raw = info.get("finalPrice")
                    has_offer = final_price_raw is not None and final_price_raw != list_price
                    is_bestseller = "bestseller" in info.get("menuFilterIds", [])
                    if name and list_price:
                        products.append({
                            "name": name,
                            # price = what the customer actually pays (post-discount if an offer exists)
                            "price": round((final_price_raw if has_offer else list_price) / 100, 2),
                            "originalPrice": round(list_price / 100, 2) if has_offer else None,
                            "hasOffer": has_offer,
                            "isBestseller": is_bestseller,
                        })
                for cat in cd.get("categories", []):
                    for item in cat.get("itemCards", []):
                        info = item.get("card", {}).get("info", {})
                        name = info.get("name", "")
                        list_price = info.get("price", 0) or info.get("defaultPrice", 0)
                        final_price_raw = info.get("finalPrice")
                        has_offer = final_price_raw is not None and final_price_raw != list_price
                        is_bestseller = "bestseller" in info.get("menuFilterIds", [])
                        if name and list_price:
                            products.append({
                                "name": name,
                                "price": round((final_price_raw if has_offer else list_price) / 100, 2),
                                "originalPrice": round(list_price / 100, 2) if has_offer else None,
                                "hasOffer": has_offer,
                                "isBestseller": is_bestseller,
                            })
    except Exception as e:
        print(f"[Scraper] Menu extract error: {e}", file=sys.stderr)

    seen = set()
    unique = []
    for p in products:
        key = p["name"].lower().strip()
        if key not in seen and p["price"] > 0:
            seen.add(key)
            unique.append(p)
    return unique


def extract_deals(menu_data):
    """
    Extracts the restaurant's "Deals for you" carousel (the offerCollectionWidget
    GridWidget). Most entries here are actually generic bank/payment-card offers
    (e.g. "10% off with Visa") that show up on almost every restaurant — those are
    flagged as isRestaurantSpecific=False so they don't get mistaken for the
    competitor's own pricing strategy. Only offers with no couponCode (e.g. a
    restaurant's own "Deal of the Day") are treated as genuinely restaurant-specific.
    """
    deals = []
    try:
        cards = menu_data.get("data", {}).get("cards", [])
        for card in cards:
            if "groupedCard" in card:
                continue
            inner = card.get("card", {}).get("card", {})
            if not str(inner.get("id", "")).startswith("offerCollectionWidget"):
                continue

            offers = (
                inner.get("gridElements", {})
                    .get("infoWithStyle", {})
                    .get("offers", [])
            )
            for o in offers:
                info = o.get("info", {})
                coupon_code = info.get("couponCode")
                deals.append({
                    "header": info.get("header", ""),
                    "description": info.get("description", ""),
                    "offerTag": info.get("offerTag"),
                    "couponCode": coupon_code,
                    "isRestaurantSpecific": coupon_code is None,
                })
    except Exception as e:
        print(f"[Scraper] Deals extract error: {e}", file=sys.stderr)
    return deals


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"success": False, "error": "No query provided", "products": []}))
        sys.exit(1)

    query = " ".join(sys.argv[1:])

    print(
        f"[Scraper] Query: {query}",
        file=sys.stderr
    )

    try:
        cookie_str = get_cookies_from_chrome()

        # Small delay before first request
        random_delay(0.5, 1.5)
        search_data = search_restaurants(query, cookie_str)
        restaurant_id, restaurant_name = extract_restaurant_id(
            search_data,
            query
        )

        if not restaurant_id:
            print(json.dumps({
                "success": False,
                "error": f"Could not find '{query}' on Swiggy. Try a shorter name like 'Pizza Hut'",
                "products": []
            }))
            return

        print(f"[Scraper] Restaurant: {restaurant_name} (ID: {restaurant_id})", file=sys.stderr)

        # Delay between search and menu fetch
        random_delay(1.5, 3.0)
        menu_data = fetch_menu(restaurant_id, cookie_str)
        products = extract_menu_items(menu_data)
        deals = extract_deals(menu_data)

        print(f"[Scraper] Found {len(products)} items, {len(deals)} deals", file=sys.stderr)

        if products:
            print(json.dumps({
                "success": True,
                "products": products,
                "deals": deals,
                "restaurant_name": restaurant_name,
                "restaurant_url": f"https://www.swiggy.com/restaurants/{restaurant_id}"
            }))
        else:
            print(json.dumps({
                "success": False,
                "error": "Menu found but no items extracted.",
                "products": []
            }))

    except RuntimeError as e:
        print(f"[Scraper] Setup error: {e}", file=sys.stderr)
        print(json.dumps({"success": False, "error": str(e), "products": []}))

    except Exception as e:
        print(f"[Scraper] Error: {e}", file=sys.stderr)
        print(json.dumps({"success": False, "error": str(e), "products": []}))


if __name__ == "__main__":
    main()