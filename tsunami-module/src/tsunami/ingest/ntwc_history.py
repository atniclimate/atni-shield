"""NTWC message history for the official ledger: everything a build can read.

fetch_history(cache=..., previous_url=..., held=..., official=...) gathers what the ledger is
built from (docs/CONTRACT.md 7e). Two kinds of message come out of it:

- identified records (`records`): a CAP document read from tsunami.gov, with the region detail
  of its bulletin text when that was read. The CAP incidents id is the series; nothing else is.
- list items (`list_groups`): every text read without a CAP id (the NWS list products, the NWS
  product page, a newest text whose CAP was not read or is not the same message, a folder text
  whose CAP was not read). They are grouped here, at this build only, by VTEC event number and
  stated origin time, and carry no key. The next build groups again from what it reads.

It reads, GET only, in this order:

1. the previous published copy: <previous_url>ledger.json, and only when that was not read,
   <previous_url>state.json (previous_url None: no request; the caller's ledger in memory,
   `held`, is used as the previous ledger);
2. the NWS product lists api.weather.gov/products/types/TSU and .../TIB: the PAAQ products
   WEAK51 (TSU) and WEAK53 (TIB), each text from api.weather.gov/products/<id>, and for each
   WEAK51 its companion among the PAAQ WEPA41 products with the same issuance time (only when
   exactly one passes every condition of pair_companions; never one of another time), read for
   its VTEC lines only (WEAK51 carries none). A product the previous
   ledger's fetch cache holds is used from there; one whose fetch failed is not cached and is
   asked for again at the next build;
3. the newest message: `official` (from ntwc.fetch_official_status) with the CAP from the same
   tsunami.gov folder. When that folder is not known, the current PAAQ CAP
   (tsunami.gov/events/xml/PAAQCAP.xml) is read. A CAP not from the text's own folder is the
   text's CAP only when it is the same message (_same_message); otherwise the CAP is a record
   of its own and the text a list item. The NWS product page read live at the same poll, when
   it is not the official text, is a list item too;
4. the CAP <references> chain: each PAAQ-<n>-<id> gives the address of message n; held
   messages are skipped;
5. each series the previous copy holds in force or names as the basis of a guarded reading
   (watch, advisory, warning, under evaluation), from its own tsunami.gov folder: the message
   numbers not held, then the numbers after the newest one until the first that is absent (at
   most PROBE_LIMIT). A series read in full is named in `series_read`; only then may the
   ledger let a level fall that stood on it. This is also how a series is read again when
   ledger.json was lost, and how a cancellation is read for a series the Atom feed no longer
   shows.

"Read in full" and "absent" (docs/CONTRACT.md 7e), decided from the requests that failed and
never from a document that does not exist:
- a message number is absent when tsunami.gov answers a clean miss for it (HTTP 404, 403 or
  410, or a 200 response that is not a tsunami message or not a CAP alert), the previous
  copy neither holds nor names that number, and tsunami.gov served a document of that series
  at this build: one live request, never the stored copy, for the CAP of the newest message
  known must come back as that CAP. A host that refuses every request answers a clean miss
  for everything, so without that document the series is not read in full, as with a 503;
- a message whose text is read and whose CAP answers a clean miss is a message without a CAP:
  its text is a list item, it does not stop the series being read in full, and the numbers
  after it are still asked for;
- a number the previous copy holds or names (a ledger message, the number a reading's source
  names, the newest number of a state row) is known to exist with its CAP. When it is not
  held with its region detail and is not read back with its CAP at this build, that is a
  failed read, whatever the HTTP status;
- any other answer (a timeout, a 5xx, a request not made, a CAP that does not parse or names
  another series) is a failed read;
- a series is read in full when no read of it failed, at least one of its messages is held or
  read, and the first number after the last one found is absent (which needs the document
  served at this build, above). `series_read` then names it with the number of its newest
  identified message.

Rules that matter here:
- Nothing raises out of fetch_history. Each source has a row that says what was read, what
  failed and why. A failure is never an empty-but-read result. A defect in one step fails that
  step's rows only; the later steps still run.
- Time: the step has a budget of HISTORY_BUDGET_S, measured with a monotonic clock (a duration,
  never a record time). Past it, and for a host that timed out HOST_TIMEOUTS_STOP times in a
  row, no further request is made at this build and each request not made is a failure with
  that reason in its row.
- Test products: a VTEC line of class other than "O" gives no event number, so a test product
  is never grouped with a real alert through the NWS lists.
- "read" for the previous ledger and the NWS lists means fetched live at this call. A stored
  copy served after a failed fetch does not count as read. A list is "read" only when every
  product it names was read, from the network or the fetch cache, and every WEAK51 that has
  WEPA41 products of its issuance time could be given its companion. The pairing is strict:
  a WEAK51 for which not exactly one WEPA41 of its time passes every condition takes no VTEC
  lines; its text is still a list item, and the list is "partial", so no level falls on this
  build's grouping (an error can only overstate). A WEAK51 with no WEPA41 listed at its time
  takes no VTEC lines either, and the list is still "read": nothing says a product is missing.
- A cancellation is recognised from the content: CAP event "Tsunami Cancellation" with msgType
  Update or Cancel (NTWC sends Update), every TS VTEC line with action CAN, or the
  final-message sentence. Never by waiting for msgType Cancel, never by the clock.
- The clock gives retrieved_at only (through the cache). A missing value is None.
- T0 only: public NTWC and NWS products and this page's own published copy.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
from urllib.parse import urlsplit

from . import ntwc, ntwc_cap
from .cache import Entry
from .common import parse_iso

LEDGER_SCHEMA = "tsunami-official-ledger/1"
CENTER = "PAAQ"
NWS_API_TYPE_URL = "https://api.weather.gov/products/types/%s"
NWS_API_PRODUCT_URL = ntwc.NWS_API_PRODUCT_URL
LIST_WANTED = {"TSU": "WEAK51", "TIB": "WEAK53"}
VTEC_COMPANION = "WEPA41"
PRODUCTS = ("WEAK51", "WEAK53")
PROBE_LIMIT = 5
# A CAP read from another place is the CAP of a text when both state the same product, the same
# message number and issue times no more than SAME_MESSAGE_S apart (a text states its issue
# minute; the four recorded tpaoox CAPs were sent 19 to 59 s after it), and nothing else both
# state disagrees. It decides one thing: whether the text's region detail is attached to that CAP.
SAME_MESSAGE_S = 120
SAME_ORIGIN_S = 90          # a CAP and a text that both state an origin time: the same earthquake within this
# The history step's own time budget, a duration measured with a monotonic
# clock (never a record time). Past it, and for a host that timed out twice in
# a row, no further request is made at this build; the rows say so.
HISTORY_BUDGET_S = 240.0
HOST_TIMEOUTS_STOP = 2
_TIMEOUT_RE = re.compile(r"^\w*Timeout\w*:|timed out", re.I)


def _monotonic():
    return time.monotonic()

SOURCE_KEYS = ("previous_ledger", "previous_state", "nws_tsu", "nws_tib", "atom", "newest", "cap",
               "cap_chain", "probes")

KEY_PREVIOUS_LEDGER = "ntwc_history_previous_ledger.json"
KEY_PREVIOUS_STATE = "ntwc_history_previous_state.json"

ALERT = ("watch", "advisory", "warning")
GUARDED = ALERT + ("under_evaluation",)         # the levels the never-lower rule protects (api/series.py)
_ALERT_ORDER = {"watch": 0, "advisory": 1, "warning": 2}
# Routes of the official status that do not read a bulletin text.
_NOT_A_BULLETIN = ("tsunami_gov_atom", "nws_alerts_api")

# A file inside one message folder on tsunami.gov:
#   https://www.tsunami.gov/events/PAAQ/2026/11/30/tpaoox/4/WEAK51/PAAQCAP.xml
# The part up to and including the series id is the series' own folder address.
_FOLDER_RE = re.compile(
    r"^(https://www\.tsunami\.gov/events/PAAQ/\d{4}/\d{2}/\d{2}/([A-Za-z0-9]+)/)(?:(\d+)/([A-Z0-9]+)/[^/]+)?$")
_ID_KEY_RE = re.compile(r"^paaq-[a-z0-9]+$")       # the key of an identified series: paaq-<CAP incidents id>
_SAFE_RE = re.compile(r"[^A-Za-z0-9-]")
# A clean miss: the answers that mean "no such document". Whether the message is then absent
# depends on what the previous copy knows of that number (see probes).
_MISS_ERRORS = ("HTTP 404", "HTTP 403", "HTTP 410", "no tsunami message in response",
                "no CAP alert in response")
# NWS zone codes in a WEPA41 ("AKZ787-795-791-300700-"): the two letters are the state.
_UGC_RE = re.compile(r"\b([A-Z]{2})Z\d{3}(?=[->])")
_UGC_STATES = ("AK", "WA", "OR", "CA")          # British Columbia has no NWS zone code
# The significance letter of a tsunami VTEC line, and the actions that say its level is no
# longer in force (cancelled, upgraded to another, expired).
_SIG_LEVEL = {"W": "warning", "Y": "advisory", "A": "watch"}
_VTEC_OVER = ("CAN", "UPG", "EXP")


# ---------------------------------------------------------------------------
# small helpers


def _lf(text):
    return str(text).replace("\r\n", "\n").replace("\r", "\n")


def _sha(text):
    return hashlib.sha256(_lf(text).encode("utf-8")).hexdigest()


def origin_minute(iso):
    """yyyymmddhhmm of an ISO 8601 time, or None."""
    dt = parse_iso(iso)
    return dt.strftime("%Y%m%d%H%M") if dt is not None else None


def _row(status=None, *, source_url=None, retrieved_at=None, error=None, listed=None,
         read=None, failed=None):
    return {"status": status, "source_url": source_url, "retrieved_at": retrieved_at,
            "error": error, "listed": listed, "read": read, "failed": list(failed or [])}


def _https(url):
    """tsunami.gov links in CAP documents are written http://; the same file is served over https."""
    if isinstance(url, str) and url.startswith("http://www.tsunami.gov/"):
        return "https://" + url[len("http://"):]
    return url


