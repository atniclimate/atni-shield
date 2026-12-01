"""NTWC / PTWC CAP documents -> one record per message.

parse_cap(xml_text, source_url=..., retrieved_at=...) is a pure function. It
reads the CAP 1.2 document the warning centers publish on tsunami.gov
(CAP-TSU profile) and returns the fields as the document gives them.

Rules that matter here:
- Anything the document does not carry is None. Nothing is guessed, and the
  clock is never used for a record time.
- event_id is the value that ties one event's messages together: the CAP
  <incidents> element, or when that is absent the last part of an identifier of
  the form AAAA-NN-BBBBBB. It is not a USGS id.
- The document's alert wording is kept verbatim in `event`. `event_kind` is set
  only when that wording names one of the five CAP-TSU kinds.
- The XML signature block, if any, is ignored. This module makes no claim that
  a document is authentic or that its signature was checked.
- Documents are parsed with the standard library; a document type declaration
  is refused outright (no entity expansion).
- `vtec` lists every VTEC parameter in document order. `references_list` is the
  <references> element split into {identifier, number, event_id, sent}; the
  last CAP of a series names every earlier message this way.
- A cancellation is recognised from the content (event "Tsunami
  Cancellation", VTEC CAN, the final-message sentence), never from msgType:
  NTWC sends its cancellation with msgType "Update" (measured 2026-11-30).
"""
from __future__ import annotations

import hashlib
import re
import xml.etree.ElementTree as ET

from .common import iso_z, parse_iso, to_float

CAP_URLS = {
    "PAAQ": "https://www.tsunami.gov/events/xml/PAAQCAP.xml",
    "PHEB": "https://www.tsunami.gov/events/xml/PHEBCAP.xml",
}

