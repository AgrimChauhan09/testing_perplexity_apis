"""Post-process model output so answers read like a direct assistant (port of server/shared/assistantVoice.js)."""
from __future__ import annotations

from ..node_platform.client_config import clean_third_party_phrasing
from ..util.jsre import replace, test

NOT_VERIFIED_IN_SOURCES = "not verified in retrieved sources"
_NV = f"{NOT_VERIFIED_IN_SOURCES}."


def _keep_if_verb(m) -> str:
    whole, off = m.string, m.start()
    return m.group(0) if test(r"\b(?:is|are|was|were|be|been|being)\s*$", whole[max(0, off - 10):off], "i") else ""


REPLACEMENTS = [
    (r"^\*\*Verdict:\*\*\s*", "gim", ""),
    (r"\n\*\*Verdict:\*\*[^\n]*", "gi", ""),
    (r"\bI couldn't find this information on Rochester Electronics'?s? website\.?", "gi", "I couldn't find that information."),
    (r"\bI couldn't find (?:a |the )?datasheet for this part on Rochester Electronics'?s? website\.?", "gi", "I couldn't find a datasheet for this part."),
    (r"\bI couldn't find further specifications([^\n]*?)\s+on [^.\n]+\.", "gi", "I couldn't find further specifications$1."),
    (r"\bI could not find further specifications([^\n]*?)\s+on [^.\n]+\.", "gi", "I could not find further specifications$1."),
    (r"\bNo additional ([^.\n]+?) (?:are |is )?provided on (?:the )?[^.\n]+\.", "gi", "I could not find additional $1."),
    (r"\bNot specified in available (?:[^.(|\n]|\.(?=\d))+\.?", "gi", _NV),
    (r"\bI could not find that specification\.?", "gi", _NV),
    (r"\bNot found in the retrieved datasheet evidence\.?", "gi", _NV),
    (r"\bnot (?:stated|specified|published|listed) in (?:the )?(?:retrieved |available )?(?:snippets?|search results?|catalogue|documentation|excerpts?|datasheet)(?:[^.(|\n]|\.(?=\d))*\.?", "gi", _NV),
    (r"\b(?:According to|Based on) (?:the )?(?:search results?|website|source|API|snippets?)[^,.\n]*[,.\s]*", "gi", ""),
    (r"\bThe (?:search results?|snippets?|catalogue (?:record|snippet)) (?:show|indicate|state)s? that\s+", "gi", ""),
    (r"\b(?:The )?website does not provide\b", "gi", "I could not find"),
    (r"\b(?:the )?Rochester (?:Electronics )?product page (?:shows|does not (?:show|provide|list)|states)\s*", "gi", ""),
    (r"\b(?:on|from) the (?:Rochester )?(?:product|source) page[,.]?\s*", "gi", ""),
    (r"\bis listed in Rochester Electronics'?s? [^.\n]+\.\s*The part is\b", "gi", "is"),
    (r"\bis listed in Rochester Electronics'?s? [^.\n]+\.\s*(?=It is|It'?s|[A-Z]{2,}\d)", "gi", ""),
    (r"\s*\blisted in (?:the )?[^.\n]+?\s+catalog(?:ue)?\b(?=\s*[,.;]|\s*$)", "gi", _keep_if_verb),
    (r"\band the listed price is\b", "gi", "and is listed at"),
    (r"\bI found (?:this |that )?on Rochester Electronics'?s? website[,.]?\s*", "gi", ""),
    (r"\bfrom (?:the )?retrieved (?:context|data|results?|evidence)[,.]?\s*", "gi", ""),
    (r"\b(?:in|from) the (?:extracted )?excerpts\b", "gi", "in the datasheet"),
    (r"\b(?:the )?available datasheet evidence\b", "gi", "the datasheet"),
    (r"\bretrieved (?:datasheet )?evidence\b", "gi", "datasheet information"),
    (r"\bThe retrieved records show\b", "gi", "The available information shows"),
    (r"\bAvailability is inconsistent across the retrieved records:\b", "gi", "Availability is inconsistent in the available information:"),
    (r"\bRochester states[,]?\s*", "gi", ""),
    (r"\bthe product page shows[,]?\s*", "gi", ""),
]


def _collapse(text="") -> str:
    out = replace(str(text), r"[ \t]{2,}", " ", "g")
    out = replace(out, r"\n{3,}", "\n\n", "g")
    out = replace(out, r"^\s+([.,;:])", "$1", "gm")
    out = replace(out, r"\s+([.,;:!?])", "$1", "g")
    return out.strip()


def naturalize_assistant_voice(text: str = "", _options=None) -> str:
    out = clean_third_party_phrasing(str(text or ""))
    for pat, flags, rep in REPLACEMENTS:
        out = replace(out, pat, rep, flags)
    return _collapse(out)