def _folder(url):
    """{base, series_id, number, product} for a file in a tsunami.gov message folder, or None.

    For a series' own folder address (no message part) number and product are None.
    """
    m = _FOLDER_RE.match(_https(url)) if isinstance(url, str) else None
    if not m:
        return None
    return {"base": m.group(1), "series_id": m.group(2).lower(),
            "number": int(m.group(3)) if m.group(3) else None, "product": m.group(4)}


def _text_url(base, number, product):
    return "%s%d/%s/%s.txt" % (base, number, product, product)


def _cap_url(base, number, product):
    return "%s%d/%s/PAAQCAP.xml" % (base, number, product)


def _products_from(product):
    """The product folder to try first, then the other public NTWC product."""
    first = product if product in PRODUCTS else PRODUCTS[0]
    return (first,) + tuple(p for p in PRODUCTS if p != first)


def _vtec_parts(line):
    m = ntwc.VTEC_RE.search(line or "")
    if not m:
        return None
    return {"cls": m.group(1), "action": m.group(2), "office": m.group(3), "phen": m.group(4),
            "sig": m.group(5), "etn": m.group(6)}


def _etn(line):
    """Event tracking number of an operational PAAQ tsunami VTEC line ("PAAQ.0021"), or None.

    Only class "O": a test or experimental product may reuse a real event number and must never
    be grouped with (and so set aside) a real alert.
    """
    p = _vtec_parts(line)
    if p is None or p["phen"] != "TS" or p["office"] != CENTER or p["cls"] != "O":
        return None
    return "%s.%s" % (p["office"], p["etn"])


def _dedupe(items):
    out = []
    for item in items:
        if isinstance(item, str) and item and item not in out:
            out.append(item)
    return out


def _is_miss(error):
    return bool(error) and any(error.startswith(e) for e in _MISS_ERRORS)


