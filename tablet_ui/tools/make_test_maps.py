"""Make test files for the tablet's "Add maps from files" dialog, around a
SITL location (same format as ArduPilot's --custom-location=lat,lon,alt,hdg).

    python -m tablet_ui.tools.make_test_maps --custom-location=33.3753056,74.3151111,10,0

Writes (default: ./test_maps/<name>/) real data for that spot, fetched once
from the internet (Esri World Imagery, AWS open terrain tiles):

    <Name> Offline Maps/         a Terrain Route Planner style map pack
        README.txt
        offline/manifest.json
        offline/basemap_mbtiles/<name>-01.mbtiles    satellite imagery
        offline/elevation_tiles/{z}_{x}_{y}.png      terrain tiles
        offline/elevation_dem/<name>_dem_pack.tif    a DEM inside the pack
    <name>_dem_wgs84.tif         DEM, geographic (EPSG:4326), ~19 m
    <name>_dem_utm.tif           DEM, UTM metres (another projection), 30 m
    <name>_imagery_detail.mbtiles  imagery file, the centre at high zoom
    should_fail/                 files the dialog must refuse, with a reason
        Broken Offline Maps/     pack whose imagery file was cut short
        not_a_dem.tif            not a GeoTIFF
        no_projection.tif        GeoTIFF without a coordinate system
    README.md                    what to do with each

Needs: httpx, numpy, pillow, rasterio (tablet_ui/requirements.txt).
"""
from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import sqlite3
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

import httpx
import numpy as np
import rasterio
from PIL import Image
from rasterio.transform import from_bounds, from_origin
from rasterio.warp import Resampling, calculate_default_transform, reproject

IMAGERY = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?blankTile=false"
TERRAIN = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
UA = {"User-Agent": "RodellaStrikeGCS/1.0 (test map generator)"}


# ------------------------------------------------------------------ helpers

def box_around(lat: float, lon: float, half_km: float) -> dict:
    dlat = half_km / 110.574
    dlon = half_km / (111.320 * math.cos(math.radians(lat)))
    return {"s": lat - dlat, "n": lat + dlat, "w": lon - dlon, "e": lon + dlon}


