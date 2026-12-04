"""Add the public earthquake monitor to the SHIELD Pages staging directory."""

import argparse
import re
import shutil
from pathlib import Path


MODULE = Path(__file__).resolve().parents[1]
RUNTIME = ("index.html", "style.css", "app.mjs", "catalog.mjs", "globe.mjs", "region.mjs")
SHARED = re.compile(r"""\.\./tsunami-module/web/([^'"]+)""")


def package(site: Path) -> None:
    shared = site / "tsunami"
    worker = shared / "vendor/maplibre-gl/maplibre-gl-worker.mjs"
    if not worker.is_file():
        raise FileNotFoundError(f"Build the tsunami site first. Missing {worker}")

    dest = site / "earthquakes"
    assets = [Path("assets/land.geojson"), Path("assets/reference.json")]
    for z in range(4):
        for x in range(2**z):
            for y in range(2**z):
                assets.append(Path(f"assets/terrain/{z}/{x}/{y}.png"))

    allowed = set(assets) | {Path(name) for name in RUNTIME}
    for existing in dest.rglob("*"):
        if existing.is_file() and existing.relative_to(dest) not in allowed:
            raise ValueError(f"Unexpected file in earthquake staging directory: {existing}")

    dest.mkdir(exist_ok=True)
    for name in RUNTIME:
        text = (MODULE / name).read_text(encoding="utf-8")
        for asset in SHARED.findall(text):
            if not (shared / asset).is_file():
                raise FileNotFoundError(f"Missing shared Pages asset: {shared / asset}")
        (dest / name).write_text(SHARED.sub(r"../tsunami/\1", text), encoding="utf-8", newline="\n")
    for asset in assets:
        target = dest / asset
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(MODULE / asset, target)
    if not (site / "LICENSE.md").exists():
        shutil.copyfile(MODULE.parent / "LICENSE.md", site / "LICENSE.md")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("site", type=Path, help="the existing SHIELD Pages artifact root")
    package(parser.parse_args().site)