def _int(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else None


# ---------------------------------------------------------------------------
# one message -> one record (pure)


def _cap_ok(cap):
    return isinstance(cap, dict) and cap.get("status") in ("ok", "stale") and bool(cap.get("sha256"))


def _parsed(text):
    """An NTWC bulletin text as ntwc.parse_bulletin reads it, or None."""
    if not isinstance(text, str) or not text.strip():
        return None
    parsed = ntwc.parse_bulletin(text)
    if parsed.get("status") != "ok" or parsed.get("center") not in (None, "NTWC"):
        return None
    return parsed


def _vtec_evidence(lines):
    """(every TS line has action CAN, or None when there is none; VTEC class, or None)."""
    parts = [p for p in (_vtec_parts(v) for v in lines) if p is not None]
    ts = [p for p in parts if p["phen"] == "TS"]
    classes = [p["cls"] for p in parts]
    return (all(p["action"] == "CAN" for p in ts) if ts else None,
            "T" if "T" in classes else (classes[0] if classes else None))


def _text_kind(parsed):
    alerts = [lv for lv in parsed["region_levels"].values() if lv in ALERT]
    if alerts:
        return max(alerts, key=_ALERT_ORDER.__getitem__)
    return "cancellation" if parsed.get("cancelled") else "information"


def _quake(*blocks):
    out = {"origin_time": None, "latitude": None, "longitude": None, "magnitude": None, "location_text": None}
    for block in blocks:
        for k in out:
            if out[k] is None and isinstance(block, dict):
                out[k] = block.get(k)
    return out


def record_from_cap(cap, *, text=None, text_url=None, text_retrieved_at=None, route=None) -> dict | None:
    """One identified NTWC message: a ledger MESSAGE plus its series block. Pure; never raises on bad input.

    cap: a parse_cap record. The series is its CAP incidents id, and the series' folder is the
    tsunami.gov folder the CAP was read from (or names in its <web> link). The message's number,
    time, kind, end and test status are the CAP's own. text: the bulletin text of the same
    message, or None; it gives the region detail (which regions, at which level) and nothing
    else. Without it the message states its kind for all five regions.

    Returns None when the CAP is not readable, is from another centre, or names no incidents id,
    no message number or no tsunami.gov folder of that id: such a message is not identified.
    """
    if not _cap_ok(cap) or (cap.get("center_code") or CENTER).upper() != CENTER:
        return None
    sid = (cap.get("event_id") or "").lower()
    folder = _folder(cap.get("source_url")) or _folder(cap.get("web_url"))
    if not sid or folder is None or folder["series_id"] != sid or _int(cap.get("message_number")) is None:
        return None
    parsed = _parsed(text)
    lines = _dedupe(cap.get("vtec") or [])
    words = " ".join(cap.get(k) or "" for k in ("headline", "description", "instruction"))
    can, vtec_class = _vtec_evidence(lines)
    kind = cap.get("event_kind") or (_text_kind(parsed) if parsed is not None else "information")
    return {
        "number": _int(cap.get("message_number")), "sent": cap.get("sent") or None,
        "sent_basis": "cap" if cap.get("sent") else None, "kind": kind,
        "headline": (parsed.get("headline") if parsed is not None else None) or cap.get("headline"),
        "wmo_id": folder["product"], "vtec": lines,
        "levels": dict(parsed["region_levels"]) if parsed is not None else None,
        "end": {"cap_cancellation": bool(cap.get("event_kind") == "cancellation"
                                         and (cap.get("msg_type") or "").lower() in ("update", "cancel")),
                "vtec_can": can,
                "final_sentence": bool(ntwc._FINAL_RE.search(words)) if words.strip() else None},
        "test": {"cap_status": cap.get("cap_status"), "vtec_class": vtec_class,
                 "wording": bool(ntwc._TEST_RE.search(words))},
        "source_url": text_url if parsed is not None else cap.get("source_url"),
        "retrieved_at": text_retrieved_at if parsed is not None else cap.get("retrieved_at"),
        "sha256": _sha(parsed["raw_text"]) if parsed is not None else cap["sha256"],
        "sha_of": "bulletin" if parsed is not None else "cap",
        "cap_url": cap.get("source_url"), "nws_product_id": None, "routes": [route] if route else [],
        "series": {"key": "paaq-%s" % sid, "series_id": sid, "center": CENTER, "folder": folder["base"],
                   "earthquake": _quake(dict(cap.get("earthquake") or {}, location_text=cap.get("location_name")),
                                        parsed.get("earthquake") if parsed is not None else None)},
    }


def record_from_text(text, *, source_url, retrieved_at, route=None, nws_product_id=None, vtec=None) -> dict | None:
    """One NTWC message read without a CAP id: a list record. Pure; never raises on bad input.

    text: the bulletin text (an NWS product text, or a page with a <pre> block). vtec: extra
    VTEC lines read for this message from another product (the WEPA41 issued with a WEAK51).
    The record names no series. Returns None when the text is not a recognised NTWC bulletin.
    """
    parsed = _parsed(text)
    if parsed is None:
        return None
    lines = _dedupe(list(parsed.get("vtec") or []) + list(vtec or []))
    can, vtec_class = _vtec_evidence(lines)
    return {
        "number": _int(parsed.get("message_number")), "sent": parsed.get("issued") or None,
        "sent_basis": "bulletin" if parsed.get("issued") else None, "kind": _text_kind(parsed),
        "headline": parsed.get("headline"), "wmo_id": parsed.get("wmo_id"), "vtec": lines,
        "levels": dict(parsed["region_levels"]),
        "end": {"cap_cancellation": None, "vtec_can": can, "final_sentence": bool(parsed.get("final"))},
        "test": {"cap_status": None, "vtec_class": vtec_class, "wording": bool(parsed.get("test"))},
        "source_url": source_url, "retrieved_at": retrieved_at, "sha256": _sha(parsed["raw_text"]),
        "sha_of": "bulletin", "cap_url": None, "nws_product_id": nws_product_id,
        "routes": [route] if route else [],
        "series": {"key": None, "earthquake": _quake(parsed.get("earthquake"))},
    }


def group_list_records(records) -> list:
    """List records of one build as groups: [[record, ...], ...]. Pure.

    Records that share an operational VTEC event number, or state the same origin minute, are
    one group; any other record is a group of its own. The grouping is made again from scratch
    at every build and is never stored.
    """
    records = [r for r in records if isinstance(r, dict)]
    parent = list(range(len(records)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    first = {}
    for i, record in enumerate(records):
        marks = {"etn " + e for e in (_etn(v) for v in record.get("vtec") or []) if e}
        quake = (record.get("series") or {}).get("earthquake") or {}
        minute = origin_minute(quake.get("origin_time"))
        if minute:
            marks.add("origin " + minute)
        for mark in marks:
            if mark in first:
                parent[find(i)] = find(first[mark])
            else:
                first[mark] = i
    groups = {}
    for i, record in enumerate(records):
        groups.setdefault(find(i), []).append(record)
    return [groups[k] for k in sorted(groups)]


def _weak_facts(text):
    """What a WEAK51 text states, as pair_companions compares it; None when it is not a bulletin.

    {"text": sha256 of the product text, "number" (None when it states none), "states": the
    states its areas name, "test": test wording, "cancellation": it keeps no alert level and
    cancels one, "in_force": the alert levels it states as in effect}.
    """
    parsed = _parsed(text)
    if parsed is None:
        return None
    areas = [a for a in parsed.get("areas") or [] if isinstance(a, dict)]
    return {"text": _sha(text), "number": _int(parsed.get("message_number")),
            "states": {s for a in areas for s in a.get("states") or []},
            "test": bool(parsed.get("test")), "cancellation": _text_kind(parsed) == "cancellation",
            "in_force": {lv for lv in [a.get("level") for a in areas] + [parsed.get("max_level")] if lv in ALERT}}


def _wepa_facts(text):
    """What a WEPA41 text states: {"vtec": its VTEC lines, "number" (None when it states none),
    "states": those of its NWS zone codes, "test": a line of class T (None with no line),
    "cancellation": every TS line has action CAN (None with no TS line), "in_force": the levels
    of the significance letters of its TS lines in force, "corrected": a line with action COR}."""
    m = ntwc._MSG_NO_RE.search(text or "")
    lines = [v.group(0) for v in ntwc.VTEC_RE.finditer(text or "")]
    parts = [_vtec_parts(v) for v in lines]
    ts = [p for p in parts if p["phen"] == "TS" and p["sig"] in _SIG_LEVEL]
    can, cls = _vtec_evidence(lines)
    return {"vtec": lines, "number": int(m.group(1)) if m else None,
            "states": {s for s in _UGC_RE.findall(text or "") if s in _UGC_STATES},
            "test": None if cls is None else cls == "T", "cancellation": can,
            "in_force": {_SIG_LEVEL[p["sig"]] for p in ts if p["action"] not in _VTEC_OVER},
            "corrected": any(p["action"] == "COR" for p in parts)}


def _fits(w, v):
    """The WEPA41 v may be the companion of the WEAK51 w, both of one issuance time (docs/CONTRACT.md
    7e, conditions b to e): both state a message number and it is the same; the WEPA41 states the
    same levels in force as the text (a text that states none, only a WEPA41 that states none);
    action CAN only with a cancellation text and a cancellation text only with CAN; its zone codes
    name no state the text does not name; VTEC class T only with test wording and test wording
    only with class T; no line with action COR."""
    return (w["number"] is not None and v["number"] == w["number"]
            and v["in_force"] == w["in_force"]
            and bool(v["cancellation"]) == w["cancellation"]
            and v["states"] <= w["states"]
            and bool(v["test"]) == w["test"]
            and not v["corrected"])


COMPANION_WINDOW_S = 120     # the uniqueness window around a pair's issuance time, either side


def pair_companions(weak, wepa, near_weak=(), near_wepa=()) -> dict:
    """WEAK51 id -> the id of its WEPA41 companion, among the products of one issuance time. Pure.

    weak: id -> _weak_facts; wepa: id -> _wepa_facts. Strict: any doubt leaves a WEAK51 without
    a companion (and the caller then counts it as not read, so its error can only overstate).
    A WEPA41 with a line of action COR in the minute refuses every pair of the minute. Otherwise
    a WEAK51 takes a WEPA41 only when exactly one WEPA41 of its issuance time passes _fits
    (candidates that carry the same VTEC lines are one: the same lines either way), that WEPA41
    passes _fits for no WEAK51 with another text (rows with the same text are one product,
    listed twice), and nothing listed within COMPANION_WINDOW_S of that time, in any minute, puts
    the pair in doubt: near_weak, the _weak_facts of every WEAK51 listed in the window (none
    with another text may pass _fits for the chosen WEPA41), and near_wepa, the _wepa_facts of
    every WEPA41 listed in it (none with other VTEC lines may pass _fits for the WEAK51). Pairing
    stays within one minute; the window only adds refusals. Made within one build, never stored.
    """
    if any(v["corrected"] for v in wepa.values()):
        return {}
    pairs = {}
    for w in weak:
        mine = [v for v in wepa if _fits(weak[w], wepa[v])]
        if len({tuple(wepa[v]["vtec"]) for v in mine}) != 1:
            continue
        if not all(weak[x]["text"] == weak[w]["text"] for v in mine for x in weak if _fits(weak[x], wepa[v])):
            continue
        chosen = wepa[mine[0]]
        if any(f["text"] != weak[w]["text"] and _fits(f, chosen) for f in near_weak):
            continue
        if any(f["vtec"] != chosen["vtec"] and _fits(weak[w], f) for f in near_wepa):
            continue
        pairs[w] = mine[0]
    return pairs


# ---------------------------------------------------------------------------
# response checks (a response that fails one is a failed fetch and is not stored)


def _check_ledger(text):
    try:
        data = json.loads(text)
    except ValueError:
        return "not JSON"
    if not isinstance(data, dict) or data.get("schema") != LEDGER_SCHEMA:
        return "not a %s document" % LEDGER_SCHEMA
    return None


def _check_state(text):
    try:
        data = json.loads(text)
    except ValueError:
        return "not JSON"
    return None if isinstance(data, dict) else "not a JSON object"


def _check_list(text):
    try:
        data = json.loads(text)
    except ValueError:
        return "product list is not JSON"
    if not isinstance(data, dict) or not isinstance(data.get("@graph"), list):
        return "product list has no @graph list"
    return None


def _product_text(text):
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    body = data.get("productText")
    return body if isinstance(body, str) and body.strip() else None


def _check_product(text):
    return None if _product_text(text) is not None else "product has no text"


def _same_message(cap, official, folder) -> bool:
    """True when a CAP read from another place is the CAP of the official bulletin text itself.

    What both documents state must agree: the same message number; the CAP's folder is of the
    text's product (WEAK51 or WEAK53); the CAP was sent within SAME_MESSAGE_S of the text's issue
    time; the same alert state (the text keeps an alert level in force exactly when the CAP's
    event is an alert); and origin times within SAME_ORIGIN_S. A text that keeps an alert in
    force is paired only when both state an origin time; a text that keeps none (a cancellation,
    which states no origin time, or a statement) is not held to that.

    It decides one thing only: whether the text's region detail is attached to that identified
    CAP message. A text that is not paired is a list item of this build and the CAP is a record
    of its own, stating its kind for all five regions unless its own folder text is read.
    """
    if not isinstance(cap, dict) or not isinstance(official, dict):
        return False
    number = official.get("message_number")
    if number is None or cap.get("message_number") != number:
        return False
    wmo = official.get("wmo_id")
    if wmo and folder and folder.get("product") != wmo:
        return False
    a, b = parse_iso(cap.get("sent")), parse_iso(official.get("issued"))
    if a is None or b is None or abs((a - b).total_seconds()) > SAME_MESSAGE_S:
        return False
    # The text's own words, not region_levels as the poll may have raised them from zone alerts.
    raw = official.get("raw_text")
    stated = ntwc.parse_bulletin(raw).get("region_levels") if isinstance(raw, str) else official.get("region_levels")
    text_alert = any(lv in ALERT for lv in (stated if isinstance(stated, dict) else {}).values())
    if text_alert != (cap.get("event_kind") in ALERT):
        return False
    eq_cap = cap.get("earthquake") if isinstance(cap.get("earthquake"), dict) else {}
    eq_text = official.get("earthquake") if isinstance(official.get("earthquake"), dict) else {}
    o1, o2 = parse_iso(eq_cap.get("origin_time")), parse_iso(eq_text.get("origin_time"))
    if o1 is None or o2 is None:
        return not text_alert
    return abs((o1 - o2).total_seconds()) <= SAME_ORIGIN_S


# ---------------------------------------------------------------------------
# the fetch


class _History:
    def __init__(self, cache, result):
        self.cache = cache
        self.result = result
        self.rows = result["sources"]
        self.known = {}             # series_id -> message numbers held or read at this call
        self.product_of = {}        # (series_id, number) -> the product folder of that message, when known
        self.cached = {}            # the previous ledger's fetch cache: product id -> row
        self.items = []             # list records of this build, before grouping
        self.chain_seen = set()     # (series_id, number) already tried through a CAP chain
        self.deadline = _monotonic() + HISTORY_BUDGET_S
        self.timeouts = {}          # host -> timeouts in a row at this call

    # -- bookkeeping ---------------------------------------------------------

    def _know(self, series_id, number, product=None):
        if series_id and isinstance(number, int):
            self.known.setdefault(series_id, set()).add(number)
            if product in PRODUCTS:
                self.product_of[(series_id, number)] = product

    def _add(self, record):
        """An identified record."""
        self.result["records"].append(record)
        self._know(record["series"]["series_id"], record["number"], record["wmo_id"])
        return record

    def _item(self, text, **kw):
        """A text read without a CAP id: a list item of this build."""
        record = record_from_text(text, **kw)
        if record is not None:
            self.items.append(record)
        return record

    def _fetch(self, key, url, **kw):
        """cache.fetch, within the time budget and not to a host that timed out twice in a row.

        A request not made returns what a failed fetch returns (the stored copy, if any, with
        fresh False, or no data) with the reason as its error. A copy that would be served
        without a request (replay, or a message file stored once and never refetched) is.
        """
        host = urlsplit(str(url)).netloc.lower()
        why = None
        if _monotonic() > self.deadline:
            why = "history time budget used (%d s); not asked at this build" % HISTORY_BUDGET_S
        elif self.timeouts.get(host, 0) >= HOST_TIMEOUTS_STOP:
            why = "%s timed out %d times in a row; not asked again at this build" % (host, HOST_TIMEOUTS_STOP)
        if why is not None:
            stored = self.cache.load(key)
            if self.cache.replay or (stored is not None and kw.get("max_age_s") == float("inf")):
                return self.cache.fetch(key, url, **kw)
            if stored is not None:
                stored.fresh, stored.error, stored.requested_url = False, why, url
                return stored
            return Entry(key=key, error=why, requested_url=url)
        entry = self.cache.fetch(key, url, **kw)
        if entry.error and _TIMEOUT_RE.search(entry.error):
            self.timeouts[host] = self.timeouts.get(host, 0) + 1
        else:
            self.timeouts[host] = 0
        return entry

    # -- 1. previous copy ------------------------------------------------------

    @staticmethod
    def _previous_status(entry):
        if entry.fresh and entry.has_data and entry.error is None:
            return "read"
        if (entry.error or "").startswith("HTTP 404"):
            return "missing"
        return "unreadable"

    def previous(self, previous_url, held):
        if previous_url is None:
            if isinstance(held, dict):
                self.result["previous_ledger"] = held
                self.rows["previous_ledger"] = _row("read")
                self.rows["previous_state"] = _row("not_needed")
            else:
                self.rows["previous_ledger"] = _row(
                    "missing", error="no previous copy address and no ledger held in memory")
                self.rows["previous_state"] = _row("missing", error="no previous copy address")
            return
        base = str(previous_url)
        if not base.lower().startswith(("https://", "http://")):
            err = "previous copy address is not an http(s) URL"
            self.rows["previous_ledger"] = _row("unreadable", error=err)
            self.rows["previous_state"] = _row("unreadable", error=err)
            return
        if not base.endswith("/"):
            base += "/"
        url = base + "ledger.json"
        entry = self._fetch(KEY_PREVIOUS_LEDGER, url, validate=_check_ledger)
        status = self._previous_status(entry)
        self.rows["previous_ledger"] = _row(
            status, source_url=url, retrieved_at=entry.retrieved_at if status == "read" else None,
            error=None if status == "read" else (entry.error or "not read"))
        if status == "read":
            self.result["previous_ledger"] = json.loads(entry.text)
            self.rows["previous_state"] = _row("not_needed")
            return
        url = base + "state.json"
        entry = self._fetch(KEY_PREVIOUS_STATE, url, validate=_check_state)
        status = self._previous_status(entry)
        self.rows["previous_state"] = _row(
            status, source_url=url, retrieved_at=entry.retrieved_at if status == "read" else None,
            error=None if status == "read" else (entry.error or "not read"))
        if status == "read":
            self.result["previous_state"] = json.loads(entry.text)

    def index_previous(self):
        """What the previous ledger holds: the messages of its series and its fetch cache.

        A message stored from its CAP alone (no region detail, so its kind counts for all five
        regions) is not counted as held: it is read again, so that its text can still be attached.
        """
        ledger = self.result.get("previous_ledger")
        series = ledger.get("series") if isinstance(ledger, dict) else None
        for s in series.values() if isinstance(series, dict) else ():
            sid = s.get("series_id") if isinstance(s, dict) else None
            messages = s.get("messages") if isinstance(s, dict) else None
            for m in messages.values() if isinstance(sid, str) and isinstance(messages, dict) else ():
                if isinstance(sid, str) and isinstance(m, dict) and isinstance(m.get("levels"), dict):
                    self._know(sid.lower(), _int(m.get("number")), m.get("wmo_id"))
        products = ledger.get("products") if isinstance(ledger, dict) else None
        for pid, row in products.items() if isinstance(products, dict) else ():
            if isinstance(row, dict) and row.get("list") in LIST_WANTED and all(
                    isinstance(row.get(f), str) and row[f] for f in ("text", "source_url", "retrieved_at")):
                self.cached[pid] = {f: row[f] for f in ("list", "text", "source_url", "retrieved_at")}

    # -- 2. NWS product lists ------------------------------------------------

    def _product(self, pid, kind):
        """(fetch cache row or None, error or None) of one NWS API product.

        A product the previous ledger's fetch cache holds is not fetched again: a product id
        names one unchanging text. A product that was read is kept for the next build; one
        whose fetch failed is not.
        """
        row = self.cached.get(pid)
        if row is None:
            entry = self._fetch("ntwc_nws_api_product_%s.json" % pid, NWS_API_PRODUCT_URL % pid,
                                max_age_s=float("inf"), validate=_check_product)
            text = _product_text(entry.text) if entry.has_data else None
            if text is None:
                return None, entry.error or "product has no text"
            row = {"list": kind, "text": text, "source_url": NWS_API_PRODUCT_URL % pid,
                   "retrieved_at": entry.retrieved_at}
        self.result["products"][pid] = row
        return row, None

    def nws_list(self, kind):
        row_key = "nws_%s" % kind.lower()
        url = NWS_API_TYPE_URL % kind
        entry = self._fetch("ntwc_history_%s_list.json" % kind.lower(), url, validate=_check_list)
        if not (entry.has_data and entry.fresh):
            # The list was not read at this build: the products cached for it stay cached.
            self.result["products"].update({p: r for p, r in self.cached.items() if r["list"] == kind})
        if not entry.has_data:
            self.rows[row_key] = _row("failed", source_url=url, error=entry.error or "list not read")
            return
        try:
            graph = json.loads(entry.text).get("@graph") or []
        except (ValueError, AttributeError) as exc:  # a stored copy that no longer parses
            self.rows[row_key] = _row("failed", source_url=url, error="could not parse product list: %s" % exc)
            return
        paaq = [p for p in graph if isinstance(p, dict) and p.get("issuingOffice") == CENTER and p.get("id")]
        wanted = sorted((p for p in paaq if p.get("wmoCollectiveId") == LIST_WANTED[kind]),
                        key=lambda q: str(q.get("issuanceTime") or ""))
        read, failed, texts = 0, [], {}
        for p in wanted:
            pid = _SAFE_RE.sub("", str(p["id"]))
            texts[pid], error = self._product(pid, kind)
            if texts[pid] is None:
                failed.append({"id": pid, "error": error})
        vtec, untold = self._companions(kind, paaq, texts, failed) if kind == "TSU" else ({}, {})
        for p in wanted:
            pid = _SAFE_RE.sub("", str(p["id"]))
            got = texts[pid]
            if got is None:
                continue
            if self._item(got["text"], source_url=got["source_url"], retrieved_at=got["retrieved_at"],
                          route="nws_api_products", nws_product_id=pid, vtec=vtec.get(pid)) is None:
                failed.append({"id": pid, "error": "not a recognised tsunami message"})
                continue
            if pid in untold:
                # Its text is a list item, with no VTEC lines; it still counts as not read, so
                # that nothing falls on a grouping made without them.
                failed.append({"id": pid, "error": untold[pid]})
                continue
            read += 1
        if not entry.fresh:
            status, error = "failed", entry.error or "list served from a stored copy"
        elif failed:
            status, error = "partial", "%d product(s) not read" % len(failed)
        else:
            status, error = "read", None
        self.rows[row_key] = _row(status, source_url=entry.source_url or url,
                                  retrieved_at=entry.retrieved_at if entry.fresh else None,
                                  error=error, listed=len(wanted), read=read, failed=failed)

    def _companions(self, kind, paaq, texts, failed):
        """VTEC lines for the WEAK51 products of the list: ({id: [lines]}, {id: why none was taken}).

        A WEAK51 takes VTEC lines from its companion only (pair_companions), looked for among
        the PAAQ WEPA41 products the list names with the same issuance time, never another time.
        When a product of that issuance time was not read (its row is added to `failed`, or is
        there already), no WEAK51 of that time takes any line. A WEAK51 of a time that has
        WEPA41 products and no companion among them takes no line and is added to `untold`. A
        WEAK51 with no WEPA41 of its issuance time takes no line, and nothing is added to
        `untold`: nothing says a product is missing. A minute with a pair to check also has
        every product listed within COMPANION_WINDOW_S of it, in any minute, read (its WEPA41
        are asked for only then) and handed to pair_companions; when one of them was not read,
        or is not a bulletin, no WEAK51 of that minute takes any line, as above. texts: WEAK51
        id -> fetch cache row, or None.
        """
        known = {}

        def facts(cid):
            if cid not in known:
                got, error = self._product(cid, kind)
                if got is None:
                    failed.append({"id": cid, "error": "VTEC product %s: %s" % (VTEC_COMPANION, error)})
                known[cid] = _wepa_facts(got["text"]) if got is not None else None
            return known[cid]

        def weak_facts(pid):
            return _weak_facts(texts[pid]["text"]) if texts.get(pid) else None

        minutes = {}
        for p in paaq:
            wmo, when = p.get("wmoCollectiveId"), p.get("issuanceTime")
            if when and wmo in (LIST_WANTED[kind], VTEC_COMPANION):
                side = minutes.setdefault(str(when), ({}, {}))[1 if wmo == VTEC_COMPANION else 0]
                side[_SAFE_RE.sub("", str(p["id"]))] = None
        ids = {when: (list(weak), list(wepa)) for when, (weak, wepa) in minutes.items()}

        def near(when):
            """(near_weak, near_wepa) of the window around `when`; None when one was not read. A
            time that does not parse counts as near."""
            t = parse_iso(when)
            close = [m for m in sorted(ids) if t is None or parse_iso(m) is None
                     or abs((parse_iso(m) - t).total_seconds()) <= COMPANION_WINDOW_S]
            got_weak = [weak_facts(pid) for m in close for pid in ids[m][0]]
            got_wepa = [facts(cid) for m in close for cid in ids[m][1]]
            return None if any(f is None for f in got_weak + got_wepa) else (got_weak, got_wepa)

        lines, untold = {}, {}
        for when in sorted(minutes):
            weak, wepa = minutes[when]
            if not weak or not wepa or not any(texts.get(pid) for pid in weak):
                continue
            for pid in weak:
                weak[pid] = weak_facts(pid)
            for cid in wepa:
                wepa[cid] = facts(cid)
            if any(f is None for f in list(weak.values()) + list(wepa.values())):
                continue
            pairs = pair_companions(weak, wepa)
            if pairs:
                window = near(when)
                if window is None:
                    continue
                pairs = pair_companions(weak, wepa, *window)
            for pid in weak:
                if pid in pairs:
                    lines[pid] = wepa[pairs[pid]]["vtec"]
                else:
                    untold[pid] = ("VTEC product %s: none of the %d issued at the same time is certainly this "
                                   "message's companion" % (VTEC_COMPANION, len(wepa)))
        return lines, untold

    def list_groups(self):
        self.result["list_groups"] = group_list_records(self.items)

    # -- 3 to 5. tsunami.gov message folders ----------------------------------

    def _read_cap(self, series_id, number, product, url):
        entry = self._fetch("ntwc_history_cap_%s_%d_%s.xml" % (_SAFE_RE.sub("", series_id), number, product),
                            url, max_age_s=float("inf"), validate=ntwc_cap._looks_like_cap)
        if not entry.has_data:
            return None, entry
        cap = ntwc_cap.parse_cap(entry.text, source_url=entry.source_url or url,
                                 retrieved_at=entry.retrieved_at)
        if cap.get("status") != "ok":
            entry.error = entry.error or cap.get("error") or "CAP not readable"
            return None, entry
        return cap, entry

    def read_message(self, series_id, base, number, product, route, *, probe=False):
        """Read message `number` of a series from its own tsunami.gov folder: its CAP, and its text.

        Returns (record or None, cap or None, error or None, text_only). The record is made only
        when the CAP was read and names this series; a text read without it is a list item. With
        no record: `error` names the requests that failed; error None with text_only False is a
        clean miss (tsunami.gov answers that there is no such message); error None with
        text_only True is a message without a CAP (its text was read and tsunami.gov answers
        that its folder holds no CAP document). probe: a text that does not exist ends the
        attempt without asking for its CAP.
        """
        errors, found = [], False
        for prod in _products_from(product):
            text_url = _text_url(base, number, prod)
            tentry = self._fetch(ntwc.message_key("hist_%s_%s" % (series_id, prod), number), text_url,
                                 max_age_s=float("inf"), validate=ntwc._looks_like_bulletin)
            text_ok = tentry.has_data
            cap, centry = None, None
            # While probing, a text that does not exist yet ends the attempt for
            # this product; otherwise the CAP is read as well.
            if text_ok or not probe or not _is_miss(tentry.error):
                cap, centry = self._read_cap(series_id, number, prod, _cap_url(base, number, prod))
            if cap is not None:
                record = record_from_cap(cap, text=tentry.text if text_ok else None,
                                         text_url=tentry.source_url or text_url,
                                         text_retrieved_at=tentry.retrieved_at, route=route)
                if record is not None and record["series"]["series_id"] == series_id:
                    return self._add(record), cap, None, False
                errors.append("%s CAP: not a message of this series" % prod)
                continue
            if text_ok:
                found = True
                self._item(tentry.text, source_url=tentry.source_url or text_url,
                           retrieved_at=tentry.retrieved_at, route=route)
            else:
                errors.append("%s text: %s" % (prod, tentry.error or "not read"))
            if centry is not None:
                errors.append("%s CAP: %s" % (prod, centry.error or "not read"))
        if errors and all(_is_miss(e.split(": ", 1)[-1]) for e in errors):
            return None, None, None, found
        return None, None, "; ".join(errors) or "not read", found

    def newest(self, official):
        """Step 3: the newest message, with its CAP. Returns the CAPs read, with folders."""
        caps = []
        routes = official.get("routes") if isinstance(official, dict) else None
        routes = [r for r in routes if isinstance(r, dict)] if isinstance(routes, list) else []
        if official is None:
            self.rows["atom"] = _row("not_needed", error="no official status was passed")
        else:
            atom = next((r for r in routes if r.get("route") == "tsunami_gov_atom"), None)
            if atom is None:
                self.rows["atom"] = _row("failed", error="the official status has no Atom route")
            else:
                self.rows["atom"] = _row("read" if atom.get("ok") else "failed",
                                         source_url=atom.get("source_url"),
                                         retrieved_at=atom.get("retrieved_at"),
                                         error=None if atom.get("ok") else (atom.get("error") or "not read"))

        text = None
        if isinstance(official, dict) and official.get("status") != "unavailable":
            text = official.get("raw_text") if isinstance(official.get("raw_text"), str) else None
        # The newest message counts as read when a bulletin route answered live at this poll.
        live = text is not None and any(r.get("ok") and r.get("message_number") is not None
                                        and r.get("route") not in _NOT_A_BULLETIN for r in routes)
        self.rows["newest"] = _row("read" if live else "failed",
                                   source_url=official.get("source_url") if live else None,
                                   retrieved_at=official.get("retrieved_at") if live else None,
                                   error=None if live else "no bulletin route answered at this poll")
        own_folder, folder = None, None
        route = "official_status"
        if text is not None:
            source_url = official.get("source_url")
            for r in routes:
                if r.get("source_url") == source_url and r.get("route"):
                    route = r["route"]
                    break
            own_folder = folder = _folder(source_url)
            if folder is None:
                # Another route's folder with the same message number: a candidate only. Its CAP
                # is this text's CAP only when _same_message says so.
                for r in routes:
                    f = _folder(r.get("source_url"))
                    if f and r.get("message_number") == official.get("message_number") \
                            and r.get("message_number") is not None:
                        folder = f
                        break

        cap = None
        if folder is not None and folder["number"] is not None:
            url = _cap_url(folder["base"], folder["number"], folder["product"])
            got, centry = self._read_cap(folder["series_id"], folder["number"], folder["product"], url)
            self.rows["cap"] = _row("read" if got is not None and centry.fresh else "failed",
                                    source_url=url, retrieved_at=centry.retrieved_at,
                                    error=None if got is not None else (centry.error or "not read"))
            if got is not None:
                if folder is own_folder or _same_message(got, official, folder):
                    cap = got
                else:
                    self._cap_record(got, caps)
        else:
            # Folder unknown: the current PAAQ CAP is the newest NTWC message on tsunami.gov.
            url = ntwc_cap.CAP_URLS[CENTER]
            entry = self._fetch(ntwc_cap.cap_key(CENTER), url, history=True,
                                validate=ntwc_cap._looks_like_cap)
            current = None
            if entry.has_data and entry.fresh:
                current = ntwc_cap.parse_cap(entry.text, source_url=entry.source_url or url,
                                             retrieved_at=entry.retrieved_at)
                if current.get("status") != "ok":
                    entry.error = current.get("error") or "CAP not readable"
                    current = None
            self.rows["cap"] = _row("read" if current is not None else "failed", source_url=url,
                                    retrieved_at=entry.retrieved_at if current is not None else None,
                                    error=None if current is not None else (entry.error or "not read"))
            if current is not None:
                if text is not None and _same_message(current, official, _folder(current.get("web_url"))):
                    cap = current
                else:
                    self._cap_record(current, caps)

        if text is not None:
            # The text belongs to an identified series only through its own CAP. Never through
            # the Atom feed's event code (the feed may describe another earthquake), and never
            # through anything the text states: with no CAP it is a list item of this build.
            record = record_from_cap(cap, text=text, text_url=official.get("source_url"),
                                     text_retrieved_at=official.get("retrieved_at"), route=route)
            if record is not None:
                assert cap is not None  # record_from_cap returns None unless _cap_ok(cap), so cap is a dict here
                self._add(record)
                caps.append((cap, _folder(cap.get("source_url")) or _folder(cap.get("web_url"))))
            else:
                self._item(text, source_url=official.get("source_url"),
                           retrieved_at=official.get("retrieved_at"), route=route)
        return caps

    def _cap_record(self, cap, caps):
        """A CAP that is another message than the official text (or none was read): a record of
        its own, with the region detail of the text in its own folder when that can be read."""
        folder = _folder(cap.get("source_url")) or _folder(cap.get("web_url"))
        number = _int(cap.get("message_number"))
        if not (folder and folder["product"] and cap.get("event_id") and number is not None):
            return
        sid = cap["event_id"].lower()
        turl = _text_url(folder["base"], number, folder["product"])
        tentry = self._fetch(ntwc.message_key("hist_%s_%s" % (sid, folder["product"]), number),
                             turl, max_age_s=float("inf"), validate=ntwc._looks_like_bulletin)
        record = record_from_cap(cap, text=tentry.text if tentry.has_data else None,
                                 text_url=tentry.source_url or turl, text_retrieved_at=tentry.retrieved_at,
                                 route="tsunami_gov_cap")
        if record is not None:
            self._add(record)
            caps.append((cap, folder))

    def page_record(self, official):
        """The NWS product page read at this poll, when it is not the official text: a list item.

        fetch_official_status keeps only the newest bulletin; the product page may still show an
        older message of another earthquake (an alert in force). Added only when that page was
        read live at this poll (the route says ok, with the stored copy's retrieved_at).
        """
        if not isinstance(official, dict):
            return
        routes = official.get("routes") if isinstance(official.get("routes"), list) else []
        page = next((r for r in routes if isinstance(r, dict) and r.get("route") == "nws_product_page"), None)
        if page is None or not page.get("ok"):
            return
        entry = self.cache.load(ntwc.KEY_NWS_PRODUCT)
        if entry is None or not entry.text or entry.retrieved_at != page.get("retrieved_at"):
            return
        parsed = ntwc.parse_bulletin(entry.text)
        if parsed.get("status") != "ok":
            return
        if isinstance(official.get("raw_text"), str) and _sha(official["raw_text"]) == _sha(parsed["raw_text"]):
            return
        self._item(entry.text, source_url=entry.source_url or ntwc.NWS_PRODUCT_URL,
                   retrieved_at=entry.retrieved_at, route="nws_product_page")

    def chain(self, caps):
        """Step 4: every earlier message a CAP names in <references>, unless held."""
        listed, read, failed = 0, 0, []
        seen = self.chain_seen
        queue = list(caps)
        while queue:
            cap, folder = queue.pop(0)
            for ref in cap.get("references_list") or []:
                sid = (ref.get("event_id") or "").lower()
                number = ref.get("number")
                if not sid or not isinstance(number, int) or (ref.get("identifier") or "")[:4].upper() != CENTER:
                    continue
                if (sid, number) in seen or number in self.known.get(sid, set()):
                    continue
                seen.add((sid, number))
                listed += 1
                base = folder["base"] if folder["series_id"] == sid else None
                if base is None:
                    failed.append({"id": ref.get("identifier"), "error": "no tsunami.gov folder for this series"})
                    continue
                record, rcap, error, text_only = self.read_message(sid, base, number, folder["product"],
                                                                   "tsunami_gov_cap_chain")
                if record is None:
                    failed.append({"id": ref.get("identifier"), "error": error or (
                        "its tsunami.gov folder holds no CAP document" if text_only
                        else "no such message on tsunami.gov")})
                    continue
                read += 1
                if rcap is not None:
                    queue.append((rcap, folder))
        if not caps:
            self.rows["cap_chain"] = _row("failed", listed=0, read=0,
                                          error="no CAP of the newest message was read")
        else:
            status = "read" if not failed else ("partial" if read else "failed")
            self.rows["cap_chain"] = _row(status, listed=listed, read=read, failed=failed,
                                          error=None if not failed else "%d message(s) not read" % len(failed))

    def _targets(self):
        """series id -> [key, folder address or None, product, numbers]: every series the previous
        copy holds in force or names as the basis of a guarded reading (watch, advisory, warning
        or under evaluation; shown or under). A series that has ended and holds no such reading
        is not read again: nothing stands on it. `numbers` are the message numbers the previous
        copy holds or names for it: those are known to exist."""
        out = {}

        def want(key, folder, numbers=(), product=None):
            if not isinstance(key, str) or not _ID_KEY_RE.match(key):
                return                  # not a CAP incidents id: nothing is read on a guess
            sid = key[5:]
            f = _folder(folder)
            got = out.setdefault(sid, [key, None, None, set()])
            if got[1] is None and f is not None and f["series_id"] == sid:
                got[1] = f["base"]
            got[2] = got[2] or product
            got[3].update(n for n in numbers if _int(n) is not None and n >= 1)

        ledger, state = self.result.get("previous_ledger"), self.result.get("previous_state")
        series = ledger.get("series") if isinstance(ledger, dict) else None
        block = state.get("official_ledger") if isinstance(state, dict) else None
        levels = ledger.get("levels") if isinstance(ledger, dict) else block.get("region_levels") \
            if isinstance(block, dict) else None
        named = {}
        for reading in levels.values() if isinstance(levels, dict) else ():
            under = reading.get("under") if isinstance(reading, dict) else None
            for part in [reading] + (under if isinstance(under, list) else []):
                sources = part.get("sources") if isinstance(part, dict) and part.get("level") in GUARDED else None
                for src in sources if isinstance(sources, list) else ():
                    if isinstance(src, dict) and isinstance(src.get("series"), str):
                        named.setdefault(src["series"], []).append(src)
        for key, s in series.items() if isinstance(series, dict) else ():
            if isinstance(s, dict) and (s.get("state") == "in_force" or key in named):
                messages = s.get("messages") if isinstance(s.get("messages"), dict) else {}
                held = [m for m in messages.values() if isinstance(m, dict) and _int(m.get("number"))]
                newest = max(held, key=lambda m: m["number"], default={})
                want(key, s.get("folder"), [m["number"] for m in held], newest.get("wmo_id"))
        for key, sources in named.items():
            for src in sources:
                want(key, src.get("folder"), [src.get("number")])
        rows = block.get("series") if isinstance(block, dict) and not isinstance(ledger, dict) else None
        for s in rows if isinstance(rows, list) else ():
            if isinstance(s, dict) and s.get("state") == "in_force":
                newest = s.get("newest") if isinstance(s.get("newest"), dict) else {}
                want(s.get("key"), s.get("folder"), [newest.get("number")])
        return out

    def _served(self, sid, base, product):
        """True when tsunami.gov serves, at this build, the CAP of the newest message known of a series.

        One live request, never the stored copy. A clean miss says "no such document"; a host
        that refuses every request says the same (403, 404, 410, a page that is no message).
        So a clean miss for a number past the newest known one means "absent" only at a build
        where tsunami.gov served a document of that series. Nothing of this is stored.
        """
        number = max(self.known[sid])
        known = self.product_of.get((sid, number)) or product
        for prod in ((known,) if known in PRODUCTS else PRODUCTS):
            url = _cap_url(base, number, prod)
            # A key of its own and no max_age_s: always a request, and what comes back is checked
            # here and never read as a message.
            entry = self._fetch("ntwc_history_served_%s.xml" % _SAFE_RE.sub("", sid), url,
                                validate=ntwc_cap._looks_like_cap)
            if not (entry.has_data and entry.fresh and entry.error is None):
                continue
            cap = ntwc_cap.parse_cap(entry.text, source_url=entry.source_url or url, retrieved_at=entry.retrieved_at)
            if cap.get("status") == "ok" and (cap.get("event_id") or "").lower() == sid \
                    and _int(cap.get("message_number")) == number:
                return True
        return False

    def probes(self):
        """Step 5: read each target series in full from its own folder.

        The message numbers not held up to the newest one known, then the numbers after it until
        the first that is absent. What "absent" and "read in full" mean is at the top of this
        file: a clean miss counts as absent only for a number the previous copy neither holds
        nor names, and only when tsunami.gov served a document of the series at this build
        (_served); a text whose folder holds no CAP is a message without a CAP and the numbers
        after it are still asked for; anything else is a failed read. A series read in full is
        named in `series_read` with the number of its newest identified message; a failed read
        names nothing.
        """
        targets = self._targets()
        listed, read, failed, probe_caps, short = 0, 0, [], [], 0
        for sid, (key, base, product, named) in sorted(targets.items()):
            listed += 1
            if base is None:
                short += 1
                failed.append({"id": key, "error": "no tsunami.gov address for this series"})
                continue
            folder = {"base": base, "series_id": sid, "product": product}
            top = max(named | self.known.get(sid, set()) | {0})
            full, number, limit = True, 0, top + PROBE_LIMIT
            while True:
                number += 1
                if number in self.known.get(sid, set()):
                    continue
                if number > limit:
                    full = False
                    failed.append({"id": key, "error": "no end found within %d messages" % PROBE_LIMIT})
                    break
                record, cap, error, text_only = self.read_message(sid, base, number, product, "tsunami_gov_probe",
                                                                  probe=number > top)
                if record is not None:
                    read += 1
                    if cap is not None:
                        probe_caps.append((cap, folder))
                    continue
                if error is None and number in named:
                    error = ("a message the previous copy holds or names was not read back with its CAP: %s"
                             % ("its tsunami.gov folder holds no CAP document" if text_only
                                else "tsunami.gov answers that there is no such message"))
                if error is not None:
                    full = False
                    failed.append({"id": "PAAQ-%d-%s" % (number, sid), "error": error})
                if number > top and error is None and text_only:
                    limit = number + PROBE_LIMIT        # a message without a CAP: the count starts again after it
                elif number > top:
                    break                   # past the newest message known: absent, or not readable
            if full and self.known.get(sid) and not self._served(sid, base, product):
                full = False                # a clean miss from a host that gave nothing is not "absent"
                failed.append({"id": key, "error": "tsunami.gov served no document of this series at this build"})
            if full and self.known.get(sid):
                self.result["series_read"][key] = max(self.known[sid])
                continue
            short += 1
            if full:
                failed.append({"id": key, "error": "no message of this series was read"})
        if not listed:
            self.rows["probes"] = _row("not_needed", listed=0, read=0)
        else:
            status = "read" if not failed else ("failed" if len(failed) >= listed and not read else "partial")
            self.rows["probes"] = _row(status, listed=listed, read=read, failed=failed,
                                       error=None if not short else "%d series not read in full" % short)
        return probe_caps

    def chain_more(self, caps):
        """References of probed messages: add to the chain row what they name and was not read."""
        if not caps:
            return
        before = self.rows["cap_chain"]
        self.chain(caps)
        after = self.rows["cap_chain"]
        if before.get("status") is None:
            return
        listed = (before.get("listed") or 0) + (after.get("listed") or 0)
        read = (before.get("read") or 0) + (after.get("read") or 0)
        failed = list(before.get("failed") or []) + list(after.get("failed") or [])
        if before.get("status") == "failed" and not before.get("listed"):
            # The newest CAP was not read; the probes' CAPs do not replace it.
            status, error = "failed", before.get("error")
        else:
            status = "read" if not failed else ("partial" if read else "failed")
            error = None if not failed else "%d message(s) not read" % len(failed)
        self.rows["cap_chain"] = _row(status, listed=listed, read=read, failed=failed, error=error)

    def _step(self, name, rows, fn, *args, default=None):
        """Run one step. A defect in it fails only its own rows; the later steps still run."""
        try:
            return fn(*args)
        except Exception as exc:  # any defect: report it in this step's rows, go on
            error = "%s stopped: %s: %s" % (name, type(exc).__name__, str(exc)[:200])
            for key in rows:
                row = self.rows[key]
                if row["status"] is None:
                    self.rows[key] = _row("failed", error=error)
                else:
                    if row["status"] == "read" and key in ("nws_tsu", "nws_tib"):
                        row["status"] = "partial"      # what was read is not all in the list groups
                    row["error"] = "; ".join(e for e in (row["error"], error) if e)
            return default

    def run(self, previous_url, held, official):
        self._step("previous", ("previous_ledger", "previous_state"), self.previous, previous_url, held)
        self._step("index_previous", ("previous_ledger",), self.index_previous)
        self._step("nws_list TSU", ("nws_tsu",), self.nws_list, "TSU")
        self._step("nws_list TIB", ("nws_tib",), self.nws_list, "TIB")
        caps = self._step("newest", ("atom", "newest", "cap"), self.newest, official, default=[])
        self._step("page_record", ("atom",), self.page_record, official)
        self._step("chain", ("cap_chain",), self.chain, caps)
        probe_caps = self._step("probes", ("probes",), self.probes, default=[])
        self._step("chain_more", ("cap_chain",), self.chain_more, probe_caps)
        self._step("list_groups", ("nws_tsu", "nws_tib"), self.list_groups)


def fetch_history(*, cache, previous_url: str | None, held: dict | None = None,
                  official: dict | None = None) -> dict:
    """What the official ledger is built from, with a row per source. GET only; never raises.

    previous_url: the folder of the page's published data (ending in "/"), or
    None on a local server, where `held` (the ledger in memory) is used.
    official: the status from ntwc.fetch_official_status at this poll, or None.

    Returns {"records", "list_groups", "series_read", "products", "previous_ledger",
    "previous_state", "sources"}: the identified records, this build's groups of list records,
    the series read in full (key -> number of the newest message), the fetch cache of NWS
    products that were read, the previous copy and the source rows.
    """
    result = {"records": [], "list_groups": [], "series_read": {}, "products": {},
              "previous_ledger": None, "previous_state": None,
              "sources": {k: _row() for k in SOURCE_KEYS}}
    try:
        _History(cache, result).run(previous_url, held, official)
        error = "not reached"
    except Exception as exc:  # a defect outside the steps: report it in the rows, never raise
        error = "history fetch stopped: %s: %s" % (type(exc).__name__, str(exc)[:200])
    for row in result["sources"].values():
        if row["status"] is None:
            row["status"] = "failed"
            row["error"] = error
    return result


__all__ = ["fetch_history", "record_from_cap", "record_from_text", "group_list_records", "origin_minute",
           "LEDGER_SCHEMA", "SOURCE_KEYS"]
