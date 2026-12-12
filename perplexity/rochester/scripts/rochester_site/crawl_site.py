"""
Crawl rocelec.com (Salesforce LWR, client-rendered) + knowledge.rocelec.com (HubSpot KB)
and save the text of every non-product page, so Rochester policy / company / service
questions are answered from our own index instead of the Perplexity Search API.

Output (default rochester/data/rochester_site/):
  pages.jsonl      one JSON per page: url, title, h1, breadcrumb, text, docLinks, crawledAt
  doc_links.json   every document link found (Widen PDFs: white papers, certificates, flows …)
  crawl_state.json done / failed urls (resume: rerun the same command)

Usage:
  python rochester/scripts/rochester_site/crawl_site.py [--out rochester/data/rochester_site] [--workers 3] [--max 1500]
"""
import argparse, asyncio, json, os, re, sys, time, urllib.request
from urllib.parse import urlsplit, urlunsplit

from playwright.async_api import async_playwright

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
SITEMAPS = [
    "https://www.rocelec.com/sitemap-view-1.xml",
    "https://www.rocelec.com/sitemap-managedcontent-sfdc_cms__news-1.xml",
]
EXTRA_SEEDS = [
    "https://knowledge.rocelec.com/knowledge",
    "https://www.rocelec.com/",
]
# Product / listing / account pages: the catalogue + datasheet RAG already cover them.
SKIP_RE = re.compile(
    r"/(?:product|category|search|login|cart|checkout|s|secur|account|my-account|order|treegrid|newsletter-thank-you|global-search|sfsites)(?:/|$)|\.(?:png|jpe?g|gif|svg|css|js|ico|zip)$",
    re.I,
)
DOC_RE = re.compile(r"widen\.net/s/|widencdn\.net/|\.pdf(?:$|\?)|/hubfs/.+\.pdf", re.I)

EXTRACT_JS = r"""
() => {
  const root = document.querySelector('main') || document.body;
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','SVG','TEMPLATE','IFRAME','BUTTON','INPUT','SELECT','FORM']);
  const BLOCK = /^(P|DIV|SECTION|ARTICLE|LI|UL|OL|H[1-6]|TR|TABLE|BR|HEADER|FOOTER|DD|DT|BLOCKQUOTE|FIGCAPTION|NAV|ASIDE)$/;
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 3) { out.push(n.nodeValue); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName;
    if (SKIP.has(tag)) return;
    if (n.id && /cookie|Cybot/i.test(n.id)) return;
    const cls = (n.className && n.className.baseVal === undefined) ? String(n.className) : '';
    if (/cookie|cybot|breadcrumb-hidden|slds-assistive-text|visually-hidden|sr-only/i.test(cls)) return;
    const block = BLOCK.test(tag);
    if (/^H[1-6]$/.test(tag)) out.push('\n\n' + '#'.repeat(Number(tag[1])) + ' ');
    else if (tag === 'LI') out.push('\n- ');
    else if (tag === 'TD' || tag === 'TH') out.push(' | ');
    else if (block) out.push('\n');
    if (n.shadowRoot) for (const c of n.shadowRoot.childNodes) walk(c);
    for (const c of n.childNodes) walk(c);
    if (block) out.push('\n');
  };
  walk(root);
  const text = out.join('').replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const links = [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href, text: (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\s+/g,' ').trim().slice(0,200) }));
  const h1 = (root.querySelector('h1') || {}).innerText || '';
  const crumbs = [...document.querySelectorAll('nav[aria-label*=readcrumb] a, .breadcrumb a, [class*=breadcrumb] a')].map(a => a.innerText.trim()).filter(Boolean);
  const meta = (document.querySelector('meta[name=description]') || {}).content || '';
  return { title: document.title, h1: h1.trim(), crumbs, meta, text, links };
}
"""


def norm_url(u: str) -> str:
    p = urlsplit(u.strip())
    if p.scheme not in ("http", "https"):
        return ""
    host = p.netloc.lower()
    if host == "rocelec.com":
        host = "www.rocelec.com"
    path = re.sub(r"/+$", "", p.path) or "/"
    query = ""
    return urlunsplit(("https", host, path, query, ""))


def in_scope(u: str) -> bool:
    p = urlsplit(u)
    if p.netloc == "www.rocelec.com":
        return not SKIP_RE.search(p.path)
    if p.netloc == "knowledge.rocelec.com":
        return p.path.startswith("/knowledge") and not SKIP_RE.search(p.path)
    return False


def sitemap_urls():
    urls = []
    for sm in SITEMAPS:
        req = urllib.request.Request(sm, headers={"User-Agent": UA})
        xml = urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "replace")
        urls += re.findall(r"<loc>([^<]+)</loc>", xml)
    return urls


