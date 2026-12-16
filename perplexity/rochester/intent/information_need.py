"""Generic "information need" extraction (port of server/intent/rochesterInformationNeed.js)."""
from __future__ import annotations

from ..shared.part_numbers import extract_part_candidates
from ..util.jsre import escape, replace, rx, split, test

DOCUMENT_RE = r"\b(?:datasheets?|data\s*sheets?|pdfs?|documentation|docs?)\b"
HAS_DOCUMENT_RE = rx(r"\b(?:datasheets?|data\s*sheets?|pdfs?)\b", "i")
SOURCE_PHRASE_RE = r"\b(?:cite|citing|citation|according\s+to|based\s+on|referenc(?:e|ing)|as\s+(?:the\s+|a\s+)?(?:source|reference)|with\s+(?:a\s+)?(?:source|link|citation)s?|from|per|using|link(?:\s+to)?|attach(?:ed)?)\b"

STOPWORDS = set((
    "a an the this that these those it its it's they them their there here of for to in on at by with from "
    "and or but also as is are was were be been being am do does did done have has had having can could will would "
    "shall should may might must please kindly thanks thank you your yours me my mine i we us our i'm i'd "
    "send show give get share provide need want looking look find fetch pull open view download see let "
    "tell know check confirm include including just only some any all each every exact exactly precise "
    "part parts component components device devices chip chips mpn opn sku number item product "
    "about more details detail info information overview summary brief rochester rocelec "
    "official latest manufacturer vendor source sources link links reference cite citation answer question "
    "so then now again too very really ok okay hey hi hello what's what which who whom whose where when why use").split())
GENERIC_PROFILE_WORDS = set("spec specs specification specifications parameters characteristics features datasheet".split(" "))


def _strip_part_numbers(text: str, extra_parts=None) -> str:
    out = f" {text} "
    for p in [*extract_part_candidates(text, max=8), *(extra_parts or [])]:
        if p:
            out = replace(out, escape(str(p)), " ", "gi")
    return out


def _strip_document_references(text: str) -> str:
    out = replace(text, r"(?:\b[A-Z][A-Za-z&.-]*\s+){1,3}(?=(?:datasheets?|data\s*sheets?|pdfs?)\b)", " ", "g")
    out = replace(out, DOCUMENT_RE, " ", "gi")
    return replace(out, SOURCE_PHRASE_RE, " ", "gi")


def extract_information_need(question: str = "", part_hints=None) -> dict:
    raw = str(question or "").strip()
    mentions_document = bool(HAS_DOCUMENT_RE.search(raw))
    text = _strip_document_references(_strip_part_numbers(raw, part_hints or []))
    tokens = []
    for t in split(replace(text.lower(), r"[“”\"`]", " ", "g"), r"[^a-z0-9()+\-./°µΩ%]+", "i"):
        t = replace(t, r"^[^a-z0-9µΩ°]+|[^a-z0-9µΩ%)]+$", "", "gi")
        if t and (len(t) >= 2 or test(r"\d", t)) and t not in STOPWORDS:
            tokens.append(t)
    terms = list(dict.fromkeys(tokens))
    generic = bool(terms) and all(t in GENERIC_PROFILE_WORDS for t in terms)
    return {"terms": terms, "text": " ".join(terms), "generic": generic, "mentionsDocument": mentions_document}


def has_specific_information_need(question: str = "", part_hints=None) -> bool:
    need = extract_information_need(question, part_hints)
    return bool(need["terms"]) and not need["generic"]


def is_document_cited_as_evidence(question: str = "", part_hints=None) -> bool:
    if not HAS_DOCUMENT_RE.search(str(question or "")):
        return False
    return has_specific_information_need(question, part_hints)


PART_PROFILE_RAG_TERMS = "recommended operating conditions supply voltage package absolute maximum ratings datasheet"


def build_part_scoped_rag_query(named_part: str = "", question: str = "", part_hints=None) -> str:
    part = str(named_part or "").strip()
    need = extract_information_need(question, ([part] if part else []) if part_hints is None else part_hints)
    if not part:
        return need["text"] or str(question or "").strip()
    if not need["terms"] or need["generic"]:
        return f"{part} {PART_PROFILE_RAG_TERMS}"
    return f"{part} {need['text']} datasheet"
