"""Official levels from every NTWC message series still in force (the module's first rule).

The page used to take its level from the newest NTWC message of any earthquake, so a newer
information statement about another earthquake could lower an older warning that was still in
force. This file reads each region's level as the highest among everything official that is in
force, and never lowers a level without the official record that lowers it. The rules are in
docs/CONTRACT.md 7e; in short:
- A series is kept from one build to the next only when it is identified by its CAP incidents
  id (key "<centre>-<id>", "paaq-tpaoox"). Everything read without a CAP id is a list reading:
  built from scratch at every build, never stored as a series, never joined to one, no key.
  The ledger lists this build's list readings; the next build does not read them back.
- A region's level is the highest of every identified series in force, every list reading in
  force, the NWS zone alert and the newest message. It falls below a previous guarded reading
  only when every basis of that reading is explained at this build (see gate). Anything else is
  kept from the previous copy, labelled as carried, and still published. Nothing refuses a build.
- Missing stays missing. A region nothing was read for is "not_reported", which is not "clear".
- A malformed ledger, record or field is skipped and listed under `rejected`; nothing raises.

Pure: no file access, no network, no clock, no import from the ingest adapters. Callers pass
everything in, built_at included. Record times are compared only with record times; built_at
and retrieved_at are stored and never compared. Every function returns new objects and leaves
its inputs unchanged. All data here is T0: public NTWC and NWS records and this page's own
published copy.

Shapes, as plain dicts (docs/CONTRACT.md is the reference):
- ledger   {"schema", "tier", "built_at", "data_as_of", "history", "series", "list_readings",
            "standing", "levels", "zones", "products", "rejected"}
- SERIES   {"key", "series_id", "center", "folder", "earthquake", "messages", "state",
            "ended_by", "conflicts"}; `folder` is the series' own tsunami.gov address
- LIST READING  {"earthquake", "messages", "state", "ended_by"}: no key
- MESSAGE  {"number", "sent", "sent_basis", "kind", "headline", "wmo_id", "vtec", "levels", "end",
            "test", "source_url", "retrieved_at", "sha256", "sha_of", "cap_url", "nws_product_id",
            "routes"}
- READING  {"level", "basis", "sources": [{"series", "number", "sent", "source_url", "folder"}],
            "list": {"number", "sent", "source_url"} or None, "zone", "carried",
            "carried_reason"} and, for a region, "under": the other guarded readings of the region
A record handed to merge() is a MESSAGE plus "series": {"key", "series_id", "center", "folder",
"earthquake"}. A list record is a MESSAGE plus "series": {"earthquake"}.
"""
from __future__ import annotations

import copy
import re
from datetime import datetime, timezone

SCHEMA = "tsunami-official-ledger/1"
TIER = "T0"

REGIONS = ("AK", "BC", "WA", "OR", "CA")
# Low to high. under_evaluation sits above the quiet levels so that a quiet message about
# another earthquake cannot hide an evaluation in progress.
ORDER = ("not_reported", "no_threat", "information", "under_evaluation", "watch", "advisory", "warning")
ALERT = ("watch", "advisory", "warning")
GUARDED = ALERT + ("under_evaluation",)        # what the never-lower rule protects

KINDS = ALERT + ("information", "cancellation")
END_KEYS = ("cap_cancellation", "vtec_can", "final_sentence")
BASES = ("series", "list", "standing", "nws_zone", "previous_copy", "not_reported")
CARRIED_REASONS = ("series_missing", "history_incomplete", "zone_read_failed", "newest_not_read", "region_absent")
HISTORY_STATES = ("complete", "rebuilt", "carried", "incomplete")

STATEMENTS_KEPT = 40       # statement series kept by prune()
CONFLICTS_KEPT = 20        # differing texts recorded per series
REJECTED_KEPT = 50         # rows of `rejected` written to one ledger
ROWS_ENDED = 5             # ended series listed by summary()
ROWS_STATEMENT = 5         # statement series listed by summary()
UNDER_KEPT = 10            # readings kept under the shown one, per region (the highest are kept)
# Details rows only: a list reading whose newest message has the number of a message an
# identified series holds, sent no more than this many seconds apart, is that message read by
# another route and is not listed a second time. It decides no level.
SAME_MESSAGE_S = 120

# A sort placeholder for a missing time. It only orders "no time" before any time and is never
# written out or shown as a record time.
_NO_TIME = datetime(1, 1, 1, tzinfo=timezone.utc)
_ID_KEY_RE = re.compile(r"^[a-z]{4}-[a-z0-9]+$")
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
_EQ_FIELDS = ("origin_time", "latitude", "longitude", "magnitude", "location_text")
_TEXT_FIELDS = ("headline", "wmo_id", "source_url", "retrieved_at", "cap_url", "nws_product_id")
_LEDGER_STATUS = ("read", "missing", "unreadable")
_STATE_STATUS = ("read", "unreadable", "not_needed")
_LIST_STATUS = ("read", "partial", "failed")


# ---------------------------------------------------------------------------
# levels


def order(level) -> int:
    """Place of a level in ORDER. An unknown value counts as "not_reported" (0)."""
    return ORDER.index(level) if isinstance(level, str) and level in ORDER else 0


def highest(levels) -> str:
    """The highest level by ORDER. The highest of nothing is "not_reported"."""
    best = "not_reported"
    try:
        levels = iter(levels)
    except TypeError:
        return best
    for level in levels:
        if order(level) > order(best):
            best = level
    return best


# ---------------------------------------------------------------------------
# small readers (no clock anywhere)


def _time(text):
    """An ISO 8601 time with a stated offset, as an aware UTC datetime, or None.

    A time with no offset is not guessed at: it reads as missing.
    """
    if not isinstance(text, str):
        return None
    s = text.strip()
    if not s:
        return None
    if s[-1] in "Zz":
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    try:
        return dt.astimezone(timezone.utc)
    except (OverflowError, ValueError):
        return None


def _iso(dt) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _text(value):
    return value if isinstance(value, str) and value else None


def is_id_key(value) -> bool:
    """True for a key a stored series may have: "<centre>-<CAP incidents id>", lower case."""
    return isinstance(value, str) and bool(_ID_KEY_RE.match(value))


def _key(value):
    """A series key in its stored form (lower case, no outer spaces), or None when it is not one."""
    key = value.strip().lower() if isinstance(value, str) else None
    return key if is_id_key(key) else None


def _number(message):
    n = message.get("number") if isinstance(message, dict) else None
    return n if isinstance(n, int) and not isinstance(n, bool) and n >= 1 else None


def _reject(rejected, why, source_url=None):
    rejected.append({"why": why, "source_url": source_url if isinstance(source_url, str) else None})