async def render(ctx, url):
    pg = await ctx.new_page()
    try:
        await pg.goto(url, wait_until="domcontentloaded", timeout=60000)
        last, stable = -1, 0
        for _ in range(25):
            await pg.wait_for_timeout(800)
            n = await pg.evaluate("() => (document.querySelector('main')||document.body).innerText.length")
            if n == last and n > 200:
                stable += 1
                if stable >= 2:
                    break
            else:
                stable = 0
            last = n
        # Accordions / "read more" inside the main region (FAQ, knowledge articles).
        try:
            await pg.evaluate(
                """() => { const m = document.querySelector('main') || document.body;
                  m.querySelectorAll('[aria-expanded=false]').forEach(e => { try { e.click(); } catch (_) {} });
                  m.querySelectorAll('details').forEach(d => d.open = true); }"""
            )
            await pg.wait_for_timeout(600)
        except Exception:
            pass
        data = await pg.evaluate(EXTRACT_JS)
        final = pg.url
        return data, final
    finally:
        await pg.close()


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="rochester/data/rochester_site")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--max", type=int, default=1500)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    pages_path = os.path.join(args.out, "pages.jsonl")
    state_path = os.path.join(args.out, "crawl_state.json")
    docs_path = os.path.join(args.out, "doc_links.json")

    state = {"done": [], "failed": {}}
    if os.path.exists(state_path):
        state = json.load(open(state_path, encoding="utf-8"))
    done = set(state["done"])
    docs = json.load(open(docs_path, encoding="utf-8")) if os.path.exists(docs_path) else {}

    queue, seen = [], set(done)
    for u in sitemap_urls() + EXTRA_SEEDS:
        n = norm_url(u)
        if n and in_scope(n) and n not in seen:
            seen.add(n)
            queue.append(n)
    print(f"seeds {len(queue)} (done before {len(done)})", flush=True)

    out_f = open(pages_path, "a", encoding="utf-8")
    lock = asyncio.Lock()
    counter = {"n": 0, "active": 0}

    async with async_playwright() as p:
        browser = await p.chromium.launch()
        ctx = await browser.new_context(user_agent=UA, viewport={"width": 1366, "height": 2000})
        # Cookie banner (Cookiebot) off: pre-set consent so it does not cover the content.
        await ctx.add_cookies([{"name": "CookieConsent", "value": "{stamp:%27-1%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1}", "domain": ".rocelec.com", "path": "/"}])
        # Images / fonts / media are not needed for text.
        await ctx.route(re.compile(r".*\.(png|jpe?g|gif|webp|svg|woff2?|ttf|mp4|webm)(\?.*)?$", re.I), lambda r: r.abort())

        async def worker(wid):
            while True:
                async with lock:
                    if counter["n"] >= args.max or (not queue and counter["active"] == 0):
                        return
                    url = queue.pop(0) if queue else None
                    if url:
                        counter["n"] += 1
                        counter["active"] += 1
                        idx = counter["n"]
                if not url:
                    await asyncio.sleep(1)  # other workers may still add links
                    continue
                try:
                    await handle(url, idx)
                finally:
                    async with lock:
                        counter["active"] -= 1

        async def handle(url, idx):
            if True:
                data, err = None, ""
                for attempt in range(2):
                    try:
                        data, final = await render(ctx, url)
                        break
                    except Exception as e:
                        err = str(e)[:200]
                        await asyncio.sleep(2)
                if data is None:
                    async with lock:
                        state["failed"][url] = err
                    print(f"[{idx}] FAIL {url} {err}", flush=True)
                    return
                text = data["text"]
                rec = {
                    "url": url,
                    "finalUrl": norm_url(final) or url,
                    "title": data["title"],
                    "h1": data["h1"],
                    "breadcrumb": data["crumbs"],
                    "metaDescription": data["meta"],
                    "text": text,
                    "docLinks": [],
                    "crawledAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                }
                new_links = []
                for l in data["links"]:
                    href = l["href"].strip()
                    if DOC_RE.search(href):
                        key = href.split("#")[0]
                        rec["docLinks"].append({"url": key, "text": l["text"]})
                        d = docs.setdefault(key, {"url": key, "texts": [], "pages": []})
                        if l["text"] and l["text"] not in d["texts"]:
                            d["texts"].append(l["text"])
                        if url not in d["pages"]:
                            d["pages"].append(url)
                        continue
                    n = norm_url(href)
                    if n and in_scope(n):
                        new_links.append(n)
                async with lock:
                    out_f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                    out_f.flush()
                    done.add(url)
                    state["done"] = sorted(done)
                    added = 0
                    for n in new_links:
                        if n not in seen:
                            seen.add(n)
                            queue.append(n)
                            added += 1
                    if idx % 10 == 0:
                        json.dump(state, open(state_path, "w", encoding="utf-8"))
                        json.dump(docs, open(docs_path, "w", encoding="utf-8"), indent=1, ensure_ascii=False)
                print(f"[{idx}] {len(text):6d} chars  +{added:3d} links  q={len(queue)}  {url}", flush=True)

        await asyncio.gather(*(worker(i) for i in range(args.workers)))
        await browser.close()
    out_f.close()
    json.dump(state, open(state_path, "w", encoding="utf-8"))
    json.dump(docs, open(docs_path, "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    print(f"DONE pages={len(done)} failed={len(state['failed'])} docLinks={len(docs)} queueLeft={len(queue)}", flush=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    asyncio.run(main())