_KINDS = ("warning", "advisory", "watch", "information", "cancellation")
# Which <info> block names the event when a CAP has several: the highest kind.
_KIND_RANK = {"information": 1, "cancellation": 2, "watch": 3, "advisory": 4, "warning": 5}
_KEY_SAFE_RE = re.compile(r"[^A-Za-z0-9]")
_IDENT_RE = re.compile(r"^([A-Za-z0-9]{4})-(\d+)-([A-Za-z0-9]+)$")
_DEPTH_RE = re.compile(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*(kilometers?|kilometres?|km|miles?|mi)\b", re.I)
_LATLON_RE = re.compile(r"^\s*(-?[0-9]+(?:\.[0-9]+)?)\s*,\s*(-?[0-9]+(?:\.[0-9]+)?)(?:\s+\S+)?\s*$")


def _blank_record(source_url=None, retrieved_at=None):
    return {
        "event_id": None, "identifier": None, "message_number": None, "center_code": None,
        "sender": None, "source": None, "cap_status": None, "scope": None,
        "msg_type": None, "references": None, "references_list": [], "sent": None,
        "event": None, "event_kind": None, "headline": None, "severity": None,
        "urgency": None, "certainty": None, "expires": None, "sender_name": None,
        "web_url": None, "location_name": None, "is_test": False,
        "description": None, "instruction": None, "vtec": [], "sha256": None,
        "earthquake": {"origin_time": None, "magnitude": None, "magnitude_type": None,
                       "depth_km": None, "depth_text": None,
                       "latitude": None, "longitude": None},
        "source_url": source_url, "retrieved_at": retrieved_at,
        "status": "unavailable", "error": None,
    }


def _local(tag):
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def _text(parent, name):
    """Stripped text of the first direct child with this local name, or None."""
    if parent is None:
        return None
    for child in parent:
        if _local(child.tag) == name:
            value = (child.text or "").strip()
            return value or None
    return None


def _child(parent, name):
    if parent is None:
        return None
    for child in parent:
        if _local(child.tag) == name:
            return child
    return None


def _parameters(info):
    """valueName -> value for the info block's parameters. First one wins."""
    out = {}
    if info is None:
        return out
    for child in info:
        if _local(child.tag) != "parameter":
            continue
        name = _text(child, "valueName")
        if name is None or name in out:
            continue
        out[name] = _text(child, "value")
    return out


def _all_values(info, name):
    """Every value of the parameters with this valueName, in document order."""
    out = []
    if info is None:
        return out
    for child in info:
        if _local(child.tag) == "parameter" and _text(child, "valueName") == name:
            value = _text(child, "value")
            if value is not None:
                out.append(value)
    return out


def parse_references(text) -> list:
    """CAP <references>: space-separated "sender,identifier,sent" triples.

    Each gives {identifier, number, event_id, sent}; a part that cannot be read
    is None. A token with no comma is not a reference and is skipped.
    """
    out = []
    for token in (text or "").split():
        parts = token.split(",")
        if len(parts) < 2:
            continue
        identifier = parts[1].strip() or None
        sent = _time(parts[2].strip()) if len(parts) > 2 and parts[2].strip() else None
        m = _IDENT_RE.match(identifier or "")
        out.append({"identifier": identifier,
                    "number": int(m.group(2)) if m else None,
                    "event_id": m.group(3) if m else None,
                    "sent": sent})
    return out


def _kind_of(event):
    if not event:
        return None
    low = event.lower()
    for kind in _KINDS:
        if kind in low:
            return kind
    return None


def _time(text):
    """ISO 8601 UTC string from a CAP time, or None when absent or unreadable."""
    return iso_z(parse_iso(text)) if text else None


def _depth(text):
    """(depth_km, depth_text). A depth with no readable unit is kept as text only."""
    if not text:
        return None, None
    m = _DEPTH_RE.match(text)
    if not m:
        return None, text
    value = to_float(m.group(1))
    if value is None:
        return None, text
    if m.group(2).lower().startswith(("mi",)):
        value = round(value * 1.609344, 3)
    return value, text


def _latlon(text):
    if not text:
        return None, None
    m = _LATLON_RE.match(text)
    if not m:
        return None, None
    lat, lon = to_float(m.group(1)), to_float(m.group(2))
    if lat is None or lon is None or not (-90 <= lat <= 90) or not (-180 <= lon <= 180):
        return None, None
    return lat, lon


def parse_cap(text, *, source_url=None, retrieved_at=None) -> dict:
    """Parse one CAP document into a record. Pure; never raises.

    source_url and retrieved_at are stored as passed. status is "ok" when a CAP
    alert was read and "unavailable" otherwise (error then says why).
    """
    out = _blank_record(source_url, retrieved_at)
    if text is None or not str(text).strip():
        out["error"] = "no CAP text"
        return out
    body = str(text)
    # sha256 of the document as received, with LF line ends, UTF-8.
    out["sha256"] = hashlib.sha256(
        body.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8")).hexdigest()
    if re.search(r"<!\s*(DOCTYPE|ENTITY)", body, re.I):
        out["error"] = "CAP document refused: it carries a document type declaration"
        return out
    try:
        root = ET.fromstring(body.lstrip("\ufeff").encode("utf-8"))
    except ET.ParseError as exc:
        out["error"] = "malformed XML: %s" % str(exc)[:160]
        return out
    except ValueError as exc:
        out["error"] = "unreadable XML: %s" % str(exc)[:160]
        return out
    if _local(root.tag) != "alert":
        out["error"] = "not a CAP alert (root element %s)" % _local(root.tag)
        return out

    identifier = _text(root, "identifier")
    out["identifier"] = identifier
    m = _IDENT_RE.match(identifier or "")
    if m:
        out["center_code"] = m.group(1).upper()
        out["message_number"] = int(m.group(2))
    out["event_id"] = _text(root, "incidents") or (m.group(3) if m else None)
    out["sender"] = _text(root, "sender")
    out["source"] = _text(root, "source")
    out["cap_status"] = _text(root, "status")
    out["scope"] = _text(root, "scope")
    out["msg_type"] = _text(root, "msgType")
    out["references"] = _text(root, "references")
    out["references_list"] = parse_references(out["references"])
    out["sent"] = _time(_text(root, "sent"))
    out["is_test"] = (out["cap_status"] or "").lower() in ("test", "exercise", "draft", "system")

    infos = [child for child in root if _local(child.tag) == "info"]
    info = infos[0] if infos else None
    if info is not None:
        # Several <info> blocks: the event is the one of the highest kind (an alert outranks a
        # cancellation or a statement), so a CAP that keeps any alert in force never reads as an
        # end. VTEC lines are collected from every block. The other fields are the first block's.
        top = max(infos, key=lambda b: _KIND_RANK.get(_kind_of(_text(b, "event")), 0))
        out["event"] = _text(top, "event")
        out["event_kind"] = _kind_of(out["event"])
        out["headline"] = _text(info, "headline")
        out["severity"] = _text(info, "severity")
        out["urgency"] = _text(info, "urgency")
        out["certainty"] = _text(info, "certainty")
        out["expires"] = _time(_text(info, "expires"))
        out["sender_name"] = _text(info, "senderName")
        out["web_url"] = next((w for w in (_text(b, "web") for b in infos) if w), None)
        out["description"] = _text(info, "description")
        out["instruction"] = _text(info, "instruction")
        vtec = []
        for block in infos:
            vtec += [v for v in _all_values(block, "VTEC") if v not in vtec]
        out["vtec"] = vtec
        params = _parameters(info)
        out["location_name"] = params.get("EventLocationName")
        quake = out["earthquake"]
        quake["origin_time"] = _time(params.get("EventOriginTime"))
        quake["magnitude"] = to_float(params.get("EventPreliminaryMagnitude"))
        quake["magnitude_type"] = params.get("EventPreliminaryMagnitudeType")
        quake["depth_km"], quake["depth_text"] = _depth(params.get("EventDepth"))
        quake["latitude"], quake["longitude"] = _latlon(params.get("EventLatLon"))

    if out["identifier"] is None and out["event_id"] is None:
        out["error"] = "CAP alert has no identifier"
        return out
    out["status"] = "ok"
    return out


def cap_key(center_code: str) -> str:
    return "ntwc_cap_%s.xml" % _KEY_SAFE_RE.sub("", center_code or "")


def _looks_like_cap(text):
    return None if re.search(r"<(?:\w+:)?alert\b", text or "") else "no CAP alert in response"


def fetch_cap(*, cache, center: str = "PAAQ", url: str | None = None) -> dict:
    """GET the latest CAP document of one center and parse it. Never raises.

    The record carries source_url and retrieved_at of the stored copy. When the
    fetch failed and an older stored copy is served, status is "stale" and error
    says why; with no copy at all status is "unavailable".
    """
    target = url or CAP_URLS.get(center)
    if target is None:
        out = _blank_record()
        out["error"] = "no CAP url for center %r" % (center,)
        return out
    entry = cache.fetch(cap_key(center), target, history=True, validate=_looks_like_cap)
    if not entry.has_data:
        out = _blank_record(target, None)
        out["error"] = entry.error or "no CAP document available"
        return out
    out = parse_cap(entry.text, source_url=entry.source_url or target,
                    retrieved_at=entry.retrieved_at)
    if out["status"] == "ok" and not entry.fresh:
        out["status"] = "stale"
        out["error"] = entry.error or "served from the last stored copy"
    return out


__all__ = ["parse_cap", "parse_references", "fetch_cap", "cap_key", "CAP_URLS"]
