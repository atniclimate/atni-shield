"""Shared helpers for the ingest adapters: UTC time handling, levels, adapter status.

Rules that matter here (docs/CONTRACT.md section 0):
- record times come only from the source record; the clock is used only for
  retrieved_at and for computing the age of a record.
- a value the source did not report is None.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

UTC = timezone.utc

# Ordered low to high. under_evaluation and not_reported carry no rank.
LEVEL_ORDER = ("no_threat", "information", "watch", "advisory", "warning")
LEVEL_RANK = {name: i for i, name in enumerate(LEVEL_ORDER)}
UNRANKED = ("under_evaluation", "not_reported")

REGIONS = ("AK", "BC", "WA", "OR", "CA")

BULLETIN_STALE_S = 600
OBSERVATION_STALE_S = 1200


def rank(level):
    """Rank of a level, or -1 for the unranked values and None."""
    return LEVEL_RANK.get(level, -1)


def higher(a, b):
    """The higher of two levels. A ranked level always beats an unranked one."""
    if a is None:
        return b
    if b is None:
        return a
    return a if rank(a) >= rank(b) else b


def utc_now() -> datetime:
    return datetime.now(UTC)


def iso_z(dt, *, millis: bool = False):
    """ISO 8601 UTC with a trailing Z, or None."""
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    dt = dt.astimezone(UTC)
    if millis:
        return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (dt.microsecond // 1000)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text):
    """Parse an ISO 8601 time (Z or numeric offset) to an aware UTC datetime, or None."""
    if text is None:
        return None
    if isinstance(text, datetime):
        return text if text.tzinfo else text.replace(tzinfo=UTC)
    s = str(text).strip()
    if not s:
        return None
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def iso_from_epoch_ms(ms, *, millis: bool = True):
    """USGS times are epoch milliseconds. None stays None."""
    if ms is None:
        return None
    try:
        dt = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(milliseconds=int(ms))
    except (TypeError, ValueError, OverflowError):
        return None
    return iso_z(dt, millis=millis)


def age_seconds(reference, record_time):
    """Whole seconds between a reference time and a record time, or None."""
    ref = parse_iso(reference)
    rec = parse_iso(record_time)
    if ref is None or rec is None:
        return None
    return int(round((ref - rec).total_seconds()))


def to_float(value):
    """float(value) or None. Empty strings and junk are None, never zero."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    try:
        s = str(value).strip()
        if not s:
            return None
        f = float(s)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def adapter_status(*, status, record_time, retrieved_at, age, source_url, error):
    return {
        "status": status,
        "record_time": record_time,
        "retrieved_at": retrieved_at,
        "age_seconds": age,
        "source_url": source_url,
        "error": error,
    }
