# onsemi — product datasheet discovery (POC)

Same layout as `ti-product-discovery/` and `rochester-product-discovery/`.

```bash
cd onsemi-product-discovery
npm run extract
npm run download:pdfs:smoke
```

Filters Rochester catalogue rows for **onsemi** manufacturer codes (`ONSEMI`, `ON`, etc.) without altering stored manufacturer labels.

PDF download reuses `../rochester-product-discovery/src/downloadDatasheets.js`. Chunking/embeddings come later.