def _message_key(message):
    n = _number(message)
    return str(n) if n is not None else "s-" + message["sha256"][:16]


def _ordered_items(series):
    """(key, message) pairs, oldest first.

    Messages with no number order by sent time (no time first) and come before numbered ones;
    numbered ones order by number.
    """
    messages = series.get("messages") if isinstance(series, dict) else None
    if not isinstance(messages, dict):
        return []

    def place(item):
        key, message = item
        n = _number(message)
        if n is not None:
            return (1, n, False, _NO_TIME, str(key))
        t = _time(message.get("sent"))
        return (0, 0, t is not None, t or _NO_TIME, str(key))

    return sorted(((k, m) for k, m in messages.items() if isinstance(m, dict)), key=place)


def _ordered(series):
    return [m for _, m in _ordered_items(series)]


def _stated(message, region):
    """The level a message states for a region, or None when it states none.

    "not_reported" in `levels` means the message does not cover the region. A message read
    without its bulletin text (levels null) whose kind is an alert states that kind everywhere.
    """
    levels = message.get("levels")
    if isinstance(levels, dict):
        level = levels.get(region)
        return level if order(level) > 0 else None
    kind = message.get("kind")
    return kind if isinstance(kind, str) and kind in ALERT else None


def _effective(message, region) -> str:
    return _stated(message, region) or "not_reported"


def _newest_time(series):
    times = [t for t in (_time(m.get("sent")) for m in _ordered(series)) if t is not None]
    return max(times) if times else None


def _recency(series):
    t = _newest_time(series)
    return (t is not None, t or _NO_TIME)


def _held_alert(series) -> bool:
    return any(_stated(m, r) in ALERT for m in _ordered(series) for r in REGIONS)


def _blank_reading() -> dict:
    return {"level": "not_reported", "basis": "not_reported", "sources": [], "list": None, "zone": False,
            "carried": False, "carried_reason": None}


def _clean_reading(raw, *, nested=False):
    """A READING in the stored shape, or None when it holds no usable level.

    A source that names no CAP incidents id is dropped. `under` (present only when not empty):
    the other guarded readings of the region, each a READING without `under` of its own.
    """
    if not isinstance(raw, dict) or not isinstance(raw.get("level"), str) or raw["level"] not in ORDER:
        return None
    sources = []
    listed = raw.get("sources")
    for src in listed if isinstance(listed, (list, tuple)) else ():
        key = _key(src.get("series")) if isinstance(src, dict) else None
        if key is None:
            continue
        sources.append({"series": key, "number": _number(src), "sent": _text(src.get("sent")),
                        "source_url": _text(src.get("source_url")), "folder": _text(src.get("folder"))})
    basis = raw.get("basis")
    reason = raw.get("carried_reason")
    by_list = raw.get("list")
    out = {"level": raw["level"],
           "basis": basis if isinstance(basis, str) and basis in BASES else "previous_copy",
           "sources": sources,
           "list": {"number": _number(by_list), "sent": _text(by_list.get("sent")),
                    "source_url": _text(by_list.get("source_url"))} if isinstance(by_list, dict) else None,
           "zone": raw.get("zone") is True, "carried": raw.get("carried") is True,
           "carried_reason": reason if isinstance(reason, str) and reason in CARRIED_REASONS else None}
    if not nested:
        kept = []
        listed = raw.get("under")
        for item in listed if isinstance(listed, (list, tuple)) else ():
            reading = _clean_reading(item, nested=True)
            if reading is not None and reading["level"] in GUARDED:
                kept.append(reading)
        if kept:
            out["under"] = _highest_first(kept)[:UNDER_KEPT]
    return out


def _highest_first(readings) -> list:
    """Readings by level, highest first (the order given is kept among equals)."""
    return sorted(readings, key=lambda r: order(r["level"]), reverse=True)


def _zone_levels(zones) -> dict:
    """Highest NWS zone alert per region from a UGC -> level table. The region is the first two letters."""
    out = {}
    if not isinstance(zones, dict):
        return out
    for code, level in zones.items():
        if not isinstance(code, str) or not isinstance(level, str) or level not in ALERT:
            continue
        region = code[:2].upper()
        if region in REGIONS and order(level) > order(out.get(region)):
            out[region] = level
    return out


# ---------------------------------------------------------------------------
# one series (the same rules read a list reading)


def is_set_aside(series) -> bool:
    """True when a message of the series is marked as a test by CAP status or VTEC class.

    Some message has a CAP status that was read and is not "Actual", or VTEC class "T". The whole
    series then counts for nothing. Test wording in the text never sets a message aside.
    """
    for message in _ordered(series):
        test = message.get("test")
        if not isinstance(test, dict):
            continue
        cap = test.get("cap_status")
        if isinstance(cap, str) and cap.strip() and cap.strip().lower() != "actual":
            return True
        vtec = test.get("vtec_class")
        if isinstance(vtec, str) and vtec.strip().upper() == "T":
            return True
    return False


def is_end(message) -> bool:
    """True when a message ends its series.

    It needs cancellation evidence (a CAP cancellation, every TS VTEC line with action CAN, or a
    final-message sentence) and no alert level in the same message. A message that cancels one
    level and keeps another in force is not an end.
    """
    if not isinstance(message, dict):
        return False
    end = message.get("end")
    if not isinstance(end, dict) or not any(end.get(k) is True for k in END_KEYS):
        return False
    levels = message.get("levels")
    if isinstance(levels, dict):
        return not any(isinstance(lv, str) and lv in ALERT for lv in levels.values())
    kind = message.get("kind")
    return not (isinstance(kind, str) and kind in ALERT)


def series_reading(series, region) -> dict:
    """What a series says for a region: {"level", "number", "sent", "source_url", "carried", "carried_reason"}.

    The newest message's level. When that message does not name the region and is not an end, the
    walk goes back to (not across) the last end message and takes the first stated level; that
    reading is carried, reason "region_absent". number, sent and source_url are those of the
    message the level came from.
    """
    messages = _ordered(series)
    if not messages:
        return {"level": "not_reported", "number": None, "sent": None, "source_url": None,
                "carried": False, "carried_reason": None}

    def reading(message, level, carried):
        return {"level": level, "number": _number(message), "sent": _text(message.get("sent")),
                "source_url": _text(message.get("source_url")), "carried": carried,
                "carried_reason": "region_absent" if carried else None}

    newest = messages[-1]
    level = _stated(newest, region)
    if level is not None:
        return reading(newest, level, False)
    if not is_end(newest):
        for message in reversed(messages[:-1]):
            level = _stated(message, region)
            if level is not None:
                return reading(message, level, True)
            if is_end(message):
                break
    return reading(newest, "not_reported", False)


