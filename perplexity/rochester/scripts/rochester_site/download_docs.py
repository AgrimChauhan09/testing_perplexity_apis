"""
Download the documents linked from rocelec.com pages (white papers, certificates,
quality manuals, test flows, brochures, case studies …) and extract their text.

Input : <dir>/doc_links.json   (written by crawl_site.py)
Output: <dir>/docs/<sha1(url)>.pdf, <dir>/docs.jsonl (url, title, pages, text, linkedFrom)
Resumable: already downloaded / extracted urls are skipped.

Usage: python rochester/scripts/rochester_site/download_docs.py [--dir rochester/data/rochester_site] [--workers 4]
"""
import argparse, concurrent.futures as cf, hashlib, html, json, os, re, sys, time

import pymupdf
import requests

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
S = requests.Session()
S.headers["User-Agent"] = UA


def pdf_links_in_html(body: str):
    out = []
    for rx in (
        r"https://previews\.[^\"'\s<>]*widencdn\.net/preview/[^\"'\s<>]*/pdf/[^\"'\s<>]*",
        r"<(?:iframe|embed|object)[^>]+(?:src|data)=[\"']([^\"']+)[\"']",
        r"href=[\"']([^\"']+\.pdf(?:\?[^\"']*)?)[\"']",
        r"[\"'](https?://[^\"'\s]+\.pdf(?:\?[^\"'\s]*)?)[\"']",
        r"[\"'](https://[^\"'\s]*widen\.net/download/[^\"'\s]+)[\"']",
    ):
        for m in re.finditer(rx, body, re.I):
            u = html.unescape(m.group(1) if m.groups() else m.group(0)).replace("\\u0026", "&").replace("\\/", "/")
            if u.startswith("http"):
                out.append(u)
    seen, res = set(), []
    for u in out:
        if u not in seen:
            seen.add(u)
            res.append(u)
    return res[:6]


def fetch_pdf(url: str):
    queue, tried = [url], set()
    while queue and len(tried) < 8:
        u = queue.pop(0)
        if u in tried:
            continue
        tried.add(u)
        try:
            r = S.get(u, timeout=60, allow_redirects=True)
        except Exception as e:
            continue
        if r.status_code != 200:
            continue
        if r.content[:5] == b"%PDF-":
            return r.content, r.url
        ctype = r.headers.get("content-type", "")
        if "html" in ctype or r.content[:200].lstrip().startswith(b"<"):
            for l in pdf_links_in_html(r.text):
                if l not in tried:
                    queue.append(l)
    return None, None


def pdf_text(data: bytes):
    doc = pymupdf.open(stream=data, filetype="pdf")
    pages = [p.get_text("text") for p in doc]
    meta_title = (doc.metadata or {}).get("title") or ""
    return pages, meta_title


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default="rochester/data/rochester_site")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()
    links = json.load(open(os.path.join(args.dir, "doc_links.json"), encoding="utf-8"))
    os.makedirs(os.path.join(args.dir, "docs"), exist_ok=True)
    out_path = os.path.join(args.dir, "docs.jsonl")
    fail_path = os.path.join(args.dir, "docs_failed.json")
    done = set()
    if os.path.exists(out_path):
        for l in open(out_path, encoding="utf-8"):
            try:
                done.add(json.loads(l)["url"])
            except Exception:
                pass
    todo = [d for u, d in links.items() if u not in done]
    print(f"links {len(links)} done {len(done)} todo {len(todo)}", flush=True)
    failed = {}
    out = open(out_path, "a", encoding="utf-8")

    def job(d):
        u = d["url"]
        data, final = fetch_pdf(u)
        if not data:
            return u, None, "no pdf"
        h = hashlib.sha1(u.encode()).hexdigest()[:16]
        open(os.path.join(args.dir, "docs", f"{h}.pdf"), "wb").write(data)
        try:
            pages, meta_title = pdf_text(data)
        except Exception as e:
            return u, None, f"parse: {e}"
        name = re.sub(r"[-_]+", " ", re.sub(r"[?#].*$", "", u).rstrip("/").split("/")[-1]).strip()
        texts = [t for t in d.get("texts", []) if t and not re.fullmatch(r"(?i)download|view|learn more|read more|pdf|here|click here|download (white paper|pdf|brochure)", t)]
        return u, {
            "url": u,
            "finalUrl": final,
            "file": f"docs/{h}.pdf",
            "sha256": hashlib.sha256(data).hexdigest(),
            "title": (texts[0] if texts else "") or meta_title or name,
            "linkTexts": d.get("texts", []),
            "fileName": name,
            "pdfTitle": meta_title,
            "linkedFrom": d.get("pages", []),
            "pages": pages,
            "chars": sum(len(p) for p in pages),
        }, None

    with cf.ThreadPoolExecutor(args.workers) as ex:
        for i, (u, rec, err) in enumerate(ex.map(job, todo), 1):
            if rec:
                out.write(json.dumps(rec, ensure_ascii=False) + "\n")
                out.flush()
                print(f"[{i}/{len(todo)}] ok {len(rec['pages'])}p {rec['chars']}c {rec['title'][:70]}", flush=True)
            else:
                failed[u] = err
                print(f"[{i}/{len(todo)}] FAIL {err} {u}", flush=True)
    out.close()
    json.dump(failed, open(fail_path, "w", encoding="utf-8"), indent=1)
    print(f"DONE failed={len(failed)}", flush=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
