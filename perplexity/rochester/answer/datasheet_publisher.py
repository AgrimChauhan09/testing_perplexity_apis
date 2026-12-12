"""Who published the indexed datasheet vs who the catalogue says makes the part
(port of server/answer/rochesterDatasheetPublisher.js)."""
from __future__ import annotations

from ..util.jsre import find_all, rx, test

VENDOR_GROUPS = [
    ("Texas Instruments", r"texas instruments|www\.ti\.com|national semiconductor|www\.national\.com|burr[- ]brown|unitrode"),
    ("onsemi", r"on semiconductor|\bonsemi\b|www\.onsemi\.com|semiconductor components industries|fairchild|www\.fairchildsemi\.com"),
    ("Analog Devices", r"analog devices|www\.analog\.com|linear technology|www\.linear\.com|maxim integrated|www\.maximintegrated\.com|maxim-ic"),
    ("STMicroelectronics", r"stmicroelectronics|www\.st\.com"),
    ("NXP", r"\bnxp\b|www\.nxp\.com|freescale|philips semiconductors|nexperia|www\.nexperia\.com"),
    ("Infineon", r"infineon|www\.infineon\.com|international rectifier|www\.irf\.com|cypress semiconductor|www\.cypress\.com"),
    ("Microchip", r"microchip technology|www\.microchip\.com|\batmel\b|www\.atmel\.com|microsemi|supertex"),
    ("Renesas", r"renesas|www\.renesas\.com|intersil|www\.intersil\.com|integrated device technology|dialog semiconductor"),
    ("Toshiba", r"toshiba"),
    ("Vishay", r"vishay|siliconix"),
    ("Diodes", r"diodes incorporated|www\.diodes\.com|zetex"),
    ("ROHM", r"\brohm\b|www\.rohm\.com"),
    ("Broadcom", r"broadcom|avago"),
    ("Allegro", r"allegro microsystems"),
    ("Littelfuse", r"littelfuse"),
    ("Panasonic", r"panasonic"),
]
_GROUPS = [(name, rx(p, "gi")) for name, p in VENDOR_GROUPS]


def vendor_group_of(name: str = "") -> str:
    s_ = str(name or "").strip()
    if not s_:
        return ""
    if test(r"^(?:ti|tis)$", s_, "i"):
        return "Texas Instruments"
    if test(r"^(?:adi)$", s_, "i"):
        return "Analog Devices"
    if test(r"^(?:st)$", s_, "i"):
        return "STMicroelectronics"
    for gname, r in _GROUPS:
        if r.search(s_):
            return gname
    return ""


def datasheet_publisher_of(text: str = "") -> str:
    s_ = str(text or "")
    counts = sorted(({"name": n, "n": len(find_all(r, s_))} for n, r in _GROUPS), key=lambda c: -c["n"])
    top, nxt = counts[0], counts[1]
    if top["n"] < 2 or top["n"] <= 2 * nxt["n"]:
        return ""
    return top["name"]


def datasheet_publisher_note(part: str = "", catalogue_manufacturer: str = "", datasheet_text: str = "") -> str:
    want = vendor_group_of(catalogue_manufacturer)
    have = datasheet_publisher_of(datasheet_text)
    if not part or not want or not have or want == have:
        return ""
    return (
        f"DATASHEET IDENTITY: Rochester's catalogue lists {part} as a {catalogue_manufacturer} part, but the indexed datasheet in the excerpts was published by {have} (or a company it acquired) for the same generic device. "
        f"Say this once near the top: the values below come from the {have} datasheet of that family, and {catalogue_manufacturer}'s own datasheet for {part} can differ (limits, packages, test conditions). "
        f"Do not present the {have} limits as guaranteed for the {catalogue_manufacturer} part, and do not attribute this datasheet to {catalogue_manufacturer}."
    )
