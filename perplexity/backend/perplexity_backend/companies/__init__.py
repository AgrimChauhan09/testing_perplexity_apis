"""Company registry (port of server/companies.js): client_id → company chat module.
Each company's Python package lives in its own folder (`<company>/py`) and is put on sys.path here."""
from __future__ import annotations

import importlib
import sys
from pathlib import Path

PERPLEXITY_ROOT = Path(__file__).resolve().parents[3]

# client_id → (folder with the python package, module exposing `handle_chat`)
COMPANY_MODULES = {
    "rochester-electronics": (PERPLEXITY_ROOT / "rochester" / "py", "perplexity_backend.companies.rochester"),
}


def company_module_for(client_id: str):
    entry = COMPANY_MODULES.get(str(client_id or ""))
    if not entry:
        return None
    folder, mod = entry
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))
    return importlib.import_module(mod)