def series_state(series) -> dict:
    """{"state", "ended_by"} of a series, read from its own messages only.

    "set_aside": a test (is_set_aside). "ended": the newest message is an end. "in_force": a
    message after the last end states an alert level for a region, or a region reads
    under_evaluation. "statement": anything else. Age, other series, a feed that stopped listing
    the series and the model play no part.
    """
    if is_set_aside(series):
        return {"state": "set_aside", "ended_by": None}
    messages = _ordered(series)
    if not messages:
        return {"state": "statement", "ended_by": None}
    newest = messages[-1]
    if is_end(newest):
        return {"state": "ended",
                "ended_by": {"number": _number(newest), "sent": _text(newest.get("sent")),
                             "basis": [k for k in END_KEYS if newest["end"].get(k) is True]}}
    for message in reversed(messages):
        if is_end(message):
            break
        if any(_stated(message, r) in ALERT for r in REGIONS):
            return {"state": "in_force", "ended_by": None}
    if any(series_reading(series, r)["level"] == "under_evaluation" for r in REGIONS):
        return {"state": "in_force", "ended_by": None}
    return {"state": "statement", "ended_by": None}


# ---------------------------------------------------------------------------
# merge


def _blank_series(key) -> dict:
    return {"key": key, "series_id": None, "center": None, "folder": None,
            "earthquake": {f: None for f in _EQ_FIELDS}, "messages": {}, "state": "statement",
            "ended_by": None, "conflicts": []}


def _clean_earthquake(raw) -> dict:
    out = {f: None for f in _EQ_FIELDS}
    if isinstance(raw, dict):
        for field in _EQ_FIELDS:
            value = raw.get(field)
            if isinstance(value, (str, int, float)) and not isinstance(value, bool) and value != "":
                out[field] = value
    return out


def _clean_message(raw, rejected):
    """One MESSAGE in the stored shape, or None when it cannot be keyed.

    A field that is not understood reads as missing and is listed in `rejected`. Only the fields
    of the MESSAGE shape are kept, so bulletin text handed in by mistake is never stored.
    """
    if not isinstance(raw, dict):
        _reject(rejected, "message is not an object")
        return None
    url = _text(raw.get("source_url"))

    def bad(field):
        _reject(rejected, "message field %s not understood; read as not reported" % field, url)

    out: dict = {"number": None, "sent": None, "sent_basis": None, "kind": None, "headline": None, "wmo_id": None,
           "vtec": [], "levels": None, "end": {k: None for k in END_KEYS},
           "test": {"cap_status": None, "vtec_class": None, "wording": False},
           "source_url": None, "retrieved_at": None, "sha256": None, "sha_of": None,
           "cap_url": None, "nws_product_id": None, "routes": []}

    if raw.get("number") is not None:
        out["number"] = _number(raw)
        if out["number"] is None:
            bad("number")
    if raw.get("sent") is not None:
        sent = _time(raw["sent"])
        if sent is None:
            bad("sent")
        else:
            out["sent"] = _iso(sent)
            basis = raw.get("sent_basis")
            out["sent_basis"] = basis if isinstance(basis, str) and basis in ("cap", "bulletin") else None
    kind = raw.get("kind")
    if isinstance(kind, str) and kind in KINDS:
        out["kind"] = kind
    elif kind is not None:
        bad("kind")
    for field in _TEXT_FIELDS:
        value = raw.get(field)
        if isinstance(value, str):
            out[field] = value or None
        elif value is not None:
            bad(field)
    for field in ("vtec", "routes"):
        value = raw.get(field)
        if isinstance(value, (list, tuple)):
            out[field] = list(dict.fromkeys(v for v in value if isinstance(v, str) and v))
        elif value is not None:
            bad(field)

    levels = raw.get("levels")
    if isinstance(levels, dict):
        out["levels"] = {}
        for region in REGIONS:
            level = levels.get(region)
            if isinstance(level, str) and level in ORDER:
                out["levels"][region] = level
            else:
                out["levels"][region] = "not_reported"
                if level is not None:
                    bad("levels." + region)
    elif levels is not None:
        bad("levels")

    end = raw.get("end")
    if isinstance(end, dict):
        for name in END_KEYS:
            if isinstance(end.get(name), bool):
                out["end"][name] = end[name]
            elif end.get(name) is not None:
                bad("end." + name)
    elif end is not None:
        bad("end")

    test = raw.get("test")
    if isinstance(test, dict):
        for name in ("cap_status", "vtec_class"):
            value = test.get(name)
            if isinstance(value, str):
                out["test"][name] = value.strip() or None
            elif value is not None:
                bad("test." + name)
        out["test"]["wording"] = test.get("wording") is True
    elif test is not None:
        bad("test")

    sha = raw.get("sha256")
    if isinstance(sha, str) and _SHA_RE.match(sha.strip().lower()):
        out["sha256"] = sha.strip().lower()
        sha_of = raw.get("sha_of")
        out["sha_of"] = sha_of if isinstance(sha_of, str) and sha_of in ("bulletin", "cap") else None
    elif sha is not None:
        bad("sha256")

    if out["number"] is None and out["sha256"] is None:
        _reject(rejected, "message has neither a number nor a sha256; it cannot be stored", url)
        return None
    return out


def _fill_message(out, reading):
    """Fill the null fields of a stored message from a second reading. Nothing stored is replaced."""
    for field in ("number", "kind", "headline", "wmo_id", "cap_url", "nws_product_id"):
        if out[field] is None and reading[field] is not None:
            out[field] = reading[field]
    if out["sent"] is None and reading["sent"] is not None:
        out["sent"], out["sent_basis"] = reading["sent"], reading["sent_basis"]
    if out["source_url"] is None and out["retrieved_at"] is None:
        out["source_url"], out["retrieved_at"] = reading["source_url"], reading["retrieved_at"]
    if out["sha256"] is None and reading["sha256"] is not None:
        out["sha256"], out["sha_of"] = reading["sha256"], reading["sha_of"]
    if out["levels"] is None and reading["levels"] is not None:
        out["levels"] = dict(reading["levels"])
    for name in END_KEYS:
        if out["end"][name] is None and reading["end"][name] is not None:
            out["end"][name] = reading["end"][name]
    for name in ("cap_status", "vtec_class"):
        if out["test"][name] is None and reading["test"][name] is not None:
            out["test"][name] = reading["test"][name]
    for field in ("vtec", "routes"):
        out[field] = list(dict.fromkeys(out[field] + reading[field]))


