"""
Advanced Energy product (series) pages → product-level facts for the RAG.

The AE RAG had only PDFs. Product-page claims (GaN, USB-C PD3.0, dual MOPP, Type BF,
DoE Level VII, lifecycle "Active", key specifications) never reached the answer, so a
cross reference of SLE100 said "GaN / PD not verified". This crawls every series page
of the crawler catalogue and keeps: name, lifecycle status, tagline, overview,
Features, Benefits and the Specifications key/values (not "Related Products" — those
are other models).

    python src/advancedEnergy/crawl_ae_product_pages.py [--refresh] [--workers 4]

Output: perplexity/datasheets_AE/product_pages/product_pages.json (+ html/ cache).
"""
import argparse
import concurrent.futures as cf
import hashlib
import html
import json
import re
import sys
import time
import urllib.request
from pathlib import Path

UA = "Mozilla/5.0 (compatible; AE-RAG-crawler/1.0)"
STATUS_WORDS = re.compile(r"^(Active|Last Time Buy|Not (?:Recommended )?for New Designs?|NRND|End of Life|EOL|Obsolete|Discontinued|Preliminary|Coming Soon|Mature)$", re.I)
SECTION_STOP = re.compile(r"^(Featured Resources|Technical Documentation|Insights & Studies|Technical Videos|Related Products|Related Applications|Stock Check|Support|24/5 Support Available|Videos)$", re.I)
JUMP = {"Jump to section", "Features", "Specifications", "Stock Check", "Technical Documentation", "Videos", "Support", "Back to top"}


def page_lines(raw: str):
    m = re.search(r"<main.*?</main>", raw, re.S)
    t = m.group(0) if m else raw
    t = re.sub(r"<(script|style|svg|noscript|template)[^>]*>.*?</\1>", "", t, flags=re.S)
    t = re.sub(r"<(h[1-6]|li|p|tr|div|br|dt|dd|span class=\"[^\"]*label[^\"]*\")[^>]*>", "\n", t)
    t = re.sub(r"<[^>]+>", " ", t)
    t = html.unescape(t)
    out = []
    for l in t.split("\n"):
        l = re.sub(r"\s+", " ", l).strip()
        if l:
            out.append(l)
    return out


def parse(raw: str, url: str):
    lines = page_lines(raw)
    # Breadcrumb "Home / Products / … / NAME" then (optional "new") NAME, status, tagline.
    try:
        i = len(lines) - 1 - lines[::-1].index("/") if "/" in lines[:40] else 0
    except ValueError:
        i = 0
    # Header (before "Jump to section"): [tariff note] [brand™] NAME, STATUS, TAGLINE,
    # "Stock Check" — anchor on the status line, else on "Stock Check".
    end = lines.index("Jump to section") if "Jump to section" in lines[: i + 40] else min(len(lines), i + 20)
    head = lines[i + 1 : end]
    crumb_name = head[0] if head else ""
    s_idx = next((k for k, l in enumerate(head) if STATUS_WORDS.match(l)), -1)
    stock = next((k for k, l in enumerate(head) if l in ("Stock Check", "Contact Sales", "Datasheet")), len(head))
    if s_idx >= 0:
        status = head[s_idx]
        name = next((head[k] for k in range(s_idx - 1, -1, -1) if head[k].lower() != "new"), crumb_name)
        tagline = head[s_idx + 1] if s_idx + 1 < stock else ""
    else:
        status = ""
        tagline = head[stock - 1] if stock >= 2 and len(head[stock - 1]) < 120 else ""
        name = head[stock - 2] if stock >= 2 and tagline else crumb_name
    if name.lower() == "new" or len(name) > 80:
        name = crumb_name
    # Overview = first long paragraph before "Jump to section".
    overview = ""
    for l in lines[i + 1 : i + 40]:
        if l == "Jump to section":
            break
        if len(l) > 120:
            overview = l
            break

    def section(title):
        try:
            start = [k for k, l in enumerate(lines) if l == title]
            # skip the "Jump to section" menu entry: take the occurrence followed by content
            for s in start:
                items = []
                for l in lines[s + 1 :]:
                    if l in ("Benefits", "Specifications", "Features") and l != title or SECTION_STOP.match(l) or l in ("All Specifications", "Collapse Specifications"):
                        break
                    if l in JUMP:
                        items = None
                        break
                    items.append(l)
                if items:
                    return items
        except Exception:
            pass
        return []

    features = section("Features")
    benefits = section("Benefits")
    spec_lines = section("Specifications")
    specs = []
    k = 0
    while k < len(spec_lines):
        l = spec_lines[k]
        if l.endswith(":") and k + 1 < len(spec_lines):
            specs.append([l[:-1].strip(), spec_lines[k + 1]])
            k += 2
        elif ":" in l and not l.endswith(":"):
            a, b = l.split(":", 1)
            specs.append([a.strip(), b.strip()])
            k += 1
        else:
            k += 1
    return {"url": url, "name": name, "status": status, "tagline": tagline, "overview": overview, "features": features[:40], "benefits": benefits[:30], "specifications": specs[:60]}


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    here = Path(__file__).resolve()
    ae = here.parents[3] / "perplexity" / "datasheets_AE"
    ap = argparse.ArgumentParser()
    ap.add_argument("--catalog", default=str(ae / "ae_datasheet_catalog.json"))
    ap.add_argument("--out", default=str(ae / "product_pages"))
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()
    out = Path(args.out)
    (out / "html").mkdir(parents=True, exist_ok=True)
    pages = json.loads(Path(args.catalog).read_text("utf-8"))["pages"]
    seen, todo = set(), []
    for p in pages:
        slug = p["pageUrl"].rstrip("/").rsplit("/", 1)[-1].lower()
        if slug in seen:
            continue
        seen.add(slug)
        todo.append(p)

    def work(p):
        url = p["pageUrl"]
        dest = out / "html" / (hashlib.sha1(url.encode()).hexdigest()[:16] + ".html")
        try:
            if dest.exists() and not args.refresh and dest.stat().st_size > 1000:
                raw = dest.read_text("utf-8", "replace")
            else:
                req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
                with urllib.request.urlopen(req, timeout=60) as r:
                    raw = r.read().decode("utf-8", "replace")
                dest.write_text(raw, "utf-8")
                time.sleep(0.4)
            rec = parse(raw, url)
            rec["series"] = p.get("series") or ""
            rec["seriesTitle"] = p.get("seriesTitle") or ""
            rec["categoryPath"] = (p.get("category") or {}).get("path") or []
            rec["datasheetGuids"] = [d.get("guid") for d in p.get("datasheets") or [] if d.get("guid")]
            return rec, None
        except Exception as e:
            return None, {"url": url, "error": str(e)}

    recs, fails = [], []
    with cf.ThreadPoolExecutor(max_workers=args.workers) as ex:
        for n, (rec, err) in enumerate(ex.map(work, todo), 1):
            if rec:
                recs.append(rec)
            if err:
                fails.append(err)
            if n % 50 == 0:
                print(f"[ae-pages] {n}/{len(todo)}", flush=True)
    recs.sort(key=lambda r: r["url"])
    (out / "product_pages.json").write_text(json.dumps({"generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "count": len(recs), "failures": fails, "pages": recs}, ensure_ascii=False, indent=1), "utf-8")
    with_feat = sum(1 for r in recs if r["features"] or r["specifications"])
    print(f"[ae-pages] done: {len(recs)} pages ({with_feat} with features/specs), {len(fails)} failed")


if __name__ == "__main__":
    main()
