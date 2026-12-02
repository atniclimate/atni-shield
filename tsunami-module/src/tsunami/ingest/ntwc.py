"""NTWC / PTWC public tsunami messages -> contract `official_status`.

parse_bulletin(text) is a pure function. fetch_official_status(cache=...) polls
several routes for the same bulletin and keeps the newest message.

Binding rule: official status wins and this module never lowers it. The parser
is conservative. When the text could mean two levels it takes the higher one.
A cancellation or an all-clear is reported only when the bulletin text itself
says so. Times come only from the bulletin (WMO header plus the bulletin's own
date line); the clock is never used for a record time.
"""
from __future__ import annotations

import html as _html
import json
import re
from datetime import datetime, timedelta

from .common import (BULLETIN_STALE_S, REGIONS, UTC, age_seconds, higher, iso_z,
                     parse_iso, rank, to_float)

NWS_PRODUCT_URL = ("https://forecast.weather.gov/product.php?site=NWS&issuedby=AK1"
                   "&product=TSU&format=txt&version=1&glossary=0")
PAAQ_ATOM_URL = "https://www.tsunami.gov/events/xml/PAAQAtom.xml"
NWS_API_TSU_LIST_URL = "https://api.weather.gov/products/types/TSU"
NWS_API_PRODUCT_URL = "https://api.weather.gov/products/%s"
TSUNAMI_GOV_EVENTS = "https://www.tsunami.gov/events/"

KEY_NWS_PRODUCT = "ntwc_nws_product_v1.html"
KEY_PAAQ_ATOM = "ntwc_paaq_atom.xml"
KEY_NWS_API_LIST = "ntwc_nws_api_tsu_list.json"

ALERT_LEVELS = ("warning", "advisory", "watch")