def _merge_message(stored, reading, series) -> dict:
    """A stored message and a second reading of the same message key.

    Always: nothing stored is replaced, null fields are filled, and the route is added. That
    covers the same text read again and the other document of the same message (the bulletin
    beside its CAP). When the same kind of text comes with a different sha256, the stored message
    stays, each region keeps the higher level, and the reading is listed under `conflicts`;
    evidence the stored reading did not have (a CAP status, VTEC lines) is still filled in.
    """
    out = copy.deepcopy(stored)
    a, b = stored["sha256"], reading["sha256"]
    other_document = (stored["sha_of"] is not None and reading["sha_of"] is not None
                      and stored["sha_of"] != reading["sha_of"])
    if not (a is None or b is None or a == b or other_document):
        if isinstance(stored["levels"], dict) or isinstance(reading["levels"], dict):
            out["levels"] = {r: highest([_effective(stored, r), _effective(reading, r)]) for r in REGIONS}
        elif reading["kind"] in ALERT and order(reading["kind"]) > order(stored["kind"]):
            out["kind"] = reading["kind"]
        known = any(c.get("number") == reading["number"] and c.get("sha256") == b for c in series["conflicts"])
        if not known and len(series["conflicts"]) < CONFLICTS_KEPT:
            series["conflicts"].append({"number": reading["number"], "sha256": b,
                                        "source_url": reading["source_url"],
                                        "retrieved_at": reading["retrieved_at"]})
    _fill_message(out, reading)
    if other_document and stored["sha_of"] == "cap" and b is not None:
        # sha256 is that of the bulletin text once the bulletin has been read; the CAP hash
        # stood in only while the CAP was the only document read.
        out["sha256"], out["sha_of"] = b, reading["sha_of"]
    return out


def _put_message(series, message):
    key = _message_key(message)
    held = series["messages"].get(key)
    series["messages"][key] = copy.deepcopy(message) if held is None else _merge_message(held, message, series)


def _fill_head(series, head):
    """Fill the null series fields from another reading of the series."""
    for field in ("series_id", "center", "folder"):
        if series[field] is None and head[field] is not None:
            series[field] = head[field]
    _fill_quake(series["earthquake"], head["earthquake"])


def _fill_quake(held, quake):
    for field in _EQ_FIELDS:
        if held[field] is None and quake[field] is not None:
            held[field] = quake[field]


def _head(key, raw) -> dict:
    """The series fields of a stored series or of a record's series block."""
    out = _blank_series(key)
    for field in ("series_id", "center", "folder"):
        out[field] = _text(raw.get(field))
    out["earthquake"] = _clean_earthquake(raw.get("earthquake"))
    return out


def _clean_series(map_key, raw, rejected):
    """One stored SERIES in the stored shape, or None when it cannot be used.

    A series stored under anything but a CAP incidents id is not kept.
    """
    if not isinstance(raw, dict):
        _reject(rejected, "stored series %s is not an object" % (map_key,))
        return None
    key = _key(raw.get("key")) or _key(map_key)
    if key is None:
        _reject(rejected, "stored series %s is not keyed by a CAP incidents id; it is not kept" % (map_key,))
        return None
    out = _head(key, raw)
    conflicts = raw.get("conflicts")
    for conflict in conflicts if isinstance(conflicts, (list, tuple)) else ():
        if not isinstance(conflict, dict) or len(out["conflicts"]) >= CONFLICTS_KEPT:
            continue
        row = {"number": _number(conflict), "sha256": _text(conflict.get("sha256")),
               "source_url": _text(conflict.get("source_url")), "retrieved_at": _text(conflict.get("retrieved_at"))}
        if row not in out["conflicts"]:
            out["conflicts"].append(row)
    messages = raw.get("messages")
    if isinstance(messages, dict):
        for name in sorted(messages, key=str):
            message = _clean_message(messages[name], rejected)
            if message is not None:
                _put_message(out, message)
    elif messages is not None:
        _reject(rejected, "stored series %s has no readable messages" % key)
    return out


def _record_parts(record, rejected):
    """(series key, series head, message) of one record, or None when it cannot be placed."""
    if not isinstance(record, dict):
        _reject(rejected, "record is not an object")
        return None
    url = _text(record.get("source_url"))
    block = record.get("series")
    key = _key(block.get("key")) if isinstance(block, dict) else None
    if key is None:
        _reject(rejected, "record names no CAP incidents id; it is not stored as a series", url)
        return None
    message = _clean_message(record, rejected)
    if message is None:
        return None
    return key, _head(key, block), message


def _record_place(part):
    key, _, message = part
    n = message["number"]
    return (key, 0 if n is None else 1, n or 0, _message_key(message),
            0 if message["sha_of"] == "bulletin" else 1, message["sha256"] or "", message["source_url"] or "")


def _with_state(series) -> dict:
    """The series with its messages in order and its state fields recomputed from its messages."""
    series["messages"] = dict(_ordered_items(series))
    series.update(series_state(series))
    return series


def merge(old_series, records) -> dict:
    """Join stored series with newly read records: {"series": {...}, "rejected": [...]}.

    Only series identified by a CAP incidents id: a stored series or a record under any other
    key is listed under `rejected` and not kept. Monotone: the union of series and, inside a
    series, the union of messages by key (the number, or "s-" plus sixteen characters of the
    sha256 when a message has no number). A stored value is never replaced; a second reading
    fills null fields only. merge(merge(o, r), r) equals merge(o, r), and merge(o, []) keeps o.
    The order of `records` does not matter to which messages are held or to any level.
    """
    rejected = []
    series_map = {}
    if isinstance(old_series, dict):
        for name in sorted(old_series, key=str):
            series = _clean_series(name, old_series[name], rejected)
            if series is None:
                continue
            held = series_map.setdefault(series["key"], series)
            if held is not series:
                _fill_head(held, series)
                for _, message in _ordered_items(series):
                    _put_message(held, message)
    elif old_series is not None:
        _reject(rejected, "stored series are not an object")

    parts = []
    if isinstance(records, (list, tuple)):
        for record in records:
            part = _record_parts(record, rejected)
            if part is not None:
                parts.append(part)
    elif records is not None:
        _reject(rejected, "records are not a list")

    for key, head, message in sorted(parts, key=_record_place):
        series = series_map.setdefault(key, _blank_series(key))
        _fill_head(series, head)
        _put_message(series, message)
    return {"series": {k: _with_state(series_map[k]) for k in sorted(series_map)}, "rejected": rejected}


