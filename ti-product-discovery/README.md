# Texas Instruments — product datasheet discovery (POC)

Mirrors `rochester-product-discovery/` layout: **catalog mapping → PDF files → RAG later**.

## Scope (current phase)

1. Filter Rochester Commerce catalogue exports for **Manufacturer = Texas Instruments (`TIS`)**.
2. Write `output/datasheet_urls.json` for the shared PDF downloader.
3. Download validated PDFs into `datasheets/` (hash-named files, same as Rochester).

Embedding / chunking / Chroma ingest will be added in a later phase.

## Prerequisites

Run Rochester discovery first (or point `--input` at any compatible `products.json` / `product_datasheet_mapping.json`):

```bash
cd ../rochester-product-discovery
npm run discover:ldo
```

## Commands

```bash
cd ti-product-discovery
npm run extract
npm run download:pdfs:smoke   # first 10 URLs
npm run download:pdfs         # all extracted URLs
```

### Options

```bash
node src/extractFromCatalog.js --input ../rochester-product-discovery/output/product_datasheet_mapping.json
node src/extractFromCatalog.js --limit 50
```

## Outputs (gitignored)

| Path | Purpose |
|------|---------|
| `output/texas_instruments_datasheet_mapping.json` | MPN → URL rows |
| `output/datasheet_urls.json` | Input for downloader |
| `datasheets/*.pdf` | Downloaded PDFs |
| `output/datasheet_download_*.json` | Download run metadata (from Rochester downloader) |

## Notes

- Catalogue **manufacturer field stays as Rochester stores it** (`TIS`); this package only filters and downloads.
- Datasheet URLs may be Widen, TI.com, or other hosts resolved by `rochester-product-discovery/src/resolveDatasheetUrl.js`.
