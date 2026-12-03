"""
Advanced Energy support / policy / company pages → text for the AE Milvus RAG.

Policy-type questions (warranty, terms, returns / RMA, ordering, EOL policy, quality,
ISO certificates, code of conduct, privacy, acquisitions …) had no evidence in the
AE collection (datasheets / manuals only). This crawls the English site pages that
answer them, plus the PDFs those pages link (terms and conditions, certificates …),
skipping PDFs that are already in ae_datasheet_mapping.json (same Kentico GUID).

    python src/advancedEnergy/crawl_ae_site.py [--out ../perplexity/datasheets_AE/site] [--refresh]

Output: <out>/pages.json  [{url, title, kind, sourcePage, sections:[{heading, text, page}]}]
        <out>/html/*.html, <out>/pdfs/*.pdf  (cache; rerun = resume, --refresh refetches)
robots.txt is honoured (contact / gated-content / stock tables are disallowed and never fetched).
"""
import argparse
import hashlib
import html
import json
import re
import sys
import time
import urllib.parse
import urllib.request
import urllib.robotparser
from html.parser import HTMLParser
from pathlib import Path

BASE = "https://www.advancedenergy.com"
UA = "Mozilla/5.0 (compatible; AE-RAG-crawler/1.0)"

# Site pages that answer support / policy / company questions (not product pages,
# not news / events / application marketing pages).
PAGES = [
    "/en-us/support/",
    "/en-us/support/online-order-support/",
    "/en-us/support/sales-technical-support/",
    "/en-us/support/end-of-life-product-support/",
    "/en-us/how-to-buy/",
    "/en-us/store/",
    "/en-us/services/",
    "/en-us/services/advanced-energy-customer-solutions-lab/",
    "/en-us/services/customer-experience-center/",
    "/en-us/services/powerinsight-by-advanced-energy/",
    "/en-us/services/rma-request/",
    "/en-us/services/ae-repair-services-roi-calculator/",
    "/en-us/services/calibration-alignment/",
    "/en-us/services/conversion/",
    "/en-us/services/refurbishments/",
    "/en-us/services/repair/",
    "/en-us/services/retrofit/",
    "/en-us/services/premium-services/",
    "/en-us/services/trade-in/",
    "/en-us/services/upgrades-enhancements/",
    "/en-us/services/used-equipment/",
    "/en-us/global-service-form/",
    "/en-us/terms-and-conditions/",
    "/en-us/terms-of-use/",
    "/en-us/privacy-policy/",
    "/en-us/code-of-conduct/",
    "/en-us/about/supplier-code-of-conduct/",
    "/en-us/corporate-quality/",
    "/en-us/ae-iso-accreditations-and-certificates/",
    "/en-us/decision-rules-for-declaring-tolerance-conformity/",
    "/en-us/about/",
    "/en-us/about/sustainability/",
    "/en-us/sustainability-reports/",
    "/en-us/about/acquired-technologies/",
    "/en-us/about/leadership/",
    "/en-us/about/working-at-advanced-energy/",
    "/en-us/artesyn-and-sl-power-joins-advanced-energy/",
    "/en-us/tegam-service-location-transfer-notice/",
    "/en-us/optimizing-operations-aes-strategic-transition-for-tegam-technologies/",
    "/en-us/trek-and-monroe/",
    "/en-us/u-s-trademarks/",
    "/en-us/design-resources/",
    "/en-us/design-resources/technical-content/",
    "/en-us/design-resources/software/",
    "/en-us/design-resources/tools/",
    "/en-us/pyrometer-manuals/",
    "/en-us/infrawin-software/",
]

KIND_RULES = [
    (r"/applications/", "Application"),
    (r"/products/", "Product category"),
    (r"end-of-life", "EOL policy"),
    (r"terms|privacy|trademark|code-of-conduct|decision-rules", "Policy"),
    (r"quality|iso-", "Quality"),
    (r"support|how-to-buy|store|rma|service-form", "Support"),
    (r"/services/", "Services"),
    (r"sustainab", "Sustainability"),
    (r"design-resources|software|manuals", "Design resources"),
]