def list_readings(groups) -> dict:
    """This build's list readings from its groups of list records: {"readings": [...], "rejected": [...]}.

    Each group (messages read without a CAP id that the adapter grouped at this build) becomes
    one LIST READING, read by the same in-series rules as a series. A text with test wording
    and no CAP status or VTEC class to settle it makes no reading at all. Nothing here is
    stored from one build to the next, and a list reading has no key.
    """
    rejected, readings = [], []
    for group in groups if isinstance(groups, (list, tuple)) else ():
        reading = {"earthquake": {f: None for f in _EQ_FIELDS}, "messages": {}, "conflicts": []}
        parts = []
        for record in group if isinstance(group, (list, tuple)) else ():
            message = _clean_message(record, rejected)
            if message is None:
                continue
            test = message["test"]
            if test["wording"] and test["cap_status"] is None and test["vtec_class"] is None:
                _reject(rejected, "test wording with no CAP status or VTEC class to settle it: no reading",
                        message["source_url"])
                continue
            block = record.get("series")
            parts.append(("", _clean_earthquake(block.get("earthquake") if isinstance(block, dict) else None), message))
        for _, quake, message in sorted(parts, key=_record_place):
            _fill_quake(reading["earthquake"], quake)
            _put_message(reading, message)
        if reading["messages"]:
            del reading["conflicts"]
            readings.append(_with_state(reading))
    readings.sort(key=lambda r: (_recency(r), sorted(r["messages"])), reverse=True)
    return {"readings": readings, "rejected": rejected}


def prune(series_map) -> dict:
    """Drop statement series beyond the newest STATEMENTS_KEPT by newest sent time.

    Only series in state "statement" that never stated an alert level are dropped, and never the
    standing message's series, so pruning can change no level. A series that held an alert is
    kept for good, so a partial re-read cannot bring it back in force.
    """
    if not isinstance(series_map, dict):
        return {}
    held = {k: s for k, s in series_map.items() if isinstance(s, dict)}
    spot = standing(held)
    keep = spot["series"] if spot else None
    loose = [k for k in sorted(held, key=str)
             if series_state(held[k])["state"] == "statement" and not _held_alert(held[k])]
    loose.sort(key=lambda k: _recency(held[k]), reverse=True)
    dropped = {k for k in loose[STATEMENTS_KEPT:] if k != keep}
    return {k: copy.deepcopy(s) for k, s in held.items() if k not in dropped}


def _usable(series_map, lists):
    held = {k: s for k, s in series_map.items() if isinstance(s, dict)} if isinstance(series_map, dict) else {}
    return held, [r for r in lists if isinstance(r, dict)] if isinstance(lists, (list, tuple)) else []


def _spot(held, lists):
    """(holder, series key or None, number) of the standing message, or None when none is held."""
    best = None
    for key, holder in [(k, held[k]) for k in sorted(held, key=str)] + [(None, r) for r in lists]:
        if is_set_aside(holder):
            continue
        for message in _ordered(holder):
            t = _time(message.get("sent"))
            n = _number(message)
            place = (t is not None, t or _NO_TIME, n or 0)
            if best is None or place > best[0]:
                best = (place, holder, key, n)
    return None if best is None else best[1:]


def standing(series_map, lists=None):
    """The standing message: the newest message of any series or list reading that is not set aside.

    Newest by sent time, then by number. Returns {"series", "number"} (series None when a list
    reading holds it), or None when no message is held. A message with no sent time orders
    before every message that has one.
    """
    spot = _spot(*_usable(series_map, lists))
    return None if spot is None else {"series": spot[1], "number": spot[2]}


# ---------------------------------------------------------------------------
# levels per region


def _one(level, basis, *, source=None, by_list=None, zone=False, carried=False) -> dict:
    return {"level": level, "basis": basis, "sources": [source] if source else [], "list": by_list, "zone": zone,
            "carried": carried, "carried_reason": "region_absent" if carried else None}


def _parts(reading) -> list:
    """A region's READING as one reading per basis it stands on: each identified series, the list
    reading, the zone alert, or the reading itself when it names none (no basis recorded)."""
    out = []
    for whole in ([reading] + list(reading.get("under") or [])) if reading and order(reading["level"]) > 0 else ():
        plain = {k: v for k, v in whole.items() if k != "under"}
        basis = plain["basis"]
        split = [dict(plain, basis=basis if basis in ("series", "standing") else "series", sources=[s], list=None,
                      zone=False) for s in plain["sources"]]
        if plain["list"]:
            split.append(dict(plain, basis=basis if basis == "standing" else "list", sources=[], zone=False))
        if plain["zone"]:
            split.append(dict(plain, basis="nws_zone", sources=[], list=None))
        out += split or [plain]
    return out


def _shown(parts) -> dict:
    """The region's READING from its one-basis readings: the highest shown, the other guarded ones under it.

    Readings that are not carried and give the top level are shown as one reading that names
    them all. A carried one is shown only when nothing else gives the level.
    """
    if not parts:
        return _blank_reading()
    top = highest(p["level"] for p in parts)
    at = [p for p in parts if p["level"] == top]
    givers = [p for p in at if not p["carried"]] or at[:1]
    sources = []
    for p in givers:
        sources += [s for s in p["sources"] if s not in sources]
    names = [p["basis"] for p in givers]
    # "list" only when no identified series gives the level: a level whose only basis is a list reading
    basis = "standing" if sources and "series" not in names else next(b for b in BASES if b in names)
    shown = {"level": top, "basis": basis,
             "sources": sources, "list": next((p["list"] for p in givers if p["list"]), None),
             "zone": any(p["zone"] for p in givers), "carried": givers[0]["carried"],
             "carried_reason": givers[0]["carried_reason"]}
    rest = []
    for p in parts:
        if p["level"] in GUARDED and not any(p is g for g in givers) and p not in rest:
            rest.append(p)
    if rest:
        shown["under"] = _highest_first(rest)[:UNDER_KEPT]
    return shown


def region_levels(series_map, zones, lists=None) -> dict:
    """A READING per region from the series held, this build's list readings and the NWS zone alerts.

    Per region the highest, by ORDER, of: the reading of every identified series in force; the
    reading of every list reading in force; the reading of whatever holds the standing message;
    the highest NWS zone alert of the region when `zones` is a table (UGC code -> level).
    `zones` None means the NWS alert list was not read. Ended and statement series count only
    while they hold the standing message. No series is matched with a list reading: the same
    message counted twice gives the same highest level. `sources` names every identified series
    that gives the top level; `list` the list reading's message when one gives it; `under` every
    other guarded reading of the region, so the next build knows every basis there was.
    """
    held, lists = _usable(series_map, lists)
    spot = _spot(held, lists)
    zone_top = _zone_levels(zones)
    counted = []            # (key or None, holder, in force): what is in force, and what holds the standing message
    for key, holder in [(k, held[k]) for k in sorted(held, key=str)] + [(None, r) for r in lists]:
        in_force = series_state(holder)["state"] == "in_force"
        if in_force or (spot and spot[0] is holder):
            counted.append((key, holder, in_force))
    out = {}
    for region in REGIONS:
        parts = []
        for key, holder, in_force in counted:
            r = series_reading(holder, region)
            if order(r["level"]) == 0:
                continue
            message = {"number": r["number"], "sent": r["sent"], "source_url": r["source_url"]}
            if key is None:
                parts.append(_one(r["level"], "list" if in_force else "standing", carried=r["carried"], by_list=message))
            else:
                parts.append(_one(r["level"], "series" if in_force else "standing", carried=r["carried"],
                                  source=dict(message, series=key, folder=_text(holder.get("folder")))))
        if region in zone_top:
            parts.append(_one(zone_top[region], "nws_zone", zone=True))
        out[region] = _shown(parts)
    return out