def tile_of(lon: float, lat: float, z: int) -> tuple[int, int]:
    n = 1 << z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def tiles(box: dict, zooms) -> list[tuple[int, int, int]]:
    out = []
    for z in zooms:
        x0, y0 = tile_of(box["w"], box["n"], z)
        x1, y1 = tile_of(box["e"], box["s"], z)
        out += [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    return out


def fetch_all(client: httpx.Client, url: str, wanted, what: str) -> dict:
    got: dict = {}

    def one(t):
        z, x, y = t
        for attempt in range(3):
            try:
                r = client.get(url.format(z=z, x=x, y=y))
                if r.status_code == 200 and r.content:
                    return t, r.content
                if r.status_code == 404:
                    return t, None
            except httpx.HTTPError:
                pass
            time.sleep(0.5 * (attempt + 1))
        return t, None

    with ThreadPoolExecutor(8) as pool:
        for i, (t, data) in enumerate(pool.map(one, wanted), 1):
            if data:
                got[t] = data
            if i % 50 == 0 or i == len(wanted):
                print(f"  {what}: {i}/{len(wanted)}", end="\r", flush=True)
    print()
    return got


def write_mbtiles(path: Path, imagery: dict, name: str) -> None:
    path.unlink(missing_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript(
        "CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT);"
        "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);"
        "CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);")
    for (z, x, y), data in imagery.items():
        conn.execute("INSERT OR REPLACE INTO tiles VALUES (?, ?, ?, ?)", (z, x, (1 << z) - 1 - y, data))
    zs = [z for z, _, _ in imagery]
    conn.executemany("INSERT INTO metadata VALUES (?, ?)", [
        ("name", name), ("format", "jpg"), ("type", "baselayer"),
        ("minzoom", str(min(zs))), ("maxzoom", str(max(zs)))])
    conn.commit()
    conn.execute("VACUUM")
    conn.close()


def terrain_mosaic(terr: dict, z: int, box: dict):
    """Elevation array (north-up, Web Mercator pixels) for the box at zoom z."""
    x0, y0 = tile_of(box["w"], box["n"], z)
    x1, y1 = tile_of(box["e"], box["s"], z)
    h, w = (y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256
    out = np.full((h, w), np.nan, dtype="float32")
    for (zz, x, y), data in terr.items():
        if zz != z or not (x0 <= x <= x1 and y0 <= y <= y1):
            continue
        a = np.asarray(Image.open(BytesIO(data)).convert("RGB"), dtype=np.float64)
        out[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = \
            a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
    half = 20037508.342789244
    size = 2 * half / (1 << z)
    left, top = -half + x0 * size, half - y0 * size
    transform = from_bounds(left, top - (y1 - y0 + 1) * size, left + (x1 - x0 + 1) * size, top, w, h)
    return out, transform


def write_dem(path: Path, elev, src_transform, dst_crs: str, box: dict, res: float) -> dict:
    """Reprojects the Web Mercator mosaic into a GeoTIFF in dst_crs, cropped to box."""
    if dst_crs == "EPSG:4326":
        width = int(round((box["e"] - box["w"]) / res))
        height = int(round((box["n"] - box["s"]) / res))
        transform = from_origin(box["w"], box["n"], res, res)
    else:
        transform, width, height = calculate_default_transform(
            "EPSG:4326", dst_crs, 1000, 1000, left=box["w"], bottom=box["s"], right=box["e"], top=box["n"],
            resolution=res)
    dst = np.full((height, width), -9999.0, dtype="float32")
    reproject(source=elev, destination=dst, src_transform=src_transform, src_crs="EPSG:3857",
              src_nodata=np.nan, dst_transform=transform, dst_crs=dst_crs, dst_nodata=-9999.0,
              resampling=Resampling.bilinear)
    with rasterio.open(path, "w", driver="GTiff", width=width, height=height, count=1, dtype="float32",
                       crs=dst_crs, transform=transform, nodata=-9999.0, compress="deflate") as ds:
        ds.write(dst, 1)
    valid = dst[dst > -9000]
    return {"size": f"{width}x{height}", "min": float(valid.min()), "max": float(valid.max())}


# --------------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--custom-location", required=True, help="lat,lon,alt,heading (SITL format)")
    ap.add_argument("--name", default="rajouri", help="short name used in file names")
    ap.add_argument("--out", default="test_maps", help="output folder")
    ap.add_argument("--pack-km", type=float, default=6.0, help="half-width of the map pack area (km)")
    ap.add_argument("--pack-zoom", type=int, default=16, help="deepest imagery zoom in the pack")
    args = ap.parse_args()

    lat, lon = (float(v) for v in args.custom_location.split(",")[:2])
    name = re.sub(r"[^a-z0-9_]+", "_", args.name.lower()).strip("_") or "area"
    title = name.replace("_", " ").title()
    out = Path(args.out) / name
    out.mkdir(parents=True, exist_ok=True)
    pack_box = box_around(lat, lon, args.pack_km)
    dem_box = box_around(lat, lon, args.pack_km + 4)        # DEMs reach past the pack
    detail_box = box_around(lat, lon, 1.5)
    print(f"Location {lat:.6f}, {lon:.6f} -> {out}")

    with httpx.Client(timeout=httpx.Timeout(30, connect=8), headers=UA, follow_redirects=True) as client:
        print("Satellite imagery for the map pack")
        pack_img = fetch_all(client, IMAGERY, tiles(pack_box, range(8, args.pack_zoom + 1)), "imagery")
        print("High-detail imagery for the centre")
        detail_img = fetch_all(client, IMAGERY, tiles(detail_box, range(17, 19)), "imagery z17-18")
        print("Terrain tiles")
        terr = fetch_all(client, TERRAIN, tiles(dem_box, range(10, 14)), "terrain")

    # ---- the map pack
    pack = out / f"{title} Offline Maps"
    if pack.exists():
        shutil.rmtree(pack)
    off = pack / "offline"
    (off / "basemap_mbtiles").mkdir(parents=True)
    (off / "elevation_tiles").mkdir()
    (off / "elevation_dem").mkdir()
    mb = off / "basemap_mbtiles" / f"{name}-01.mbtiles"
    write_mbtiles(mb, pack_img, f"{title} imagery")
    for (z, x, y), data in terr.items():
        if z == 11:  # what the Route Planner's packs carry
            (off / "elevation_tiles" / f"{z}_{x}_{y}.png").write_bytes(data)
    elev13, tr13 = terrain_mosaic(terr, 13, dem_box)
    write_dem(off / "elevation_dem" / f"{name}_dem_pack.tif", elev13, tr13, "EPSG:4326", pack_box, 0.0003)
    built = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    manifest = {
        "packs": [{
            "id": name, "name": title,
            "description": f"Test pack around the SITL location {lat:.5f}, {lon:.5f}.",
            "bbox": {"south": pack_box["s"], "west": pack_box["w"], "north": pack_box["n"], "east": pack_box["e"]},
            "max_zoom": args.pack_zoom, "places": [],
            "imagery_files": [mb.name], "imagery_bytes": {mb.name: mb.stat().st_size},
            "built_at": built, "built_with": "make_test_maps",
        }],
        "elevation": {"dem_tiles": [], "aws_tiles_bbox": {"south": dem_box["s"], "west": dem_box["w"],
                                                          "north": dem_box["n"], "east": dem_box["e"]}},
        "last_prepared": {"bbox": manifest_bbox(pack_box)},
    }
    (off / "manifest.json").write_text(json.dumps(manifest, indent=2))
    (pack / "README.txt").write_text(
        f"{title} Offline Maps - test map pack\n\nSatellite imagery to zoom {args.pack_zoom} and terrain for "
        f"{2 * args.pack_km:.0f} x {2 * args.pack_km:.0f} km around {lat:.5f}, {lon:.5f}.\n"
        "Import it in the tablet: Offline maps > Add maps from files > Map pack.\n")

    # ---- loose DEMs and an imagery file
    w84 = write_dem(out / f"{name}_dem_wgs84.tif", elev13, tr13, "EPSG:4326", dem_box, 0.00018)
    zone = int((lon + 180) // 6) + 1
    utm = f"EPSG:{32600 + zone if lat >= 0 else 32700 + zone}"
    utm_info = write_dem(out / f"{name}_dem_utm.tif", elev13, tr13, utm, dem_box, 30.0)
    write_mbtiles(out / f"{name}_imagery_detail.mbtiles", detail_img, f"{title} detail")

    # ---- files that must be refused
    bad = out / "should_fail"
    if bad.exists():
        shutil.rmtree(bad)
    broken = bad / "Broken Offline Maps"
    shutil.copytree(pack, broken)
    bmb = broken / "offline" / "basemap_mbtiles" / mb.name
    with bmb.open("r+b") as f:
        f.truncate(max(4096, bmb.stat().st_size // 3))     # "the pendrive filled up"
    (bad / "not_a_dem.tif").write_text("This is a text file with a .tif name, not a GeoTIFF.\n")
    with rasterio.open(bad / "no_projection.tif", "w", driver="GTiff", width=10, height=10, count=1,
                       dtype="float32") as ds:
        ds.write(np.zeros((10, 10), "float32"), 1)

    mbsz = lambda p: f"{p.stat().st_size / 1e6:.1f} MB"  # noqa: E731
    (out / "README.md").write_text(f"""# Test maps: {title} ({lat:.6f}, {lon:.6f})

Made by `python -m tablet_ui.tools.make_test_maps --custom-location={args.custom_location}`
on {built}. Real imagery (Esri World Imagery) and terrain (AWS open terrain tiles)
for the SITL location. Use them in the tablet: **Offline maps → Add maps from files**.

| File / folder | Dialog section | Expected |
|---|---|---|
| `{pack.name}/` ({mbsz(mb)}) | Map pack | Imported; satellite map to zoom {args.pack_zoom} over {2 * args.pack_km:.0f}x{2 * args.pack_km:.0f} km, terrain, and its DEM listed under Elevation files |
| `{name}/` (this folder) | Map pack | Also accepted: a folder with exactly one pack in it (like a pendrive) |
| `{name}_dem_wgs84.tif` | Elevation file | Added; geographic DEM ~19 m, {w84['size']} px, heights {w84['min']:.0f} to {w84['max']:.0f} m |
| `{name}_dem_utm.tif` | Elevation file | Added; UTM ({utm}) DEM 30 m, {utm_info['size']} px: tests "any projection" |
| `{name}_imagery_detail.mbtiles` | Elevation file box (also takes .mbtiles) | Added as an imagery file; zoom 17-18 over 3x3 km at the centre |
| `should_fail/Broken Offline Maps/` | Map pack | Refused: "{mb.name} is incomplete ... (the copy was cut short)". Nothing copied |
| `should_fail/not_a_dem.tif` | Elevation file | Refused: not a readable GeoTIFF |
| `should_fail/no_projection.tif` | Elevation file | Refused: no map projection (CRS) |

To test fully offline: import / add, then turn off **Use internet when available**,
place a target near {lat:.5f}, {lon:.5f} and check the map, the elevation profile and
the entry-altitude suggestion. *Show map coverage* outlines the pack (cyan) and DEMs (purple).
""")
    print(f"Done: {out}")
    return 0


def manifest_bbox(b: dict) -> dict:
    return {"south": b["s"], "west": b["w"], "north": b["n"], "east": b["e"]}


if __name__ == "__main__":
    sys.exit(main())
