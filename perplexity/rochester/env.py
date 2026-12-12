"""Environment loading and path roots (port of pipeline/src/rag/loadEnv.js + config.js RAG_ROOT).

perplexity/.env (shared with the Node platform); rochester/pipeline/.env first when it exists.
Python loads both, never overriding a variable that is already set (same as dotenv override:false).
"""
from __future__ import annotations

import os
import re
from pathlib import Path

from dotenv import load_dotenv

# rochester/env.py → rochester (this package) → perplexity
ROCHESTER_ROOT = Path(__file__).resolve().parent
PY_ROOT = ROCHESTER_ROOT
PERPLEXITY_ROOT = ROCHESTER_ROOT.parent
PIPELINE_ROOT = ROCHESTER_ROOT / "pipeline"  # JS RAG_ROOT
DATA_DIR = ROCHESTER_ROOT / "data"

_loaded = False


def load_env() -> None:
    global _loaded
    if _loaded:
        return
    load_dotenv(PIPELINE_ROOT / ".env", override=False)
    load_dotenv(PERPLEXITY_ROOT / ".env", override=False)
    _loaded = True


load_env()


def env_str(name: str, default: str = "") -> str:
    v = os.environ.get(name)
    return default if v is None else str(v)


def env_num(name: str, default: float) -> float:
    try:
        raw = os.environ.get(name)
        return float(raw) if raw is not None and str(raw).strip() != "" else float(default)
    except ValueError:
        return float(default)


_FALSE = re.compile(r"^(0|false|off|no)$", re.I)
_TRUE = re.compile(r"^(1|true|yes|on)$", re.I)


def env_flag(name: str, default: bool = False) -> bool:
    """True/false env switch. Unset → default."""
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    if _TRUE.match(str(raw).strip()):
        return True
    if _FALSE.match(str(raw).strip()):
        return False
    return default