def previous_levels(previous_ledger, previous_state):
    """The previous copy's READING per region, or None when nothing of it could be read.

    Per region, the first of these that holds a usable level: the previous ledger's `levels`; the
    previous state's official_ledger.region_levels; the older official.region_levels, as basis
    "previous_copy" with no basis recorded. A region none of them names reads "not_reported".
    """
    tables = []
    if isinstance(previous_ledger, dict) and isinstance(previous_ledger.get("levels"), dict):
        tables.append({r: _clean_reading(previous_ledger["levels"].get(r)) for r in REGIONS})
    if isinstance(previous_state, dict):
        summary_block = previous_state.get("official_ledger")
        if isinstance(summary_block, dict) and isinstance(summary_block.get("region_levels"), dict):
            tables.append({r: _clean_reading(summary_block["region_levels"].get(r)) for r in REGIONS})
        official = previous_state.get("official")
        if isinstance(official, dict) and isinstance(official.get("region_levels"), dict):
            older = {}
            for region in REGIONS:
                level = official["region_levels"].get(region)
                older[region] = None
                if isinstance(level, str) and level in ORDER:
                    older[region] = dict(_blank_reading(), level=level, basis="previous_copy")
            tables.append(older)
    out, found = {}, False
    for region in REGIONS:
        reading = next((t[region] for t in tables if t[region] is not None), None)
        found = found or reading is not None
        out[region] = reading or _blank_reading()
    return out if found else None


def _clean_zone_table(table) -> dict:
    if not isinstance(table, dict):
        return {}
    return {r: table[r] for r in REGIONS if isinstance(table.get(r), str) and table[r] in ALERT}


def previous_zones(previous_ledger, previous_state) -> dict:
    """The zone table (region -> alert level) last read: the previous ledger's, else the previous state's."""
    zones = previous_ledger.get("zones") if isinstance(previous_ledger, dict) else None
    if isinstance(zones, dict):
        return _clean_zone_table(zones.get("levels"))
    block = previous_state.get("official_ledger") if isinstance(previous_state, dict) else None
    return _clean_zone_table(block.get("zone_levels") if isinstance(block, dict) else None)


def _not_explained(prior, held, series_read, lists_read, zones_read, newest_read):
    """Why a one-basis previous reading may not be dropped at this build, or None when it is explained."""
    if prior["sources"]:
        key, named = prior["sources"][0]["series"], prior["sources"][0]["number"]
        through = series_read.get(key) if isinstance(series_read, dict) else None
        numbers = [n for n in (_number(m) for m in _ordered(held.get(key))) if n is not None]
        full = isinstance(through, int) and not isinstance(through, bool) and bool(numbers) and max(numbers) == through
        # and the series as held must hold the very message the reading names
        return None if full and (named is None or named in numbers) else "series_missing"
    if prior["list"]:
        return None if lists_read is True else "history_incomplete"
    if prior["zone"]:
        return None if zones_read is True else "zone_read_failed"
    if lists_read is not True:
        return "history_incomplete"
    if zones_read is not True:
        return "zone_read_failed"
    return None if newest_read is True else "newest_not_read"


def _same_basis(a, b) -> bool:
    if a["sources"] and b["sources"]:
        return a["sources"][0]["series"] == b["sources"][0]["series"]
    return bool(a["list"] and b["list"]) or (a["zone"] and b["zone"])


def gate(candidate, previous, series_map, *, series_read=None, lists_read, zones_read, newest_read=False,
         held_zones=None) -> dict:
    """The never-lower gate: a READING per region. It carries a level; it never fails a build.

    Every previous reading of a region (the one shown and those under it) is taken apart into
    the bases it stood on. A guarded one (watch, advisory, warning, under evaluation) is dropped
    only when its basis is explained at this build:
      a. an identified series: `series_read` names it with the number of its newest message
         (its own documents were read in full at this build: no read of it failed and the
         next number was found absent), and the series as held holds the message the reading
         names. What the series now states is then in the candidate: a lower level, an end,
         or nothing when its own CAP status sets it aside as a test. No other series and no
         list reading explains it;
      b. a list reading: both NWS lists and every product they name were read (`lists_read`);
         this build's own list readings, in the candidate, then decide;
      c. an NWS zone alert: the alert list was read (`zones_read`);
      d. no basis recorded: the newest message, both lists in full and the alert list were read.
    A previous reading that is not explained is kept, with carried true and the reason, unless
    the candidate holds the same basis at the same level or higher. It keeps its basis, so a
    later build can explain and release it. When the candidate holds the same identified series
    at the same level (the ledger still holds the series, but its own documents were not read
    in full at this build), that candidate reading is itself the kept one: it is marked carried,
    reason "series_missing", and no level changes. A higher level of that series is one read at
    this build and is not marked. The region shows the highest reading; the other guarded ones
    wait under it. Falls among not_reported, no_threat and information are not gated.

    held_zones: the zone table (region -> level) last read, handed in while the alert list is
    not read at this build. Each alert level in it counts as one more previous zone reading.
    """
    out = {}
    held = series_map if isinstance(series_map, dict) else {}
    table = _clean_zone_table(held_zones) if zones_read is not True else {}
    for region in REGIONS:
        reading = _clean_reading(candidate.get(region)) if isinstance(candidate, dict) else None
        reading = reading or _blank_reading()
        read = _parts(reading)                  # what this build's own sources give
        priors = _parts(_clean_reading(previous.get(region)) if isinstance(previous, dict) else None)
        if region in table:
            priors.append(_one(table[region], "nws_zone", zone=True))
        kept, marked = [], False
        for prior in priors:
            if prior["level"] not in GUARDED:
                continue
            reason = _not_explained(prior, held, series_read, lists_read, zones_read, newest_read)
            if reason is None:
                continue
            same = [p for p in read if _same_basis(prior, p) and order(p["level"]) >= order(prior["level"])]
            if same:
                for p in same if reason == "series_missing" else ():
                    if p["level"] == prior["level"] and not p["carried"]:
                        p.update(carried=True, carried_reason=reason)
                        marked = True
                continue
            prior = dict(prior, carried=True, carried_reason=reason)
            if prior not in kept:
                kept.append(prior)
        out[region] = _shown(read + kept) if kept or marked else reading
    return out