# PDFs linked from these pages that are policy / quality / legal documents.
PDF_KEEP = re.compile(
    r"terms|condition|warrant|policy|privacy|conduct|slavery|trafficking|quality|iso|certif|"
    r"rohs|reach|conflict|mineral|export|sustainab|esg|tsca|prop(?:osition)?-?65|statement|"
    r"rma|return|repair|service|tolerance|declaration|ethic|supplier",
    re.I,
)
# --sitemap pages (applications / product categories): their brochures, portfolios and
# white papers answer "what does AE offer for X" questions (datasheets are skipped by GUID).
PDF_KEEP_SITEMAP = re.compile(r"brochure|portfolio|white|paper|e-?book|guide|solution|overview|capabilit|catalog|selector|line\s*card|application", re.I)

# Sitemap mode: every English non-product, non-news page plus the product CATEGORY
# pages (series pages are crawled by crawl_ae_product_pages.py). Theory questions
# ("what types of power supplies", "how does AE support medical design", "24/5 chat")
# are answered only by these pages.
SITEMAP_URL = BASE + "/sitemap-en-us.xml"
SITEMAP_SKIP = re.compile(
    r"/about/news/|/search/|survey|eeo-1|bedienungsanleitungen|/(?:ocp-2023|mdm_2024|apec_2024|indooragcon_2024)/|/global-service-form/",
    re.I,
)


def sitemap_paths(out: Path, refresh=False):
    raw = fetch(SITEMAP_URL, out / "html" / "_sitemap-en-us.xml", refresh).decode("utf-8", "replace")
    urls = [html.unescape(u).strip() for u in re.findall(r"<loc>([^<]+)</loc>", raw)]
    pp_file = out.parent / "product_pages" / "product_pages.json"
    series_urls, series_slugs = set(), set()
    try:
        for pg in json.loads(pp_file.read_text("utf-8")).get("pages", []):
            u = str(pg.get("url") or "").rstrip("/") + "/"
            series_urls.add(u)
            series_slugs.add(u.rstrip("/").rsplit("/", 1)[-1].lower())
    except Exception:
        pass
    keep = []
    for u in urls:
        if not u.startswith(BASE + "/en-us/") or SITEMAP_SKIP.search(u):
            continue
        u = u.rstrip("/") + "/"
        if "/products/" in u:
            # series page (or the same series listed under another category) → product-page crawler
            if u in series_urls or u.rstrip("/").rsplit("/", 1)[-1].lower() in series_slugs:
                continue
        keep.append(u[len(BASE):])
    return keep
NON_ENGLISH = re.compile(r"(?:^|[-_/(])(?:de|zh|cn|ja|jp|ko|kr|fr|it|es)(?:[-_.)]|$)|lang=(?!en)|deutsch|german|chinese|japanese|korean", re.I)