# Hours east of UTC for the zone abbreviations that appear in bulletins.
TZ_OFFSETS = {
    "UTC": 0, "GMT": 0, "Z": 0,
    "AKST": -9, "AKDT": -8, "PST": -8, "PDT": -7, "MST": -7, "MDT": -6,
    "HST": -10, "HAST": -10, "HDT": -9, "HADT": -9, "SST": -11, "CHST": 10,
}
MONTHS = {m: i + 1 for i, m in enumerate(
    ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"))}

# Coast order used to fill a "from X to Y" range between two named regions.
COAST_ORDER = ("CA", "OR", "WA", "BC", "AK")

_STATE_PATTERNS = (
    ("AK", re.compile(r"alaska|aleutian|pribilof|kodiak", re.I), re.compile(r"\bAK\b")),
    ("BC", re.compile(r"british\s+columbia|vancouver\s+island|haida\s+gwaii|juan\s+de\s+fuca", re.I),
     re.compile(r"\bBC\b|\bB\.C\.")),
    ("WA", re.compile(r"washington|\bwash\.|juan\s+de\s+fuca|puget\s+sound|(?<!british\s)columbia\s+river", re.I),
     re.compile(r"\bWA\b")),
    ("OR", re.compile(r"oregon|\bore\.|(?<!british\s)columbia\s+river", re.I), None),
    ("CA", re.compile(r"california|\bcal\.|\bcalif\.", re.I), re.compile(r"\bCA\b")),
)

_WMO_RE = re.compile(r"^\s*(WE[A-Z]{2}\d{2})\s+([A-Z]{4})\s+(\d{2})(\d{2})(\d{2})\b", re.M)
# P-VTEC string, e.g. /O.NEW.PAAQ.TS.Y.0021.261130T0415Z-000000T0000Z/
VTEC_RE = re.compile(
    r"/([A-Z])\.([A-Z]{3})\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\.(\d{6}T\d{4}Z)-(\d{6}T\d{4}Z)/")
_MSG_NO_RE = re.compile(
    r"Tsunami\s+(?:Message|Information\s+Statement|Statement)\s+Number\s+(\d+)", re.I)
_ISSUED_RE = re.compile(
    r"^[ \t]*(\d{3,4})\s+(AM|PM)\s+([A-Za-z]{1,5})\s+([A-Za-z]{3})\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})[ \t]*$",
    re.M)
_HEADLINE_RE = re.compile(r"^[ \t]*\.\.\.(.+?)\.\.\.[ \t]*$", re.M | re.S)
_AREA_HEAD_RE = re.compile(
    r"^[ \t]*Tsunami\s+(Warning|Advisory|Watch)\s+in\s+Effect(?:\s+for)?\s*[;:.]?[ \t]*$", re.I)
_CANCEL_HEAD_RE = re.compile(
    r"^[ \t]*Tsunami\s+(Warning|Advisory|Watch)\s+(?:is\s+|has\s+been\s+)?Cancel+ed(?:\s+for)?\s*[;:.]?[ \t]*$",
    re.I)
_CANCEL_SENTENCE_RE = re.compile(
    r"Tsunami\s+(Warning|Advisory|Watch)\s+(?:is|has\s+been|was)\s+(?:now\s+)?cancel+ed\s+for\s+(.+)",
    re.I | re.S)
_IN_EFFECT_MENTION_RE = re.compile(r"Tsunami\s+(Warning|Advisory|Watch)\s+(?:remains\s+)?in\s+Effect", re.I)
_BULLET_RE = re.compile(r"^[ \t]*\*[ \t]+(.*\S)?[ \t]*$")
_DASHES_RE = re.compile(r"^[ \t]*-{3,}[ \t-]*$")
_RULE_RE = re.compile(r"^-{3,}$")
_FORECAST_ROW_RE = re.compile(
    r"^(?P<site>[^\s*].*?)\s{2,}(?P<hhmm>\d{3,4})\s+(?P<tz>[A-Za-z]{1,5})\s+"
    r"(?P<mon>[A-Za-z]{3})\s+(?P<day>\d{1,2})[ \t]*$")
_OBS_ROW_RE = re.compile(
    r"^(?P<site>[^\s*].*?)\s{2,}(?P<hhmm>\d{3,4})\s+(?P<tz>[A-Za-z]{1,5})\s+"
    r"(?:(?P<mon>[A-Za-z]{3})\s+(?P<day>\d{1,2})|(?P<mm>\d{1,2})-(?P<dd>\d{1,2}))\s+"
    r"(?P<h>\d+(?:\.\d+)?)\s*(?P<unit>ft|feet|foot|meters|meter|m|cm|inches|inch|in)\.?[ \t]*$", re.I)
_FINAL_RE = re.compile(
    r"will\s+be\s+the\s+(?:final|last)|final\s+(?:tsunami\s+)?(?:message|statement|product)"
    r"|last\s+(?:tsunami\s+)?(?:message|statement)"
    r"|no\s+further\s+(?:messages|information|products|statements)", re.I)
_TEST_RE = re.compile(r"THIS\s+IS\s+A\s+TEST|TEST\s+MESSAGE|FOR\s+TEST\s+PURPOSES|\bTEST\.\.\.TEST\b")
_INFO_STATEMENT_RE = re.compile(r"TSUNAMI\s+INFORMATION\s+STATEMENT", re.I)
_UNDER_EVAL_RE = re.compile(r"being\s+evaluated|under\s+evaluation|to\s+be\s+determined|not\s+yet\s+known", re.I)
_NO_THREAT_RE = re.compile(
    r"no\s+tsunami\s+threat|no\s+threat|no\s+tsunami\s+danger|no\s+longer\s+a\s+threat", re.I)

_ATOM_LINK_RE = re.compile(
    r'href="(https://www\.tsunami\.gov/events/([A-Z]{4})/(\d{4})/(\d{2})/(\d{2})/'
    r'([A-Za-z0-9]+)/(\d+)/([A-Z0-9]+)/[A-Z0-9]+\.txt)"')
_ATOM_TITLE_RE = re.compile(r"<title>\s*Tsunami\s+\w+(?:\s+\w+)?\s+Number\s+(\d+)\s*</title>", re.I)
_ATOM_UPDATED_RE = re.compile(r"<updated>\s*([^<\s]+)\s*</updated>")


# ---------------------------------------------------------------------------
# text helpers


def extract_bulletin_text(body: str) -> str:
    """Bulletin text from an NWS product page (<pre> element) or plain text."""
    if body is None:
        return ""
    if "<pre" in body.lower():
        m = re.search(r"<pre[^>]*>(.*?)</pre>", body, re.S | re.I)
        if m:
            inner = re.sub(r"<[^>]+>", "", m.group(1))
            return _html.unescape(inner).replace("\r\n", "\n").replace("\r", "\n")
        return ""
    return body.replace("\r\n", "\n").replace("\r", "\n")


def _collapse(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def states_named(text: str) -> list:
    """Region codes (AK, BC, WA, OR, CA) named in an alert-area text.

    Deliberately coarse and inclusive. A "from X to Y" range that names two
    regions also covers the regions between them along the coast.
    """
    found = set()
    for code, insensitive, sensitive in _STATE_PATTERNS:
        if insensitive.search(text) or (sensitive is not None and sensitive.search(text)):
            found.add(code)
    if len(found) >= 2 and re.search(r"\bfrom\b.*\bto\b", text, re.I | re.S):
        idx = [COAST_ORDER.index(c) for c in found]
        found.update(COAST_ORDER[min(idx):max(idx) + 1])
    return [c for c in REGIONS if c in found]


def _split_sections(lines):
    """Map of section title -> body lines. A title is the line above a dashed rule."""
    sections = {}
    current = None
    for i, line in enumerate(lines):
        if i + 1 < len(lines) and _RULE_RE.match(lines[i + 1]) and line.strip() \
                and not _BULLET_RE.match(line) and line.strip() == line.strip().upper() \
                and not line.startswith((" ", "\t")) and "  " not in line.strip():
            title = re.sub(r"\s+-\s+UPDATED\s*$", "", line.strip())
            current = title
            sections.setdefault(current, [])
            continue
        if current is not None:
            if _DASHES_RE.match(line) and not sections[current]:
                continue
            sections[current].append(line)
    return sections


def _find_section(sections, *needles):
    for title, body in sections.items():
        if all(n in title for n in needles):
            return body
    return None


def _bullets(lines):
    """Bulleted items (" * text" plus indented continuation lines), whitespace collapsed."""
    out = []
    current = None
    for line in lines:
        m = _BULLET_RE.match(line)
        if m:
            if current is not None:
                out.append(_collapse(current))
            current = m.group(1) or ""
        elif current is not None and line.strip() and line.startswith((" ", "\t")):
            current += " " + line.strip()
        else:
            if current is not None:
                out.append(_collapse(current))
            current = None
    if current is not None:
        out.append(_collapse(current))
    return [b for b in out if b]


def _bullet_block(lines, start):
    """Bullets that follow an area heading at lines[start]; returns (bullets, next index)."""
    i = start
    bullets = []
    current = None
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            if current is not None:
                bullets.append(_collapse(current))
                current = None
            i += 1
            continue
        m = _BULLET_RE.match(line)
        if m:
            if current is not None:
                bullets.append(_collapse(current))
            current = m.group(1) or ""
        elif current is not None and line.startswith((" ", "\t")):
            current += " " + line.strip()
        else:
            break
        i += 1
    if current is not None:
        bullets.append(_collapse(current))
    return [b for b in bullets if b], i


# ---------------------------------------------------------------------------
# times


def _hhmm(text):
    n = int(text)
    hour, minute = divmod(n, 100)
    if hour > 23 or minute > 59:
        return None
    return hour, minute


def _local_issue(match):
    """(naive local datetime, UTC offset hours or None) from the bulletin date line."""
    hhmm = _hhmm(match.group(1))
    month = MONTHS.get(match.group(5).lower())
    if hhmm is None or month is None:
        return None, None
    hour, minute = hhmm
    ampm = match.group(2).upper()
    if hour > 12 or hour == 0:
        return None, None
    hour = hour % 12 + (12 if ampm == "PM" else 0)
    try:
        local = datetime(int(match.group(7)), month, int(match.group(6)), hour, minute)
    except ValueError:
        return None, None
    return local, TZ_OFFSETS.get(match.group(3).upper())


def _resolve_issued(wmo, local, offset, notes):
    """Issue time in UTC.

    The WMO header gives day, hour and minute in UTC. Month and year come from
    the bulletin's own date line. Never from the clock.
    """
    local_utc = None
    if local is not None and offset is not None:
        local_utc = (local - timedelta(hours=offset)).replace(tzinfo=UTC)
    if wmo is None:
        return local_utc
    day, hour, minute = wmo
    anchor = local_utc or (local.replace(tzinfo=UTC) if local is not None else None)
    if anchor is None:
        notes.append("issue time not resolved: WMO header has no month or year and the "
                     "bulletin date line was not found")
        return None
    best = None
    for shift in (-1, 0, 1):
        month0 = anchor.year * 12 + (anchor.month - 1) + shift
        try:
            cand = datetime(month0 // 12, month0 % 12 + 1, day, hour, minute, tzinfo=UTC)
        except ValueError:
            continue
        gap = abs((cand - anchor).total_seconds())
        if best is None or gap < best[0]:
            best = (gap, cand)
    if best is not None and best[0] <= 36 * 3600:
        return best[1]
    notes.append("WMO header time and bulletin date line disagree")
    return local_utc


def _local_to_utc(hhmm_text, tz, month, day, anchor):
    """UTC time for 'HHMM TZ Mon DD' using the year nearest the anchor time. None when unsure."""
    hhmm = _hhmm(hhmm_text)
    offset = TZ_OFFSETS.get((tz or "").upper())
    if hhmm is None or offset is None or month is None or anchor is None:
        return None
    best = None
    for year in (anchor.year - 1, anchor.year, anchor.year + 1):
        try:
            cand = datetime(year, month, int(day), hhmm[0], hhmm[1], tzinfo=UTC) - timedelta(hours=offset)
        except ValueError:
            continue
        gap = abs((cand - anchor).total_seconds())
        if best is None or gap < best[0]:
            best = (gap, cand)
    return best[1] if best else None


# ---------------------------------------------------------------------------
# parser


def _blank_status():
    return {
        "center": None, "event_code": None, "message_number": None,
        "wmo_id": None, "vtec": [],
        "issued": None, "issued_text": None, "headline": None,
        "max_level": "not_reported", "areas": [], "elsewhere": None,
        "region_levels": {r: "not_reported" for r in REGIONS},
        "zones": None, "forecast_start": [], "observations": [],
        "observations_text": None,
        "earthquake": {"magnitude": None, "origin_time": None, "latitude": None,
                       "longitude": None, "depth_km": None, "location_text": None},
        "next_update_text": None, "raw_text": None,
        "cancelled": False, "final": False, "test": False, "parse_notes": [],
        "routes": [], "source_url": None, "retrieved_at": None, "checked_at": None,
        "status": "unavailable", "record_time": None, "age_seconds": None, "error": None,
    }


def _headline_levels(segments):
    """(levels stated as in effect, levels stated as cancelled) from headline segments."""
    in_effect, cancelled = set(), set()
    for seg in segments:
        up = seg.upper()
        seg_in, seg_cancel = set(), set()
        for clause in re.split(r"\bAND\b|\bBUT\b|[;,]", up):
            named = [lv for lv in ALERT_LEVELS if lv.upper() in clause]
            if not named:
                continue
            if "CANCEL" in clause:
                seg_cancel.update(named)
            else:
                seg_in.update(named)
        # "WARNING AND ADVISORY ARE CANCELLED": the first clause only names a
        # level and shares the cancellation, unless the segment also says that
        # something is or stays in effect.
        if "CANCEL" in up and not re.search(r"IN EFFECT|ISSUED|REMAIN|CONTINUE", up):
            seg_cancel |= seg_in
            seg_in = set()
        in_effect |= seg_in
        cancelled |= seg_cancel
    return in_effect, cancelled


def _parse_areas(lines, notes):
    areas = []
    i = 0
    while i < len(lines):
        head = _AREA_HEAD_RE.match(lines[i])
        cancel = None if head else _CANCEL_HEAD_RE.match(lines[i])
        matched = head or cancel
        if matched:
            level = matched.group(1).lower()
            bullets, nxt = _bullet_block(lines, i + 1)
            if not bullets:
                notes.append("alert heading without a readable area list: %s" % lines[i].strip())
            for text in bullets:
                if head:
                    areas.append({"level": level, "text": text, "states": states_named(text)})
                else:
                    areas.append({"level": "information", "text": text,
                                  "states": states_named(text), "cancelled_level": level})
            i = max(nxt, i + 1)
            continue
        i += 1
    return areas


def _parse_elsewhere(lines, notes):
    """The 'For other ... coasts' statement. Unclear wording is not turned into a level."""
    para = None
    paragraphs = []
    for line in lines + [""]:
        if line.strip():
            para = (para + " " if para else "") + line.strip()
        elif para:
            paragraphs.append(para)
            para = None
    for text in paragraphs:
        if not re.match(r"For\s+(?:all\s+)?other\b", text, re.I):
            continue
        text = _collapse(text)
        if _UNDER_EVAL_RE.search(text):
            return {"level": "under_evaluation", "text": text}
        if _NO_THREAT_RE.search(text):
            return {"level": "no_threat", "text": text}
        notes.append("statement for other coasts not understood: %s" % text)
    return None


_ALL_CLEAR_RE = re.compile(
    r"^(?:No\s+tsunami\s+(?:danger|threat)\s+exists|There\s+is\s+no\s+tsunami\s+(?:danger|threat))\b", re.I)


def _parse_all_clear(lines):
    """A bulletin's own general all-clear, e.g. the final message's
    "No tsunami danger exists for the U.S. west coast, British Columbia and Alaska."
    Used only when the same bulletin has no alert area in effect.
    """
    for bullet in _bullets(lines):
        if _ALL_CLEAR_RE.match(bullet):
            return {"level": "no_threat", "text": bullet}
    return None


def _parse_forecast(lines, anchor):
    out = []
    for line in lines:
        m = _FORECAST_ROW_RE.match(line)
        if not m:
            continue
        month = MONTHS.get(m.group("mon").lower())
        time_text = "%s %s %s %s" % (m.group("hhmm"), m.group("tz"), m.group("mon"), m.group("day"))
        utc = _local_to_utc(m.group("hhmm"), m.group("tz"), month, m.group("day"), anchor)
        out.append({"site": m.group("site").strip(), "time_text": time_text, "time_utc": iso_z(utc)})
    return out


_HEIGHT_TO_M = {"ft": 0.3048, "feet": 0.3048, "foot": 0.3048, "m": 1.0, "meter": 1.0,
                "meters": 1.0, "cm": 0.01, "in": 0.0254, "inch": 0.0254, "inches": 0.0254}


def _parse_observations(lines, anchor):
    rows = []
    for line in lines:
        stripped = line.strip()
        if not stripped or _DASHES_RE.match(line) or _BULLET_RE.match(line):
            continue
        if line.startswith((" ", "\t")):
            continue  # column headings and continuation text are indented
        if re.fullmatch(r"[A-Z /]+", stripped) and re.search(r"SITE|TIME|OBSERVED|HEIGHT|MEASUREMENT", stripped):
            continue
        if re.fullmatch(r"[- ]+", stripped):
            continue
        m = _OBS_ROW_RE.match(line)
        if not m:
            # Keep a row that looks like a measurement even when it cannot be
            # read, so it is shown as text and not silently dropped.
            if re.search(r"\d\s*(?:ft|feet|m|cm)\b", stripped, re.I) and re.search(r"\b\d{3,4}\b", stripped):
                rows.append({"site": None, "time_utc": None, "max_height_m": None, "text": stripped})
            continue
        if m.group("mon"):
            month, day = MONTHS.get(m.group("mon").lower()), m.group("day")
        else:
            month, day = int(m.group("mm")), m.group("dd")
            if not 1 <= month <= 12:
                month = None
        utc = _local_to_utc(m.group("hhmm"), m.group("tz"), month, day, anchor)
        height = to_float(m.group("h"))
        factor = _HEIGHT_TO_M.get(m.group("unit").lower())
        rows.append({"site": m.group("site").strip(), "time_utc": iso_z(utc),
                     "max_height_m": None if height is None or factor is None else round(height * factor, 3),
                     "text": stripped})
    return rows


def _parse_earthquake(text, lines):
    quake = {"magnitude": None, "origin_time": None, "latitude": None, "longitude": None,
             "depth_km": None, "location_text": None}
    m = re.search(r"^\s*\*\s*Magnitude\s+([0-9]+(?:\.[0-9]+)?)", text, re.M | re.I)
    if m:
        quake["magnitude"] = to_float(m.group(1))
    m = re.search(r"(\d{4})\s+UTC\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})", text)
    if m:
        hhmm = _hhmm(m.group(1))
        month = MONTHS.get(m.group(2).lower())
        if hhmm and month:
            try:
                quake["origin_time"] = iso_z(datetime(int(m.group(4)), month, int(m.group(3)),
                                                      hhmm[0], hhmm[1], tzinfo=UTC))
            except ValueError:
                pass
    m = re.search(r"Coordinates\s+([0-9.]+)\s+(North|South)\s+([0-9.]+)\s+(East|West)", text, re.I)
    if m:
        lat, lon = to_float(m.group(1)), to_float(m.group(3))
        if lat is not None and lon is not None:
            quake["latitude"] = lat if m.group(2).lower() == "north" else -lat
            quake["longitude"] = lon if m.group(4).lower() == "east" else -lon
    m = re.search(r"^\s*\*\s*Depth\s+([0-9.]+)\s+(miles?|km|kilometers?)", text, re.M | re.I)
    if m:
        depth = to_float(m.group(1))
        if depth is not None:
            quake["depth_km"] = round(depth * 1.609344, 1) if m.group(2).lower().startswith("mile") else depth
            quake["depth_text"] = "%s %s" % (m.group(1), m.group(2))
    for i, line in enumerate(lines):
        m = re.match(r"^\s*\*\s*Location\s+(.*\S)", line, re.I)
        if m:
            parts = [m.group(1).strip()]
            for extra in lines[i + 1:]:
                if not extra.strip() or _BULLET_RE.match(extra) or not extra.startswith((" ", "\t")):
                    break
                parts.append(extra.strip())
            quake["location_text"] = "; ".join(parts)
            break
    return quake


def parse_bulletin(text: str) -> dict:
    """Parse one NTWC / PTWC public tsunami message into the contract official_status shape.

    Pure function. Route, zone and status fields are left for
    fetch_official_status to fill; status is "ok" when a bulletin was
    recognised and "unavailable" when the text holds none.
    """
    out = _blank_status()
    body = extract_bulletin_text(text or "")
    if not body.strip():
        out["error"] = "no bulletin text"
        return out
    notes = out["parse_notes"]
    lines = [ln.rstrip() for ln in body.split("\n")]
    out["raw_text"] = body

    wmo = None
    out["vtec"] = [v.group(0) for v in VTEC_RE.finditer(body)]
    m = _WMO_RE.search(body)
    if m:
        out["wmo_id"] = m.group(1)
        office = m.group(2)
        out["center"] = {"PAAQ": "NTWC", "PHEB": "PTWC"}.get(office)
        day, hour, minute = int(m.group(3)), int(m.group(4)), int(m.group(5))
        if 1 <= day <= 31 and hour <= 23 and minute <= 59:
            wmo = (day, hour, minute)
    if out["center"] is None:
        if re.search(r"National\s+Tsunami\s+Warning\s+Center", body, re.I):
            out["center"] = "NTWC"
        elif re.search(r"Pacific\s+Tsunami\s+Warning\s+Center", body, re.I):
            out["center"] = "PTWC"

    m = _MSG_NO_RE.search(body)
    if m:
        out["message_number"] = int(m.group(1))

    local, offset = None, None
    m = _ISSUED_RE.search(body)
    if m:
        out["issued_text"] = _collapse(m.group(0))
        local, offset = _local_issue(m)
    issued = _resolve_issued(wmo, local, offset, notes)
    out["issued"] = iso_z(issued)
    out["record_time"] = out["issued"]

    segments = [_collapse(s) for s in _HEADLINE_RE.findall(body)]
    segments = [s for s in segments if s]
    if segments:
        out["headline"] = " ".join("...%s..." % s for s in segments)

    recognised = bool(out["message_number"] is not None or wmo or segments or out["center"])
    if not recognised:
        out["raw_text"] = body
        out["error"] = "text is not a recognised tsunami message"
        return out

    areas = _parse_areas(lines, notes)
    # Cancellation written as a sentence inside a bullet.
    for bullet in _bullets(lines):
        cm = _CANCEL_SENTENCE_RE.search(bullet)
        if cm and not any(a.get("cancelled_level") and a["text"] in bullet for a in areas):
            areas.append({"level": "information", "text": _collapse(cm.group(2)).rstrip("."),
                          "states": states_named(cm.group(2)),
                          "cancelled_level": cm.group(1).lower()})

    head_in_effect, head_cancelled = _headline_levels(segments)
    is_info_statement = bool(_INFO_STATEMENT_RE.search(body))
    in_effect_areas = [a for a in areas if a["level"] in ALERT_LEVELS]

    if not in_effect_areas and head_in_effect:
        # No readable area list: fall back to the headline, which often names the coast.
        headline_text = " ".join(segments)
        for level in ALERT_LEVELS:
            if level in head_in_effect:
                areas.append({"level": level, "text": headline_text,
                              "states": states_named(headline_text)})
        in_effect_areas = [a for a in areas if a["level"] in ALERT_LEVELS]
        notes.append("alert areas taken from the headline; no area list was readable")
    if head_cancelled and not in_effect_areas and not any(a.get("cancelled_level") for a in areas):
        # Cancellation stated only in the headline. A cancellation message is
        # itself an official statement, so the regions it covers show
        # "information", not "no threat" and not "not reported".
        headline_text = " ".join(segments)
        areas.append({"level": "information", "text": headline_text,
                      "states": states_named(headline_text) or list(REGIONS),
                      "cancelled_level": max(head_cancelled, key=rank)})
    if is_info_statement and not in_effect_areas and not any(a["level"] == "information" for a in areas):
        headline_text = " ".join(segments) or "Tsunami Information Statement"
        areas.append({"level": "information", "text": headline_text,
                      "states": states_named(headline_text) or list(REGIONS)})

    out["areas"] = areas
    out["elsewhere"] = _parse_elsewhere(lines, notes)
    mentioned = {mm.group(1).lower() for mm in _IN_EFFECT_MENTION_RE.finditer(body)}
    if out["elsewhere"] is None and not in_effect_areas and not head_in_effect and not mentioned:
        # Regions named in a cancelled area keep "information" (the higher
        # reading); the all-clear covers the regions named in no area.
        out["elsewhere"] = _parse_all_clear(lines)

    # Highest level. Conservative cross-checks can only raise it.
    max_level = None
    for a in areas:
        max_level = higher(max_level, a["level"])
    for level in sorted(mentioned | head_in_effect, key=rank):
        if rank(level) > rank(max_level):
            notes.append("level raised to %s: the text states it is in effect but no matching "
                         "area list was read" % level)
            max_level = level
    if max_level is None:
        max_level = out["elsewhere"]["level"] if out["elsewhere"] else "not_reported"
    out["max_level"] = max_level

    region_levels = {}
    for region in REGIONS:
        level = None
        for a in areas:
            if region in a["states"]:
                level = higher(level, a["level"])
        if level is None:
            level = out["elsewhere"]["level"] if out["elsewhere"] else "not_reported"
        region_levels[region] = level
    # A level in effect that could not be tied to any region applies to all of
    # them: the parser may not lower a region below a level it cannot place.
    placed = None
    for a in areas:
        if a["states"]:
            placed = higher(placed, a["level"])
    if rank(max_level) > rank(placed) and max_level in ALERT_LEVELS:
        notes.append("%s could not be tied to a named region; applied to every region" % max_level)
        for region in REGIONS:
            region_levels[region] = higher(region_levels[region], max_level)
    out["region_levels"] = region_levels

    out["cancelled"] = bool(head_cancelled or any(a.get("cancelled_level") for a in areas))
    out["final"] = bool(_FINAL_RE.search(body))
    out["test"] = bool(_TEST_RE.search(body))

    sections = _split_sections(lines)
    anchor = issued or parse_iso(_parse_earthquake(body, lines)["origin_time"])
    forecast = _find_section(sections, "FORECAST")
    out["forecast_start"] = _parse_forecast(forecast if forecast is not None else lines, anchor)
    obs = _find_section(sections, "OBSERVATIONS")
    if obs is not None:
        out["observations"] = _parse_observations(obs, anchor)
        obs_bullets = _bullets(obs)
        out["observations_text"] = obs_bullets[0] if obs_bullets else None
    out["earthquake"] = _parse_earthquake(body, lines)

    nxt = _find_section(sections, "NEXT UPDATE") or _find_section(sections, "ADDITIONAL INFORMATION") or lines
    for bullet in _bullets(nxt):
        if re.search(r"will\s+be\s+updated|next\s+(?:message|update)|will\s+be\s+issued", bullet, re.I) \
                or _FINAL_RE.search(bullet):
            out["next_update_text"] = bullet
            break

    out["status"] = "ok"
    return out


# ---------------------------------------------------------------------------
# routes


def parse_atom(text: str) -> dict:
    """Message number, event code and bulletin link from the tsunami.gov Atom feed."""
    out = {"message_number": None, "event_code": None, "bulletin_url": None,
           "updated": None, "center_dir": None, "product": None}
    if not text:
        return out
    m = _ATOM_TITLE_RE.search(text)
    if m:
        out["message_number"] = int(m.group(1))
    m = _ATOM_UPDATED_RE.search(text)
    if m:
        out["updated"] = iso_z(parse_iso(m.group(1)))
    m = _ATOM_LINK_RE.search(text)
    if m:
        out["bulletin_url"] = m.group(1)
        out["center_dir"] = m.group(2)
        out["event_code"] = m.group(6)
        out["product"] = m.group(8)
        if out["message_number"] is None:
            out["message_number"] = int(m.group(7))
        out["link_message_number"] = int(m.group(7))
    return out


def message_key(event_code: str, number: int) -> str:
    return "ntwc_msg_%s_%d.txt" % (re.sub(r"[^A-Za-z0-9]", "", event_code), number)


def message_url(bulletin_url: str, number: int):
    """The per-message file for another message number of the same event.

    Works for any file in the message folder (the bulletin text or PAAQCAP.xml):
    only the message number in the path changes. None for any other address.
    """
    m = re.match(r"^(https://www\.tsunami\.gov/events/[A-Z]{4}/\d{4}/\d{2}/\d{2}/[A-Za-z0-9]+/)(\d+)(/.+)$",
                 bulletin_url or "")
    if not m:
        return None
    return "%s%d%s" % (m.group(1), number, m.group(3))


_message_url = message_url  # earlier private name, still used by replay.py


def _looks_like_bulletin(text):
    body = extract_bulletin_text(text)
    if _MSG_NO_RE.search(body) or _WMO_RE.search(body):
        return None
    return "no tsunami message in response"


def _candidate(entry, route, candidates, routes, checked_at=None):
    """Parse one fetched bulletin and record its route.

    checked_at: for a message file that never changes once published, the time
    the listing that points to it was last fetched. Defaults to retrieved_at.
    """
    checked_at = max(checked_at or "", entry.retrieved_at or "") or None
    info = {"route": route, "source_url": entry.source_url or entry.requested_url,
            "retrieved_at": entry.retrieved_at, "checked_at": checked_at, "message_number": None,
            "ok": bool(entry.fresh and entry.has_data), "error": entry.error}
    routes.append(info)
    if not entry.has_data:
        return None
    parsed = parse_bulletin(entry.text)
    if parsed["status"] != "ok":
        info["ok"] = False
        info["error"] = info["error"] or parsed.get("error") or "bulletin not recognised"
        return None
    info["message_number"] = parsed["message_number"]
    parsed["source_url"] = entry.source_url
    parsed["retrieved_at"] = entry.retrieved_at
    parsed["checked_at"] = checked_at
    parsed["_fresh"] = bool(entry.fresh)
    parsed["_route"] = route
    candidates.append(parsed)
    return parsed


def _pick(candidates):
    """Newest bulletin: latest issue time, then highest message number."""
    if not candidates:
        return None
    if all(c.get("issued") for c in candidates):
        return max(candidates, key=lambda c: (c["issued"], c.get("message_number") or -1,
                                              rank(c.get("max_level"))))
    return max(candidates, key=lambda c: (c.get("message_number") or -1, c.get("issued") or "",
                                          rank(c.get("max_level"))))


def _nws_api_route(cache, candidates, routes):
    """Third route: the NWS API product list, newest NTWC public message (WEAK51)."""
    entry = cache.fetch(KEY_NWS_API_LIST, NWS_API_TSU_LIST_URL)
    if not entry.has_data:
        routes.append({"route": "nws_api_products", "source_url": NWS_API_TSU_LIST_URL,
                       "retrieved_at": None, "message_number": None, "ok": False, "error": entry.error})
        return
    try:
        items = json.loads(entry.text).get("@graph") or []
    except (ValueError, AttributeError) as exc:
        routes.append({"route": "nws_api_products", "source_url": entry.source_url,
                       "retrieved_at": entry.retrieved_at, "message_number": None, "ok": False,
                       "error": "could not parse product list: %s" % exc})
        return
    public = [p for p in items if isinstance(p, dict) and p.get("issuingOffice") == "PAAQ"
              and p.get("wmoCollectiveId") == "WEAK51" and p.get("id")]
    if not public:
        routes.append({"route": "nws_api_products", "source_url": entry.source_url,
                       "retrieved_at": entry.retrieved_at, "message_number": None,
                       "ok": bool(entry.fresh), "error": entry.error or "no NTWC public message listed"})
        return
    newest = max(public, key=lambda p: p.get("issuanceTime") or "")
    pid = re.sub(r"[^A-Za-z0-9-]", "", str(newest["id"]))
    prod = cache.fetch("ntwc_nws_api_product_%s.json" % pid, NWS_API_PRODUCT_URL % pid,
                       max_age_s=float("inf"), history=False)
    if prod.has_data:
        try:
            prod.text = json.loads(prod.text).get("productText") or ""
        except (ValueError, AttributeError):
            prod.text = ""
        if not prod.text:
            prod.text = None
            prod.error = prod.error or "product has no text"
    # The list fetch decides whether this route is live. retrieved_at stays the
    # time the product text itself was fetched; checked_at is the list fetch.
    prod.fresh = bool(prod.has_data and entry.fresh)
    if prod.has_data and not entry.fresh:
        prod.error = prod.error or entry.error
    _candidate(prod, "nws_api_products", candidates, routes, checked_at=entry.retrieved_at)


def fetch_official_status(*, cache, include_zones: bool = True) -> dict:
    """Current official status from the NTWC routes. Never raises on network failure.

    Routes: the NWS product page, the tsunami.gov Atom feed with its
    per-message file (and a probe for the next message number), and the NWS API
    product list. The newest message wins. Active NWS alert zones are merged
    into `zones` when that route works and can only raise a level.
    """
    candidates, routes = [], []

    entry = cache.fetch(KEY_NWS_PRODUCT, NWS_PRODUCT_URL, history=True, validate=_looks_like_bulletin)
    _candidate(entry, "nws_product_page", candidates, routes)

    atom_entry = cache.fetch(KEY_PAAQ_ATOM, PAAQ_ATOM_URL, history=True)
    atom = parse_atom(atom_entry.text) if atom_entry.has_data else parse_atom("")
    routes.append({"route": "tsunami_gov_atom", "source_url": atom_entry.source_url or PAAQ_ATOM_URL,
                   "retrieved_at": atom_entry.retrieved_at, "message_number": atom["message_number"],
                   "ok": bool(atom_entry.fresh and atom_entry.has_data), "error": atom_entry.error})

    if atom["bulletin_url"] and atom["event_code"]:
        number = atom.get("link_message_number") or atom["message_number"]
        msg = cache.fetch(message_key(atom["event_code"], number), atom["bulletin_url"],
                          max_age_s=float("inf"), history=False, validate=_looks_like_bulletin)
        # A stored message file is only as live as the feed that points to it.
        if msg.has_data and not atom_entry.fresh:
            msg.fresh = False
            msg.error = msg.error or atom_entry.error
        _candidate(msg, "tsunami_gov_message_file", candidates, routes,
                   checked_at=atom_entry.retrieved_at)

    _nws_api_route(cache, candidates, routes)

    # Probe the next message number at tsunami.gov; the feed has lagged behind.
    if atom["bulletin_url"] and atom["event_code"]:
        known = max([c.get("message_number") or 0 for c in candidates] + [atom["message_number"] or 0])
        nxt_url = _message_url(atom["bulletin_url"], known + 1)
        if nxt_url and nxt_url.startswith(TSUNAMI_GOV_EVENTS):
            probe = cache.fetch(message_key(atom["event_code"], known + 1), nxt_url,
                                max_age_s=float("inf"), validate=_looks_like_bulletin)
            if probe.has_data:
                _candidate(probe, "tsunami_gov_next_message", candidates, routes)

    best = _pick(candidates)
    if best is None:
        out = _blank_status()
        out["routes"] = routes
        out["source_url"] = NWS_PRODUCT_URL
        errors = [r["error"] for r in routes if r.get("error")]
        out["error"] = "; ".join(errors) or "no bulletin available"
        # The NWS alert zones are read here too, so a caller still learns of an
        # alert in force when no bulletin could be read. Levels are not raised
        # on an unavailable status; the caller combines `zones` itself.
        if include_zones:
            out["zones"] = _read_zones(cache, routes)
        return out

    out = dict(best)
    fresh_any = any(c["_fresh"] for c in candidates)
    out.pop("_fresh", None)
    out.pop("_route", None)
    out["routes"] = routes
    out["parse_notes"] = list(best.get("parse_notes") or [])
    if out.get("center") is None:
        out["center"] = "NTWC"

    # Event code: only when the feed describes the same message series.
    if atom["event_code"]:
        same = False
        gap = age_seconds(atom.get("updated"), out.get("issued"))
        if gap is not None and abs(gap) <= 24 * 3600:
            same = True
        elif gap is None and atom["message_number"] == out.get("message_number"):
            same = True
        out["event_code"] = atom["event_code"] if same else None

    # Staleness is measured from the last time any route confirmed a bulletin.
    newest_fetch = max((c.get("checked_at") or "" for c in candidates), default="") or None
    ref = cache.reference_time(newest_fetch)
    out["checked_at"] = newest_fetch
    out["record_time"] = out.get("issued")
    out["age_seconds"] = age_seconds(ref, out.get("issued"))
    if fresh_any:
        out["status"] = "ok"
        out["error"] = None
    else:
        since = age_seconds(ref, newest_fetch)
        out["status"] = "ok" if (since is not None and since <= BULLETIN_STALE_S) else "stale"
        errors = [r["error"] for r in routes if r.get("error")]
        out["error"] = "; ".join(dict.fromkeys(errors)) or "all bulletin routes failed"

    out["zones"] = None
    if include_zones:
        out["zones"] = _read_zones(cache, routes)
        if out["zones"] is not None:
            _raise_from_zones(out)
    return out


def _read_zones(cache, routes):
    """Active NWS tsunami alert zones (UGC -> level), or None unless read live without error."""
    from . import nws  # local import: nws does not depend on this module

    alerts = nws.fetch_active_tsunami_alerts(cache=cache)
    live = alerts.get("status") == "ok" and alerts.get("error") is None
    routes.append({"route": "nws_alerts_api", "source_url": alerts.get("source_url"),
                   "retrieved_at": alerts.get("retrieved_at"), "message_number": None,
                   "ok": bool(live), "error": alerts.get("error")})
    return dict(alerts.get("zones") or {}) if live else None


def _raise_from_zones(out):
    """Active NWS alerts are official too: they may raise a level, never lower one."""
    for ugc, level in (out.get("zones") or {}).items():
        if level not in ALERT_LEVELS:
            continue
        state = ugc[:2]
        if state in out["region_levels"] and rank(level) > rank(out["region_levels"][state]):
            out["parse_notes"].append("%s raised to %s by active NWS alert for %s" % (state, level, ugc))
            out["region_levels"][state] = level
        if rank(level) > rank(out["max_level"]):
            out["parse_notes"].append("max_level raised to %s by active NWS alert for %s" % (level, ugc))
            out["max_level"] = level


__all__ = ["parse_bulletin", "fetch_official_status", "extract_bulletin_text", "parse_atom",
           "states_named", "message_key", "message_url"]
