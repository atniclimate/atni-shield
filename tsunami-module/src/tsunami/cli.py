"""Command line entry point: python -m tsunami.cli <command>."""
from __future__ import annotations

import argparse
from pathlib import Path

DEFAULT_REPLAY = "2026-11-30_rat_islands"


def _print_validation(val: dict | None) -> None:
    if not val:
        return
    print("validation against the official NTWC arrival-time table (model minus official, minutes):")
    for name, st in {**val["combined"], **val["by_group"]}.items():
        flag = "target met" if st["target_met"] else "TARGET MISSED"
        print(f"  {name:28s} n={st['n']:2d}  median |err| {st['median_abs_error_min']:5.1f}  "
              f"max |err| {st['max_abs_error_min']:5.1f}  median signed {st['median_signed_error_min']:+6.1f}  "
              f"(target {st['target_median_abs_error_min']:.0f}: {flag})")
    print(f"  share of official times inside the stated ETA range: {val['share_inside_stated_eta_range']}")


def _cmd_eta(args) -> int:
    from .pipeline import eta_run, events
    event = events.event_from_fixture(Path(args.fixture) if args.fixture else events.DEFAULT_FIXTURE)
    res = eta_run.run(event)
    _print_validation(res["validation"])
    return 0


def _cmd_build(args) -> int:
    from .foundation import build
    return build.main([])


def _cmd_build_buildings(args) -> int:
    from .foundation import build, buildings
    from .ingest.buildings import SourceUnavailable
    try:
        res = buildings.build(source_key=args.source, release=args.release, refresh=args.refresh,
                              offline=args.offline)
    except ImportError as exc:
        print(f"optional packages missing ({exc.name}); install them with: uv pip install -e \".[buildings]\"")
        return 2
    except SourceUnavailable as exc:
        print(f"building source unavailable: {exc}")
        return 1
    print(f"buildings -> {res['buildings']} kept ({res['with_reported_height']} with a reported height), "
          f"release {res['release']}, {res['cells']} cells ({res['cells_fetched']} fetched), "
          f"tiles {res['tiles_bytes'] / 1e6:.1f} MB")
    for st, row in res["by_state"].items():
        z = row["in_official_zone"]
        zone = f"in an official zone {z['low']} to {z['high']}" if z else "official zones not loaded"
        print(f"  {st}: {row['buildings']} buildings, {row['with_reported_height']} with a reported height, {zone}")
    print(f"database files -> {buildings.paths.BUILDINGS} ({', '.join(res['files'])})")
    m = build.write_manifest()
    print(f"manifest -> {len(m['entries'])} entries")
    return 0


def _cmd_serve(args) -> int:
    from .api import server
    server.serve(mode="live", event_id=args.event_id, port=args.port)
    return 0


def _cmd_replay(args) -> int:
    from .api import server
    if args.no_serve:
        hub = server.Hub(mode="replay", fixture=args.name)
        hub.start()
        _print_validation((hub.eta or {}).get("validation"))
        st = hub.state_payload()
        off = st.get("official") or {}
        print(f"replay complete: event {(st.get('event') or {}).get('event_id')}, official max level "
              f"{off.get('max_level')}, message {off.get('message_number')}, data as of {st.get('data_as_of')}")
        print(f"model error: {st.get('model_error')}")
        return 0 if hub.eta is not None else 1
    server.serve(mode="replay", fixture=args.name, port=args.port)
    return 0


def _cmd_export_static(args) -> int:
    from .api import server
    if args.live:
        hub = server.Hub(mode="live", fixture=args.name, event_id=args.event_id)
        hub._seed_official_history()
        hub.poll_official()
        hub._load_site_zones()
        hub.poll_event()
        hub.poll_observations()
    else:
        hub = server.Hub(mode="replay", fixture=args.name)
        hub.start()
    for p in server.export_static(hub, Path(args.dir), buildings=not args.no_buildings):
        print(p)
    return 0


def _cmd_snapshot(args) -> int:
    from .pipeline import snapshot
    paths_written = snapshot.write_snapshot(mode="replay" if args.replay else "live", fixture=args.name,
                                            event_id=args.event_id)
    for p in paths_written:
        print(p)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="tsunami", description="ATNI-SHIELD tsunami module")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("build-data", help="fetch public inputs and build the grids and the site layer")
    p.set_defaults(fn=_cmd_build)

    p = sub.add_parser("build-buildings",
                       help="fetch public building outlines near Tribal locations and build the map layer")
    p.add_argument("--source", default="overture", help="building source adapter (default: overture)")
    p.add_argument("--release", help="source release to pin (default: the newest, or the cached one offline)")
    p.add_argument("--refresh", action="store_true", help="fetch every cell again instead of using the cache")
    p.add_argument("--offline", action="store_true", help="rebuild from the cache only; no network")
    p.set_defaults(fn=_cmd_build_buildings)

    p = sub.add_parser("eta", help="run the travel-time model for a recorded event and write out/eta_sites.csv")
    p.add_argument("--fixture", help="event fixture JSON (default: the 2026-11-30 Rat Islands event)")
    p.set_defaults(fn=_cmd_eta)

    p = sub.add_parser("serve", help="start the local API and map, polling live sources")
    p.add_argument("--event-id", help="USGS event id to follow (default: detect open events)")
    p.add_argument("--port", type=int, default=8787)
    p.set_defaults(fn=_cmd_serve)

    p = sub.add_parser("replay", help="run the whole pipeline from recorded fixtures, with no network")
    p.add_argument("--name", default=DEFAULT_REPLAY)
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--no-serve", action="store_true", help="write the outputs and exit without serving the map")
    p.set_defaults(fn=_cmd_replay)

    p = sub.add_parser("snapshot", help="write the one-file shareable snapshot, map images and site CSV")
    p.add_argument("--replay", action="store_true", help="build from recorded fixtures instead of live sources")
    p.add_argument("--name", default=DEFAULT_REPLAY)
    p.add_argument("--event-id", help="USGS event id (live mode)")
    p.set_defaults(fn=_cmd_snapshot)

    p = sub.add_parser("export-static", help="write the API payloads as static JSON files (replay by default)")
    p.add_argument("--name", default=DEFAULT_REPLAY)
    p.add_argument("--dir", default="web/fixtures")
    p.add_argument("--live", action="store_true", help="poll the live sources once instead of replaying")
    p.add_argument("--event-id", help="USGS event id to model (live mode)")
    p.add_argument("--no-buildings", action="store_true",
                   help="leave the building layer and its tile file out of the export")
    p.set_defaults(fn=_cmd_export_static)

    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
