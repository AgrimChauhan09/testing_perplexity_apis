"""
Find text that is in a PDF's text layer but NOT visible on the page.

Miller MMIC datasheets are built from older datasheet templates: the old part
number / title ("MM241PD … 1-BIT DIGITAL CONTROL ATTENUATOR 0.5-18GHz") is still
in the content stream, painted over by an opaque box and the new title. pdf.js
returns it as normal text, so chunks of MM3011 would name another part and a
wrong frequency range.

A span is hidden when it is fully transparent / render-mode invisible, or when
an opaque filled shape drawn LATER in the content stream covers >= 80 % of its
box. By default only page margins (header band, footer band, right sidebar) are
considered — that is where the template leftovers live; in the page body chart
fills drawn after axis titles gave false positives.

Writes <out>/<stem>.hidden.json:
  { sha256, version, pages: { "<n>": [ {text, x0, y0, x1, y1} ] } }
with boxes in PDF user space (bottom-left origin, same space as pdf.js
item.transform), consumed by extractPdfPages (options.hiddenSpans).

  python tools/hidden_text/find_hidden_text.py --pdf-dir DIR --out DIR [--workers 6] [--all-regions]
"""
import argparse
import glob
import hashlib
import json
import os
import sys
import warnings
from multiprocessing import Pool

warnings.filterwarnings("ignore")
import fitz  # PyMuPDF

fitz.TOOLS.mupdf_display_errors(False)
VERSION = "h1"
HEADER_BAND = 100  # pt from the top
FOOTER_BAND = 30  # pt from the bottom
SIDEBAR_BAND = 45  # pt from the right edge


def in_margin(bb, W, H):
    return bb.y1 < HEADER_BAND or bb.y0 > H - FOOTER_BAND or bb.x0 > W - SIDEBAR_BAND


def hidden_spans(page, all_regions=False):
    W, H = page.rect.width, page.rect.height
    fills = [d for d in page.get_drawings() if d.get("fill") is not None and (d.get("fill_opacity") or 1) >= 0.99]
    to_user = ~page.transformation_matrix
    out = []
    for sp in page.get_texttrace():
        text = "".join(chr(c[0]) for c in sp["chars"]).strip()
        if not text:
            continue
        bb = fitz.Rect(sp["bbox"])
        if bb.is_empty:
            continue
        if not all_regions and not in_margin(bb, W, H):
            continue
        hidden = sp.get("opacity", 1) == 0 or sp.get("type") == 3
        if not hidden:
            area = bb.get_area()
            for d in fills:
                if d["seqno"] > sp["seqno"]:
                    inter = bb & d["rect"]
                    if not inter.is_empty and inter.get_area() >= 0.8 * area:
                        hidden = True
                        break
        if hidden:
            u = bb * to_user
            u.normalize()
            out.append({"text": text, "x0": round(u.x0, 2), "y0": round(u.y0, 2), "x1": round(u.x1, 2), "y1": round(u.y1, 2)})
    return out


def process(args):
    path, out_dir, all_regions = args
    stem = os.path.splitext(os.path.basename(path))[0]
    target = os.path.join(out_dir, f"{stem}.hidden.json")
    with open(path, "rb") as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    try:
        with open(target, encoding="utf-8") as f:
            old = json.load(f)
        if old.get("sha256") == sha and old.get("version") == VERSION and old.get("allRegions") == all_regions:
            return stem, sum(len(v) for v in old["pages"].values()), "cached"
    except Exception:
        pass
    try:
        doc = fitz.open(path)
        pages = {}
        for i, page in enumerate(doc):
            spans = hidden_spans(page, all_regions)
            if spans:
                pages[str(i + 1)] = spans
        side = {"sha256": sha, "version": VERSION, "allRegions": all_regions, "pages": pages}
        with open(target, "w", encoding="utf-8") as f:
            json.dump(side, f, ensure_ascii=False)
        return stem, sum(len(v) for v in pages.values()), "ok"
    except Exception as e:  # noqa: BLE001
        return stem, 0, f"error: {e}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--all-regions", action="store_true")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    files = sorted(glob.glob(os.path.join(a.pdf_dir, "**", "*.pdf"), recursive=True))
    with Pool(a.workers) as pool:
        res = pool.map(process, [(f, a.out, a.all_regions) for f in files], chunksize=8)
    errors = [r for r in res if r[2].startswith("error")]
    with_hidden = [r for r in res if r[1]]
    summary = {
        "pdfs": len(res),
        "withHiddenText": len(with_hidden),
        "hiddenSpans": sum(r[1] for r in res),
        "cached": sum(1 for r in res if r[2] == "cached"),
        "errors": [{"stem": r[0], "error": r[2]} for r in errors],
    }
    with open(os.path.join(a.out, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=1)
    print(json.dumps({k: v for k, v in summary.items() if k != "errors"} | {"errors": len(errors)}))
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
