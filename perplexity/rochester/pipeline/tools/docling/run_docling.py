"""
Docling table extraction for triage-flagged pages (hybrid pipeline).

  python run_docling.py --jobs jobs.json --out OUT_DIR [--workers 4] [--threads 3] [--table-mode accurate|fast]

jobs.json: [{"pdf": "<abs path>", "stem": "<file stem>", "sha256": "<pdf sha256>", "pages": [3, 4, 7]}]

Only the listed pages are converted (contiguous runs), text layer only (no
OCR — our pipeline OCRs garbled / scanned pages itself). Per document writes
OUT_DIR/<stem>.tables.json:
  {"sha256", "signature", "pages", "tables": [{"page", "bbox": {"l","b","r","t"}, "md"}]}
bbox is in PDF points with a bottom-left origin (same space as pdf.js).
Existing sidecars with the same sha256 are skipped (resumable).
Also writes OUT_DIR/<stem>.md (debug view) and appends OUT_DIR/timings.jsonl.
"""
import argparse
import json
import os
import sys
import time
from multiprocessing import Pool

_conv = None
_args = None


def _init(args):
    global _args
    _args = args
    os.environ.setdefault("OMP_NUM_THREADS", str(args.threads))
    import torch

    torch.set_num_threads(args.threads)


def _converter():
    global _conv
    if _conv is not None:
        return _conv
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import AcceleratorOptions, PdfPipelineOptions, TableFormerMode
    from docling.document_converter import DocumentConverter, PdfFormatOption

    o = PdfPipelineOptions()
    o.do_ocr = False
    o.do_table_structure = True
    o.table_structure_options.mode = TableFormerMode.ACCURATE if _args.table_mode == "accurate" else TableFormerMode.FAST
    o.table_structure_options.do_cell_matching = True
    o.generate_page_images = False
    o.generate_picture_images = False
    o.do_picture_classification = False
    o.do_picture_description = False
    o.do_formula_enrichment = False
    o.do_code_enrichment = False
    o.accelerator_options = AcceleratorOptions(num_threads=_args.threads, device="cpu")
    # A few PDFs hang Docling's layout stage; stop a run after this many seconds
    # (pages done so far are kept; the rest of the document stays pdf.js-only).
    o.document_timeout = float(os.environ.get("DOCLING_DOC_TIMEOUT", "300"))
    _conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=o)})
    return _conv


def _runs(pages):
    # Consecutive pages are converted together, at most DOCLING_MAX_RUN_PAGES
    # per run (default 2): document_timeout applies to one conversion, and a
    # 13-page run of dense tables (SEI datasheets) timed out and lost tables.
    max_run = max(1, int(os.environ.get("DOCLING_MAX_RUN_PAGES", "2")))
    runs = []
    for p in sorted(set(pages)):
        if runs and p == runs[-1][1] + 1 and runs[-1][1] - runs[-1][0] + 1 < max_run:
            runs[-1][1] = p
        else:
            runs.append([p, p])
    return runs


def _run(job):
    out = _args.out
    side_path = os.path.join(out, job["stem"] + ".tables.json")
    try:
        with open(side_path, encoding="utf-8") as f:
            old = json.load(f)
            # Skip only when the sidecar is for these bytes AND already covers
            # every page asked now (an empty / narrower sidecar is redone).
            if old.get("sha256") == job["sha256"] and set(job["pages"]) <= set(old.get("pages") or []):
                return {"stem": job["stem"], "skipped": True}
    except (OSError, ValueError):
        pass
    t0 = time.time()
    try:
        conv = _converter()
        tables, md_parts = [], []
        for a, b in _runs(job["pages"]):
            doc = conv.convert(job["pdf"], page_range=(a, b)).document
            for t in doc.tables:
                if not t.prov:
                    continue
                prov = t.prov[0]
                page = doc.pages.get(prov.page_no)
                if page is None:
                    continue
                bb = prov.bbox.to_bottom_left_origin(page_height=page.size.height)
                md = t.export_to_markdown(doc=doc)
                tables.append({"page": prov.page_no, "bbox": {"l": bb.l, "b": bb.b, "r": bb.r, "t": bb.t}, "md": md})
            for p in sorted(doc.pages.keys()):
                md_parts.append(f"<!-- page {p} -->\n" + doc.export_to_markdown(page_no=p))
        side = {
            "sha256": job["sha256"],
            "signature": f"{job['sha256'][:12]}:{_args.table_mode}:{','.join(map(str, sorted(job['pages'])))}",
            "pages": sorted(job["pages"]),
            "tables": tables,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        with open(side_path + ".tmp", "w", encoding="utf-8", newline="\n") as f:
            json.dump(side, f)
        os.replace(side_path + ".tmp", side_path)
        with open(os.path.join(out, job["stem"] + ".md"), "w", encoding="utf-8", newline="\n") as f:
            f.write("\n\n".join(md_parts))
        rec = {"stem": job["stem"], "pages": len(job["pages"]), "tables": len(tables), "seconds": round(time.time() - t0, 2)}
    except Exception as e:  # keep going; pdf.js output is used for this document
        rec = {"stem": job["stem"], "error": f"{type(e).__name__}: {e}", "seconds": round(time.time() - t0, 2)}
    with open(os.path.join(out, "timings.jsonl"), "a", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(rec) + "\n")
    return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--threads", type=int, default=3)
    ap.add_argument("--table-mode", default="accurate", choices=["accurate", "fast"])
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    with open(args.jobs, encoding="utf-8") as f:
        jobs = json.load(f)
    jobs.sort(key=lambda j: -len(j["pages"]))  # long jobs first: no idle tail
    t0 = time.time()
    if not jobs:
        print("nothing to do", flush=True)
        return 0
    with Pool(max(1, min(args.workers, len(jobs))), initializer=_init, initargs=(args,)) as pool:
        for i, rec in enumerate(pool.imap_unordered(_run, jobs), 1):
            print(f"[{i}/{len(jobs)}] {json.dumps(rec)}", flush=True)
    print(f"done in {time.time() - t0:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
