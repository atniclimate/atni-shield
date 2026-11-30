"""Command line entry point: python -m tsunami.cli <command>."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from . import paths


def _cmd_eta(args) -> int:
    from .pipeline import eta_run, events
    event = events.event_from_fixture(Path(args.fixture) if args.fixture else events.DEFAULT_FIXTURE)
    res = eta_run.run(event)
    val = res["validation"]
    if val:
        print("validation against the official NTWC arrival-time table (model minus official, minutes):")
        for name, st in {**val["combined"], **val["by_group"]}.items():
            flag = "target met" if st["target_met"] else "TARGET MISSED"
            print(f"  {name:28s} n={st['n']:2d}  median |err| {st['median_abs_error_min']:5.1f}  "
                  f"max |err| {st['max_abs_error_min']:5.1f}  median signed {st['median_signed_error_min']:+6.1f}  "
                  f"(target {st['target_median_abs_error_min']:.0f}: {flag})")
        print(f"  share of official times inside the stated ETA range: {val['share_inside_stated_eta_range']}")
    return 0


def _cmd_build(args) -> int:
    from .foundation import build
    return build.main([])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="tsunami", description="ATNI-SHIELD tsunami module")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("build-data", help="fetch public inputs and build grids and the site layer")
    p.set_defaults(fn=_cmd_build)
    p = sub.add_parser("eta", help="run the travel-time model for a recorded event and write out/eta_sites.csv")
    p.add_argument("--fixture", help="event fixture JSON (default: the 2026-11-30 Rat Islands event)")
    p.set_defaults(fn=_cmd_eta)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