SKIP_TAGS = {"script", "style", "noscript", "svg", "header", "footer", "nav", "form", "button", "iframe", "template"}
BLOCK_TAGS = {"p", "div", "section", "article", "li", "ul", "ol", "table", "tr", "br", "h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "blockquote", "figure", "figcaption"}


class MainText(HTMLParser):
    """Text of <main> split at headings; links collected."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.in_main = 0
        self.skip = 0
        self.heading = None
        self.title = ""
        self.in_title = False
        self.blocks = []  # [(heading, text)]
        self.cur_heading = ""
        self.buf = []
        self.links = []  # (href, text)
        self.link_href = None
        self.link_text = []
        self.cell = False

    def flush(self):
        text = re.sub(r"[ \t ]+", " ", "".join(self.buf))
        text = re.sub(r"\s*\n\s*", "\n", text).strip()
        if text:
            self.blocks.append((self.cur_heading, text))
        self.buf = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "title":
            self.in_title = True
        if tag == "main":
            self.in_main += 1
        if not self.in_main:
            return
        if tag in SKIP_TAGS:
            self.skip += 1
            return
        if self.skip:
            return
        if tag in ("h1", "h2", "h3", "h4"):
            self.flush()
            self.heading = []
        elif tag in ("td", "th"):
            self.buf.append(" | " if self.cell else "")
            self.cell = True
        elif tag == "tr":
            self.buf.append("\n")
            self.cell = False
        elif tag == "li":
            self.buf.append("\n- ")
        elif tag in BLOCK_TAGS:
            self.buf.append("\n")
        if tag == "a" and a.get("href"):
            self.link_href = a["href"]
            self.link_text = []

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if not self.in_main:
            return
        if tag == "main":
            self.in_main -= 1
            self.flush()
            return
        if tag in SKIP_TAGS:
            self.skip = max(0, self.skip - 1)
            return
        if self.skip:
            return
        if tag in ("h1", "h2", "h3", "h4") and self.heading is not None:
            h = re.sub(r"\s+", " ", "".join(self.heading)).strip()
            self.heading = None
            if h:
                self.cur_heading = h
        elif tag in BLOCK_TAGS:
            self.buf.append("\n")
        if tag == "a" and self.link_href:
            self.links.append((self.link_href, re.sub(r"\s+", " ", "".join(self.link_text)).strip()))
            self.link_href = None

    def handle_data(self, data):
        if self.in_title:
            self.title += data
        if not self.in_main or self.skip:
            return
        if self.heading is not None:
            self.heading.append(data)
            return
        self.buf.append(data)
        if self.link_href is not None:
            self.link_text.append(data)


def fetch(url, dest: Path, refresh=False, binary=False):
    if dest.exists() and not refresh and dest.stat().st_size > 0:
        return dest.read_bytes()
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    time.sleep(0.8)
    return data


def kind_for(url):
    for rx, k in KIND_RULES:
        if re.search(rx, url, re.I):
            return k
    return "Company"


def guid_of(url):
    m = re.search(r"/get(?:media|attachment)/([0-9a-f-]{36})/", url, re.I)
    return m.group(1).lower() if m else ""


GENERIC_LINK = re.compile(r"^(?:view|download|read|learn more|click here|open)\b", re.I)
EN_WORDS = re.compile(r"\b(?:the|and|of|to|for|with|is|are|our|we|this|that|or|in|on|by|be)\b", re.I)


def is_english(text):
    words = re.findall(r"[A-Za-z]+", text)
    return bool(words) and len(EN_WORDS.findall(text)) / len(words) > 0.12


def pdf_sections(path: Path):
    import fitz  # PyMuPDF

    out = []
    with fitz.open(str(path)) as doc:
        for i, page in enumerate(doc, start=1):
            t = page.get_text("text")
            t = re.sub(r"[ \t ]+", " ", t)
            t = re.sub(r"\n{3,}", "\n\n", t).strip()
            if len(t) > 40:
                out.append({"heading": "", "text": t, "page": i})
    return out


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    here = Path(__file__).resolve()
    ap.add_argument("--out", default=str(here.parents[3] / "perplexity" / "datasheets_AE" / "site"))
    ap.add_argument("--mapping", default=str(here.parents[3] / "perplexity" / "datasheets_AE" / "ae_datasheet_mapping.json"))
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--cached-pdfs-only", action="store_true", help="linked PDFs only from the local cache (no download); pages are still fetched / cached")
    ap.add_argument("--sitemap", action="store_true", help="also crawl every English applications / services / support / product-category page of the sitemap")
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    rp = urllib.robotparser.RobotFileParser(BASE + "/robots.txt")
    rp.read()
    try:
        known = {str(r.get("guid", "")).lower() for r in json.loads(Path(args.mapping).read_text("utf-8")).get("mapping", [])}
    except Exception:
        known = set()

    docs, pdf_links, failed = [], {}, []
    paths = list(PAGES)
    if args.sitemap:
        extra = [p for p in sitemap_paths(out, args.refresh) if p not in paths]
        print(f"sitemap: +{len(extra)} pages")
        paths += extra
    for path in paths:
        url = BASE + path
        if not rp.can_fetch(UA, url):
            print("robots.txt disallows", url)
            continue
        slug = re.sub(r"[^a-z0-9]+", "_", path.strip("/").lower()) or "home"
        try:
            raw = fetch(url, out / "html" / f"{slug}.html", args.refresh).decode("utf-8", "replace")
        except Exception as e:
            failed.append({"url": url, "error": str(e)})
            print("FAILED", url, e)
            continue
        p = MainText()
        p.feed(raw)
        p.flush()
        title = html.unescape(re.sub(r"\s+", " ", p.title)).split("|")[0].strip() or path
        sections = []
        for heading, text in p.blocks:
            if sections and sections[-1]["heading"] == heading:
                sections[-1]["text"] += "\n" + text
            else:
                sections.append({"heading": heading, "text": text, "page": 0})
        chars = sum(len(s["text"]) for s in sections)
        docs.append({"url": url, "title": title, "kind": kind_for(url), "sourcePage": url, "sections": sections})
        print(f"page {chars:6d} chars  {url}")
        for href, text in p.links:
            full = urllib.parse.urljoin(url, html.unescape(href))
            if not re.search(r"\.pdf(?:$|\?)", full, re.I) or "advancedenergy.com" not in full:
                continue
            name = urllib.parse.unquote(full.split("?")[0].rsplit("/", 1)[-1])
            keep_rx = PDF_KEEP_SITEMAP if path not in PAGES else None
            if not (PDF_KEEP.search(name + " " + text) or (keep_rx and keep_rx.search(name + " " + text))) or NON_ENGLISH.search(name):
                continue
            pdf_links.setdefault(full.split("?")[0], {"url": full, "text": text or name, "sourcePage": url, "kind": kind_for(url)})

    skipped_known = 0
    skipped_lang = 0
    for key, link in pdf_links.items():
        g = guid_of(key)
        if g and g in known:
            skipped_known += 1
            continue
        name = urllib.parse.unquote(key.rsplit("/", 1)[-1])
        dest = out / "pdfs" / (hashlib.sha1(key.encode()).hexdigest()[:10] + "_" + re.sub(r"[^A-Za-z0-9._-]+", "_", name)[-80:])
        try:
            if not rp.can_fetch(UA, link["url"]):
                continue
            if args.cached_pdfs_only and not (dest.exists() and dest.stat().st_size > 0):
                continue
            data = fetch(link["url"], dest, args.refresh, binary=True)
            if not data.startswith(b"%PDF"):
                failed.append({"url": link["url"], "error": "not a PDF"})
                continue
            secs = pdf_sections(dest)
        except Exception as e:
            failed.append({"url": link["url"], "error": str(e)})
            print("FAILED", link["url"], e)
            continue
        if not secs:
            failed.append({"url": link["url"], "error": "no text layer"})
            continue
        if not is_english(" ".join(s["text"] for s in secs[:2])):
            skipped_lang += 1
            continue
        title = re.sub(r"\.pdf$", "", name, flags=re.I).replace("-", " ").replace("_", " ").strip()
        if link["text"] and len(link["text"]) > 6 and not link["text"].lower().endswith(".pdf") and not GENERIC_LINK.match(link["text"]):
            title = link["text"]
        docs.append({"url": link["url"], "title": title, "kind": link["kind"], "sourcePage": link["sourcePage"], "sections": secs, "pdf": True})
        print(f"pdf  {len(secs):3d} pages  {title[:70]}")

    (out / "pages.json").write_text(json.dumps(docs, ensure_ascii=False, indent=1), "utf-8")
    (out / "crawl_report.json").write_text(
        json.dumps({"pages": sum(1 for d in docs if not d.get("pdf")), "pdfs": sum(1 for d in docs if d.get("pdf")),
                    "pdfAlreadyInMapping": skipped_known, "pdfNotEnglish": skipped_lang, "failed": failed, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}, indent=1),
        "utf-8",
    )
    print(f"done: {len(docs)} docs ({skipped_known} linked PDFs already in the datasheet mapping), {len(failed)} failed")


if __name__ == "__main__":
    sys.exit(main())
