import dotenv from "dotenv";
import path from "node:path";

import { RAG_ROOT } from "./config.js";

/** Project `.env` first; optional shared keys from perplexity/.env (no override). */
dotenv.config({ path: path.join(RAG_ROOT, ".env") });
dotenv.config({ path: path.join(RAG_ROOT, "..", "perplexity", ".env"), override: false });