# ---------------------------------------------------------------------------
# history


def _status(row):
    if isinstance(row, str):
        return row
    if isinstance(row, dict) and isinstance(row.get("status"), str):
        return row["status"]
    return None


def history_state(sources) -> dict:
    """The ledger's "history" block from the source rows of one build.

    Previous ledger read and both NWS lists read: "complete". Ledger not read, both lists read:
    "rebuilt". Ledger read, a list not read: "carried". Neither: "incomplete". A "partial" list
    is not read. A row that is absent counts as not read. Each row may be a ROW dict or a bare
    status word. With neither a previous ledger nor a previous state read there is nothing to
    carry, and the reason says so.
    """
    rows = sources if isinstance(sources, dict) else {}
    ledger = _status(rows.get("previous_ledger"))
    ledger = ledger if ledger in _LEDGER_STATUS else "unreadable"
    state_row = _status(rows.get("previous_state"))
    if state_row not in _STATE_STATUS:
        state_row = "not_needed" if ledger == "read" and state_row is None else "unreadable"
    lists = {}
    for name in ("nws_tsu", "nws_tib"):
        status = _status(rows.get(name))
        lists[name] = status if status in _LIST_STATUS else "failed"
    ledger_read = ledger == "read"
    lists_read = all(v == "read" for v in lists.values())
    label = {"nws_tsu": "TSU", "nws_tib": "TIB"}
    if ledger_read and lists_read:
        state, reason = "complete", None
    elif lists_read:
        state = "rebuilt"
        reason = "The previous ledger was not read (%s). Both NWS message lists were read." % ledger
    elif ledger_read:
        state = "carried"
        reason = "The previous ledger was read. Not read in full: %s." % ", ".join(
            "NWS message list %s (%s)" % (label[n], lists[n]) for n in lists if lists[n] != "read")
    else:
        state = "incomplete"
        reason = ("Neither the previous ledger (%s) nor both NWS message lists (TSU %s, TIB %s) were read."
                  % (ledger, lists["nws_tsu"], lists["nws_tib"]))
    # reason is None only when the ledger was read, which the first test excludes
    if reason is not None and not ledger_read and state_row != "read":
        reason += " No previous copy of this page was read, so no level is carried from one."
    errors = []
    for name in sorted(rows, key=str):
        row = rows[name]
        if isinstance(row, dict) and isinstance(row.get("error"), str) and row["error"] and len(errors) < 20:
            errors.append("%s: %s" % (name, row["error"][:200]))
    return {"state": state, "reason": reason, "errors": errors,
            "sources": {"previous_ledger": ledger, "previous_state": state_row,
                        "nws_tsu": lists["nws_tsu"], "nws_tib": lists["nws_tib"]}}


# ---------------------------------------------------------------------------
# a whole ledger


def _clean_products(products) -> dict:
    """The fetch cache: NWS products that were read, each with its text, source_url and retrieved_at.

    Not identity: it holds what was read, never a series key or a grouping decision.
    """
    out = {}
    for pid in sorted(products, key=str) if isinstance(products, dict) else ():
        row = products[pid]
        if isinstance(pid, str) and isinstance(row, dict) \
                and all(_text(row.get(f)) for f in ("list", "text", "source_url", "retrieved_at")):
            out[pid] = {f: row[f] for f in ("list", "text", "source_url", "retrieved_at")}
    return out


def build(*, previous_ledger, previous_state, records, sources, zones, built_at, list_groups=None,
          series_read=None, products=None) -> dict:
    """One whole ledger: merge, prune, this build's list readings, region levels, the gate.

    previous_ledger   the ledger the previous build published, or None
    previous_state    the previous state.json, used for its levels and zone table, or None
    records           identified messages read at this build (see merge)
    sources           the source rows of this build (see history_state; "newest" says whether
                      the newest message was read)
    zones             NWS zone alerts, UGC code -> level; None when that list was not read (the
                      zone table last read is then kept and still counts)
    built_at          the build time, stored as given and never compared with a record time
    list_groups       messages read without a CAP id, as the adapter grouped them at this build
    series_read       series key -> number of its newest message, for each series whose own
                      documents were read at this build with the next number found absent
    products          the adapter's fetch cache, stored as given (see _clean_products)

    Nothing of the previous ledger's list readings is read. With every input empty this is
    still a valid ledger: all regions "not_reported", history "incomplete". Missing or broken
    history never stops a build.
    """
    usable = (isinstance(previous_ledger, dict) and previous_ledger.get("schema") == SCHEMA
              and isinstance(previous_ledger.get("series"), dict))
    rows = dict(sources) if isinstance(sources, dict) else {}
    extra = []
    if previous_ledger is not None and not usable:
        _reject(extra, "previous ledger not understood (not schema %s); its series were not used" % SCHEMA)
    if not usable and _status(rows.get("previous_ledger")) == "read":
        rows["previous_ledger"] = {"status": "unreadable",
                                   "error": "what was read is not a ledger of schema %s" % SCHEMA}
    history = history_state(rows)

    merged = merge(previous_ledger["series"] if usable else None, records)
    series_map = prune(merged["series"])
    listed = list_readings(list_groups)
    zones_read = isinstance(zones, dict)
    # While the NWS alert list cannot be read, the last zone table read is kept (read false) and
    # no region reads below it. A read of the list replaces the table, so a zone level still
    # ends only by a read that no longer lists it.
    zone_table = _zone_levels(zones) if zones_read else previous_zones(previous_ledger if usable else None,
                                                                       previous_state)
    candidate = region_levels(series_map, zones if zones_read else None, listed["readings"])
    levels = gate(candidate, previous_levels(previous_ledger, previous_state), series_map,
                  series_read=series_read,
                  lists_read=all(history["sources"][n] == "read" for n in ("nws_tsu", "nws_tib")),
                  zones_read=zones_read, newest_read=_status(rows.get("newest")) == "read",
                  held_zones=None if zones_read else zone_table)

    times = [t for s in list(series_map.values()) + listed["readings"] for t in [_newest_time(s)] if t is not None]
    rejected = extra + merged["rejected"] + listed["rejected"]
    if len(rejected) > REJECTED_KEPT:
        more = len(rejected) - REJECTED_KEPT
        rejected = rejected[:REJECTED_KEPT] + [{"why": "%d more not listed" % more, "source_url": None}]
    return {"schema": SCHEMA, "tier": TIER,
            "built_at": built_at if isinstance(built_at, str) else None,
            "data_as_of": _iso(max(times)) if times else None,
            "history": history,
            "series": series_map,
            "list_readings": listed["readings"],
            "standing": standing(series_map, listed["readings"]),
            "levels": levels,
            "zones": {"read": zones_read, "levels": zone_table},
            "products": _clean_products(products),
            "rejected": rejected}


def _row(key, holder, state) -> dict:
    newest = (_ordered(holder) or [{}])[-1]
    return {"key": key, "series_id": _text(holder.get("series_id")), "list": key is None,
            "folder": _text(holder.get("folder")), "state": state["state"], "ended_by": state["ended_by"],
            "earthquake": _clean_earthquake(holder.get("earthquake")),
            "regions": {r: series_reading(holder, r)["level"] for r in REGIONS},
            "newest": {"number": _number(newest), "sent": _text(newest.get("sent")),
                       "kind": _text(newest.get("kind")), "headline": _text(newest.get("headline")),
                       "source_url": _text(newest.get("source_url")), "cap_url": _text(newest.get("cap_url")),
                       "retrieved_at": _text(newest.get("retrieved_at"))}}


def _also_held(reading, held) -> bool:
    """True when the newest message of a list reading is one an identified series holds (same
    number, sent within SAME_MESSAGE_S): the same message read by another route. Rows only."""
    newest = (_ordered(reading) or [{}])[-1]
    n, t = _number(newest), _time(newest.get("sent"))
    for series in held.values() if n is not None and t is not None else ():
        other = series["messages"].get(str(n)) if isinstance(series.get("messages"), dict) else None
        at = _time(other.get("sent")) if isinstance(other, dict) else None
        if at is not None and abs((at - t).total_seconds()) <= SAME_MESSAGE_S:
            return True
    return False


def summary(ledger) -> dict:
    """state["official_ledger"]: the levels, the history state and one row per series worth showing.

    Rows: every identified series in force (highest level first), every list reading in force
    that is not a message an identified series already holds (key null, "list" true), whatever
    holds the standing message, then the newest ROWS_ENDED ended and the newest ROWS_STATEMENT
    statement series. `omitted` counts the identified series held but not listed. Series set
    aside as tests are not listed. Each identified row carries `folder`, the series' own
    tsunami.gov address, and so does every source of a reading: when ledger.json cannot be read
    the next build reads the series again from there. `zone_levels` is the zone table last read
    and `zones_read` says whether the NWS alert list was read at this build (null: not known).
    """
    ledger = ledger if isinstance(ledger, dict) else {}
    held, lists = _usable(ledger.get("series"), ledger.get("list_readings"))
    table_raw = ledger.get("levels")
    table: dict = table_raw if isinstance(table_raw, dict) else {}
    levels = {r: _clean_reading(table.get(r)) or _blank_reading() for r in REGIONS}
    history = ledger.get("history")
    if not isinstance(history, dict) or history.get("state") not in HISTORY_STATES:
        history = history_state(None)
    states = {k: series_state(s) for k, s in held.items()}
    spot = _spot(held, lists)

    def newest_first(keys):
        return sorted(sorted(keys, key=str), key=lambda k: _recency(held[k]), reverse=True)

    def top(row):
        return order(highest(row["regions"].values()))

    listed = newest_first(k for k in held if states[k]["state"] == "in_force")
    rows = [_row(k, held[k], states[k]) for k in listed]
    for reading in lists:
        state = series_state(reading)
        if (state["state"] == "in_force" and not _also_held(reading, held)) or (spot and spot[0] is reading):
            rows.append(_row(None, reading, state))
    rows.sort(key=lambda row: (row["state"] == "in_force", top(row)), reverse=True)
    if spot and spot[1] in held and spot[1] not in listed:
        listed.append(spot[1])
        rows.append(_row(spot[1], held[spot[1]], states[spot[1]]))
    for state, limit in (("ended", ROWS_ENDED), ("statement", ROWS_STATEMENT)):
        more = newest_first(k for k in held if states[k]["state"] == state and k not in listed)[:limit]
        listed += more
        rows += [_row(k, held[k], states[k]) for k in more]
    zones_raw = ledger.get("zones")
    zones: dict = zones_raw if isinstance(zones_raw, dict) else {}
    return {"schema": 1, "data": "ledger.json",
            "max_level": highest(levels[r]["level"] for r in REGIONS),
            "region_levels": levels,
            "zones_read": zones.get("read") if isinstance(zones.get("read"), bool) else None,
            "zone_levels": _clean_zone_table(zones.get("levels")),
            "history": {"state": history.get("state"), "reason": history.get("reason"),
                        "sources": copy.deepcopy(history.get("sources")),
                        "errors": copy.deepcopy(history.get("errors"))},
            "standing": None if spot is None else {"series": spot[1], "number": spot[2]},
            "series": rows,
            "omitted": len(held) - len(listed)}


def raise_official(official, ledger, blank=None):
    """The legacy state["official"], raised to the ledger so an older page script cannot show less.

    Still the newest message, every field as it was, with region_levels[r] the higher of its own
    and the ledger's, and max_level the highest of its own and all five. When the ledger raised
    max_level above the message's own, `cancelled` and `final` are set false, so an older script
    cannot print CANCELLED beside a level still in force. Whenever the ledger raised anything,
    the message's own max_level, region_levels, cancelled and final are kept under "as_issued".

    official None stays None unless a ledger level is in GUARDED; then a copy of `blank` (a blank
    official with status "unavailable") carries the raised levels.
    """
    table = ledger.get("levels") if isinstance(ledger, dict) and isinstance(ledger.get("levels"), dict) else {}
    held = {}
    for region in REGIONS:
        reading = _clean_reading(table.get(region))
        held[region] = reading["level"] if reading else "not_reported"
    out: dict
    if official is None:
        if not any(level in GUARDED for level in held.values()):
            return None
        out = copy.deepcopy(blank) if isinstance(blank, dict) else {
            "status": "unavailable", "max_level": "not_reported",
            "region_levels": {r: "not_reported" for r in REGIONS}, "cancelled": False, "final": False}
    elif isinstance(official, dict):
        out = copy.deepcopy(official)
    else:
        return copy.deepcopy(official)

    own_regions_raw = out.get("region_levels")
    own_regions: dict = own_regions_raw if isinstance(own_regions_raw, dict) else {}
    own_max = out.get("max_level")
    regions = dict(own_regions)
    raised = False
    for region in REGIONS:
        own = own_regions.get(region)
        if order(held[region]) > order(own):
            regions[region] = held[region]
            raised = True
        elif own is None:
            regions[region] = "not_reported"
    top = highest(regions[r] for r in REGIONS)
    max_raised = order(top) > order(own_max)
    if raised or max_raised:
        out["as_issued"] = {"max_level": own_max, "region_levels": copy.deepcopy(own_regions),
                            "cancelled": out.get("cancelled"), "final": out.get("final")}
    out["region_levels"] = regions
    if max_raised:
        out["max_level"] = top
        out["cancelled"] = False
        out["final"] = False
    return out
