"""Offline maps for the tablet ground station.

Everything the map needs comes from this server, never straight from the
internet, so the GCS works the same with or without a connection:

* **imagery**   satellite tiles (Esri World Imagery), JPEG
* **labels**    place names and boundaries over the imagery (Esri reference), PNG
* **elevation** terrain heights, Mapzen "terrarium" PNG tiles (AWS open data):
                elevation (m) = R*256 + G + B/256 - 32768

Where the tiles come from, in order:

1. this station's own store, ``<data dir>/offline`` (areas downloaded here,
   and tiles cached while the map was used online);
2. map folders added by the operator (read in place, never copied): a
   Terrain Route Planner ``data/offline`` folder or one of its map packs
   (``basemap_tiles/``, ``basemap_mbtiles/*.mbtiles``, ``elevation_tiles/``);
3. the internet, only in **auto** mode, and the tile is kept on disk so the
   same ground works offline next time. In **offline** mode the server never
   opens a network connection.

An imagery tile deeper than anything on disk is cut from the nearest
shallower tile and enlarged, so the map zooms in everywhere and shows the best
detail each spot has.

Obstacles (OpenStreetMap buildings, towers, power lines) are downloaded with
an area and answer ``/tablet/overpass`` when the internet cannot.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import shutil
import sqlite3
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response

from tablet_ui import map_import as mi

try:  # enlarging shallower tiles needs Pillow; without it the gaps stay empty
    from PIL import Image
except ImportError:  # pragma: no cover - Pillow is in requirements.txt
    Image = None

log = logging.getLogger("tablet_ui.maps")

USER_AGENT = "RodellaStrikeGCS/1.0 (offline map cache)"

LAYERS = {
    "imagery": {
        # blankTile=false: where Esri has no imagery at a zoom it answers 404
        # instead of a grey "Map data not yet available" picture.
        "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?blankTile=false",
        "ext": "jpg", "media": "image/jpeg", "max_fetch_zoom": 19,
    },
    "labels": {
        "url": "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}?blankTile=false",
        "ext": "png", "media": "image/png", "max_fetch_zoom": 16,
    },
    "elevation": {
        "url": "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
        "ext": "png", "media": "image/png", "max_fetch_zoom": 15,
    },
}

# Download limits: a tablet station, not a world map.
MAX_DOWNLOAD_TILES = 200_000
MAX_IMAGERY_ZOOM = 19
MIN_IMAGERY_ZOOM = 8
ELEVATION_ZOOMS = (10, 11, 12, 13, 14)  # z14 ≈ 9 m pixels: the profile's resolution
LABELS_MAX_ZOOM = 16
MAX_FILL_LEVELS = 7  # deepest enlargement: 2 source pixels -> 256
NET_COOLDOWN_S = 30.0  # after a failed connection, stop asking the internet for this long

# OpenStreetMap obstacle data (Overpass). The public Overpass servers are often down or
# overloaded; querying them from here (not the browser) keeps those failures
# out of the tablet's console, and the answer is always a 200 with ok=false.
OVERPASS_MIRRORS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)

OVERPASS_FILTERS = (
    'way["building"]',
    'way["man_made"~"^(tower|chimney|water_tower|silo|mast|communications_tower)$"]',
    'node["man_made"~"^(tower|mast|chimney|communications_tower|water_tower)$"]',
    'node["power"="tower"]',
    'way["power"~"^(line|minor_line)$"]',
)
ELEVATION_PAD_M = 5000.0  # terrain around an area too: the run-in and the suggestion sweep reach outside it
OBSTACLE_CHUNK_DEG = 0.08  # ~9 km cells: an Overpass query that finishes


# Esri's "Map data not yet available" tile (always the same picture). Tiles
# like this may already sit in a cache, a map pack or an .mbtiles file made
# before blankTile=false; they are treated as missing wherever they are found,
# so the map enlarges the nearest real imagery instead.
ESRI_PLACEHOLDER_MD5 = {"f27d9de7f80c13501f470595e327aa6d"}


def is_placeholder(data: bytes | None) -> bool:
    return bool(data) and len(data) < 6000 and hashlib.md5(data).hexdigest() in ESRI_PLACEHOLDER_MD5


def _transparent_png() -> bytes:
    # A valid 1x1 transparent PNG, without needing Pillow.
    return bytes.fromhex(
        "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
        "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082"
    )


EMPTY_PNG = _transparent_png()
NO_STORE = {"Cache-Control": "no-store"}


# --------------------------------------------------------------- tile math

def lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    lat = max(-85.05112878, min(85.05112878, lat))
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_range(bbox: dict, z: int) -> tuple[int, int, int, int]:
    """(x0, x1, y0, y1) inclusive for a {s, w, n, e} box."""
    x0, y0 = lonlat_to_tile(bbox["w"], bbox["n"], z)
    x1, y1 = lonlat_to_tile(bbox["e"], bbox["s"], z)
    return x0, x1, y0, y1


def count_tiles(bbox: dict, zooms) -> int:
    total = 0
    for z in zooms:
        x0, x1, y0, y1 = tile_range(bbox, z)
        total += (x1 - x0 + 1) * (y1 - y0 + 1)
    return total


def iter_tiles(bbox: dict, zooms):
    for z in zooms:
        x0, x1, y0, y1 = tile_range(bbox, z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                yield z, x, y


def area_zooms(area: dict) -> dict[str, list[int]]:
    """Which zoom levels of each layer an area download covers."""
    top = int(area["max_zoom"])
    out = {
        "imagery": list(range(MIN_IMAGERY_ZOOM, top + 1)),
        "elevation": [z for z in ELEVATION_ZOOMS if z <= int(area.get("elev_zoom", 14))],
    }
    if area.get("labels", True):
        out["labels"] = list(range(MIN_IMAGERY_ZOOM, min(top, LABELS_MAX_ZOOM) + 1))
    return out


def pad_bbox(b: dict, metres: float) -> dict:
    lat_pad = metres / 110574.0
    lon_pad = metres / (111320.0 * max(0.1, math.cos(math.radians((b["s"] + b["n"]) / 2))))
    return {"s": max(-85.0, b["s"] - lat_pad), "n": min(85.0, b["n"] + lat_pad),
            "w": max(-180.0, b["w"] - lon_pad), "e": min(180.0, b["e"] + lon_pad)}


def layer_bbox(area: dict, layer: str) -> dict:
    """The box a layer of an area covers: terrain reaches ELEVATION_PAD_M further."""
    return pad_bbox(area["bbox"], ELEVATION_PAD_M) if layer == "elevation" else area["bbox"]


def validate_bbox(raw) -> dict:
    try:
        b = {k: float(raw[k]) for k in ("s", "w", "n", "e")}
    except (TypeError, KeyError, ValueError):
        raise HTTPException(400, "bbox needs s, w, n, e in degrees")
    if not (-85 <= b["s"] < b["n"] <= 85 and -180 <= b["w"] < b["e"] <= 180):
        raise HTTPException(400, "bbox is not a valid area (south < north, west < east)")
    return b


def _bbox_overlaps(a: dict, b: dict) -> bool:
    return a["s"] <= b["n"] and b["s"] <= a["n"] and a["w"] <= b["e"] and b["w"] <= a["e"]


def _bbox_contains(outer: dict, inner: dict) -> bool:
    return outer["s"] <= inner["s"] and outer["w"] <= inner["w"] and outer["n"] >= inner["n"] and outer["e"] >= inner["e"]


# ------------------------------------------------------------- tile sources

def _tms_row(z: int, y: int) -> int:
    return (1 << z) - 1 - y


def _is_junk(name: str) -> bool:
    return name.startswith("._") or name in (".DS_Store", "Thumbs.db", "desktop.ini")


class _MBTiles:
    """A read-only MBTiles imagery file (Terrain Route Planner map packs)."""

    def __init__(self, path: Path):
        self.path = path
        self._conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, check_same_thread=False)
        self._lock = threading.Lock()
        meta = dict(self._conn.execute("SELECT name, value FROM metadata").fetchall())
        if "minzoom" in meta and "maxzoom" in meta:
            self.minzoom, self.maxzoom = int(meta["minzoom"]), int(meta["maxzoom"])
        else:
            lo, hi = self._conn.execute("SELECT MIN(zoom_level), MAX(zoom_level) FROM tiles").fetchone()
            self.minzoom, self.maxzoom = (lo, hi) if lo is not None else (0, -1)
        self.broken = None

    def get(self, z: int, x: int, y: int) -> bytes | None:
        if self.broken or not self.minzoom <= z <= self.maxzoom:
            return None
        try:
            with self._lock:
                row = self._conn.execute(
                    "SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?",
                    (z, x, _tms_row(z, y))).fetchone()
        except sqlite3.Error as e:
            self.broken = str(e)
            return None
        return bytes(row[0]) if row else None

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class MapSource:
    """One folder of tiles (read in place). Understands this station's own
    layout and Terrain Route Planner's (``data/offline`` or a map pack)."""

    def __init__(self, root: Path, own: bool = False):
        self.root = root
        self.own = own
        base = root / "offline" if (root / "offline").is_dir() and not own else root
        self.base = base
        self.imagery_dirs = [d for d in (base / "imagery", base / "basemap_tiles") if d.is_dir()] if not own \
            else [base / "imagery"]
        self.labels_dirs = [base / "labels"] if own else [d for d in (base / "labels",) if d.is_dir()]
        elev = [base / "elevation", base / "elevation_tiles", root / "cache" / "elevation_tiles"]
        self.elev_dirs = [base / "elevation"] if own else [d for d in elev if d.is_dir()]
        self.mbtiles: list[_MBTiles] = []
        self.problems: list[str] = []
        mb_dir = base / "basemap_mbtiles"
        if mb_dir.is_dir():
            for p in sorted(mb_dir.glob("*.mbtiles")):
                if _is_junk(p.name):
                    continue
                try:
                    self.mbtiles.append(_MBTiles(p))
                except (sqlite3.Error, OSError) as e:
                    self.problems.append(f"{p.name}: {e}")
            self.mbtiles.sort(key=lambda m: -m.maxzoom)

    def summary(self) -> dict:
        return {
            "path": str(self.root),
            "imagery": bool(self.imagery_dirs and any(d.is_dir() for d in self.imagery_dirs)) or bool(self.mbtiles),
            "elevation": any(d.is_dir() for d in self.elev_dirs),
            "labels": any(d.is_dir() for d in self.labels_dirs),
            "mbtiles": [m.path.name for m in self.mbtiles],
            "problems": self.problems,
            "available": self.root.is_dir(),
            "packs": mi.pack_info(self.root),
        }

    def get(self, layer: str, z: int, x: int, y: int) -> bytes | None:
        try:
            if layer == "imagery":
                for d in self.imagery_dirs:
                    p = d / str(z) / str(x) / f"{y}.jpg"
                    if p.is_file():
                        return p.read_bytes()
                for m in self.mbtiles:
                    data = m.get(z, x, y)
                    if data:
                        return data
            elif layer == "labels":
                for d in self.labels_dirs:
                    p = d / str(z) / str(x) / f"{y}.png"
                    if p.is_file():
                        return p.read_bytes()
            elif layer == "elevation":
                for d in self.elev_dirs:
                    p = d / f"{z}_{x}_{y}.png"
                    if p.is_file():
                        return p.read_bytes()
        except OSError:
            return None
        return None

    def close(self) -> None:
        for m in self.mbtiles:
            m.close()


# ------------------------------------------------------------------ store

class OfflineMaps:
    """The tile store, the map folders, the area list and the download job."""

    def __init__(self, root: Path, extra_sources: list[str] | None = None, mode: str | None = None):
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        for d in ("obstacles", "dem", "dem_tiles", "packs", "uploads", "imagery_mbtiles"):
            (root / d).mkdir(exist_ok=True)
        self._lock = threading.RLock()
        self._dem_index_path = root / "dem" / "index.json"
        self._own_mb: list[_MBTiles] = []
        self._own_mb_problems: list[str] = []
        self._filled: OrderedDict = OrderedDict()
        self._config_path = root / "config.json"
        self._areas_path = root / "areas.json"
        cfg = self._read_json(self._config_path, {})
        self.mode = mode or cfg.get("mode", "auto")
        if self.mode not in ("auto", "offline"):
            self.mode = "auto"
        self._source_paths: list[str] = list(dict.fromkeys(
            [p for p in (extra_sources or []) if p] + list(cfg.get("sources", []))))
        self._env_sources = set(p for p in (extra_sources or []) if p)
        self.sources: list[MapSource] = []
        self._reload_sources()
        self._reload_own_mbtiles()
        self._net_down_until = 0.0
        # Two independent slots, so files can be added while a download runs:
        #   job        map downloads (one at a time, the rest wait in _dl_queue)
        #   file_job   DEM files, map pack imports, DEM removal
        self.job: dict = {"state": "idle"}
        self.file_job: dict = {"state": "idle"}
        self._cancel_dl = threading.Event()
        self._cancel_files = threading.Event()
        self._dl_queue: list[dict] = []

    # ------------------------------------------------------------ config

    @staticmethod
    def _read_json(path: Path, default):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return default

    def _write_json(self, path: Path, data) -> None:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        tmp.replace(path)

    def _save_config(self) -> None:
        saved = [p for p in self._source_paths if p not in self._env_sources]
        self._write_json(self._config_path, {"mode": self.mode, "sources": saved})

    def set_mode(self, mode: str) -> None:
        if mode not in ("auto", "offline"):
            raise HTTPException(400, "mode is 'auto' or 'offline'")
        with self._lock:
            self.mode = mode
            self._net_down_until = 0.0
            self._save_config()

    def _reload_sources(self) -> None:
        for s in self.sources:
            s.close()
        self.sources = [MapSource(Path(p).expanduser()) for p in self._source_paths]

    def _reload_own_mbtiles(self) -> None:
        """Imagery files uploaded to this station (offline/imagery_mbtiles)."""
        with self._lock:
            for m in self._own_mb:
                m.close()
            self._own_mb, self._own_mb_problems = [], []
            for p in sorted((self.root / "imagery_mbtiles").glob("*.mbtiles")):
                if _is_junk(p.name):
                    continue
                problem = mi.check_mbtiles(p)
                if problem:
                    self._own_mb_problems.append(f"{p.name} {problem}")
                    continue
                try:
                    self._own_mb.append(_MBTiles(p))
                except (sqlite3.Error, OSError) as e:
                    self._own_mb_problems.append(f"{p.name}: {e}")
            self._own_mb.sort(key=lambda m: -m.maxzoom)
            self._filled.clear()

    def _is_imported(self, path: str) -> bool:
        try:
            return Path(path).resolve().parent == (self.root / "packs").resolve()
        except OSError:
            return False

    def add_source(self, path: str) -> dict:
        p = Path(path.strip().strip('"').strip("'")).expanduser()
        if not p.is_dir():
            raise HTTPException(400, f"No folder at {p} on the ground station")
        src = MapSource(p)
        info = src.summary()
        src.close()
        if not (info["imagery"] or info["elevation"]):
            raise HTTPException(400, "That folder has no map tiles (expected basemap_tiles, basemap_mbtiles, "
                                     "imagery or elevation_tiles, directly or in an 'offline' folder inside it)")
        with self._lock:
            if str(p) not in self._source_paths:
                self._source_paths.append(str(p))
                self._save_config()
                self._reload_sources()
                self._filled.clear()
        return info

    def remove_source(self, path: str) -> None:
        with self._lock:
            if path in self._env_sources:
                raise HTTPException(400, "This folder is set by TABLET_MAP_SOURCES; change it there")
            if path not in self._source_paths:
                raise HTTPException(404, "No such map folder")
            self._source_paths.remove(path)
            self._save_config()
            self._reload_sources()
            self._filled.clear()
        if self._is_imported(path):
            shutil.rmtree(path, ignore_errors=True)  # our own copy of an imported pack

    # ------------------------------------------------------------- areas

    def areas(self) -> list[dict]:
        return self._read_json(self._areas_path, [])

    def _save_areas(self, areas: list[dict]) -> None:
        self._write_json(self._areas_path, areas)

    def delete_area(self, area_id: str) -> dict:
        with self._lock:
            if self.job.get("state") == "running" and self.job.get("area_id") == area_id:
                raise HTTPException(409, "That area is downloading; cancel it first")
            self._dl_queue = [a for a in self._dl_queue if a["id"] != area_id]
            areas = self.areas()
            area = next((a for a in areas if a["id"] == area_id), None)
            if not area:
                raise HTTPException(404, "No such area")
            rest = [a for a in areas if a["id"] != area_id]
            self._save_areas(rest)
        removed = 0
        rest_zooms = [(a, area_zooms(a)) for a in rest]
        for layer, zooms in area_zooms(area).items():
            for z, x, y in iter_tiles(layer_bbox(area, layer), zooms):
                if any(z in rz.get(layer, ()) and self._tile_in(layer_bbox(a, layer), z, x, y) for a, rz in rest_zooms):
                    continue  # another area still needs it
                p = self._own_path(layer, z, x, y)
                try:
                    p.unlink()
                    removed += 1
                except OSError:
                    pass
        (self.root / "obstacles" / f"{area_id}.json").unlink(missing_ok=True)
        self._filled.clear()
        return {"deleted": area_id, "tiles_removed": removed}

    @staticmethod
    def _tile_in(bbox: dict, z: int, x: int, y: int) -> bool:
        x0, x1, y0, y1 = tile_range(bbox, z)
        return x0 <= x <= x1 and y0 <= y <= y1

    def clear_cache(self) -> dict:
        """Delete every tile on this station that no area needs (the tiles
        cached while browsing online)."""
        keep: set[tuple] = set()
        for a in self.areas():
            for layer, zooms in area_zooms(a).items():
                for z, x, y in iter_tiles(layer_bbox(a, layer), zooms):
                    keep.add((layer, z, x, y))
        removed = 0
        for layer in LAYERS:
            base = self.root / layer
            if not base.is_dir():
                continue
            for p in base.rglob(f"*.{LAYERS[layer]['ext']}"):
                key = self._key_from_path(layer, p)
                if key and key not in keep:
                    p.unlink(missing_ok=True)
                    removed += 1
        self._filled.clear()
        return {"tiles_removed": removed}

    def _key_from_path(self, layer: str, p: Path):
        try:
            if layer == "elevation":
                z, x, y = (int(v) for v in p.stem.split("_"))
            else:
                z, x, y = int(p.parent.parent.name), int(p.parent.name), int(p.stem)
        except ValueError:
            return None
        return layer, z, x, y

    def disk_usage(self) -> int:
        total = 0
        for dirpath, _dirs, files in os.walk(self.root):
            for f in files:
                try:
                    total += os.path.getsize(os.path.join(dirpath, f))
                except OSError:
                    pass
        return total

    # ------------------------------------------------------------- tiles

    def _own_path(self, layer: str, z: int, x: int, y: int) -> Path:
        if layer == "elevation":
            return self.root / "elevation" / f"{z}_{x}_{y}.png"
        return self.root / layer / str(z) / str(x) / f"{y}.{LAYERS[layer]['ext']}"

    def local(self, layer: str, z: int, x: int, y: int) -> bytes | None:
        if layer == "elevation":
            try:  # a DEM the operator added beats downloaded terrain
                return (self.root / "dem_tiles" / f"{z}_{x}_{y}.png").read_bytes()
            except OSError:
                return self.local_terrain_download(z, x, y)
        p = self._own_path(layer, z, x, y)
        try:
            data = p.read_bytes()
            if not (layer == "imagery" and is_placeholder(data)):
                return data
        except OSError:
            pass
        if layer == "imagery":
            for m in self._own_mb:
                data = m.get(z, x, y)
                if data and not is_placeholder(data):
                    return data
        for s in self.sources:
            data = s.get(layer, z, x, y)
            if data and not (layer == "imagery" and is_placeholder(data)):
                return data
        return None

    def purge_placeholders(self) -> int:
        """Deletes cached "Map data not yet available" tiles (from before the fix)."""
        removed = 0
        base = self.root / "imagery"
        if not base.is_dir():
            return 0
        for p in base.rglob("*.jpg"):
            try:
                if p.stat().st_size < 6000 and is_placeholder(p.read_bytes()):
                    p.unlink()
                    removed += 1
            except OSError:
                pass
        if removed:
            log.info("removed %d cached 'map data not yet available' tiles", removed)
            self.invalidate_filled()
        return removed

    def local_terrain_download(self, z: int, x: int, y: int) -> bytes | None:
        """Terrain tiles that are not from a DEM: downloaded, cached, or from a map folder."""
        try:
            return self._own_path("elevation", z, x, y).read_bytes()
        except OSError:
            pass
        for s in self.sources:
            data = s.get("elevation", z, x, y)
            if data:
                return data
        return None

    def save(self, layer: str, z: int, x: int, y: int, data: bytes) -> None:
        p = self._own_path(layer, z, x, y)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".{p.name}.{uuid.uuid4().hex[:6]}")
        tmp.write_bytes(data)
        tmp.replace(p)

    def net_allowed(self) -> bool:
        return self.mode == "auto" and time.monotonic() >= self._net_down_until

    def net_failed(self) -> None:
        self._net_down_until = time.monotonic() + NET_COOLDOWN_S

    def net_ok(self) -> None:
        self._net_down_until = 0.0

    def online_state(self) -> str:
        if self.mode == "offline":
            return "offline"
        return "unreachable" if time.monotonic() < self._net_down_until else "online"

    def filled(self, z: int, x: int, y: int) -> bytes | None:
        """An imagery tile cut from the nearest shallower one and enlarged."""
        if Image is None:
            return None
        key = (z, x, y)
        with self._lock:
            if key in self._filled:
                self._filled.move_to_end(key)
                return self._filled[key]
        out = None
        for k in range(1, MAX_FILL_LEVELS + 1):
            if z - k < 0:
                break
            data = self.local("imagery", z - k, x >> k, y >> k)
            if not data:
                continue
            try:
                with Image.open(BytesIO(data)) as src:
                    img = src.convert("RGB")
            except OSError:
                continue
            span = img.width / (1 << k)
            left = (x - ((x >> k) << k)) * span
            top = (y - ((y >> k) << k)) * span
            piece = img.resize((256, 256), Image.Resampling.BICUBIC, box=(left, top, left + span, top + span))
            buf = BytesIO()
            piece.save(buf, format="JPEG", quality=85)
            out = buf.getvalue()
            break
        if out:
            with self._lock:
                self._filled[key] = out
                while len(self._filled) > 1500:
                    self._filled.popitem(last=False)
        return out

    def invalidate_filled(self) -> None:
        with self._lock:
            self._filled.clear()

    # ---------------------------------------------------------- obstacles

    def obstacles_for(self, path: list, pad_m: float = 150.0) -> dict | None:
        """Downloaded obstacle elements near a [[lat, lon], ...] path, or None
        when no downloaded area touches it."""
        pts = [(float(p[0]), float(p[1])) for p in path if isinstance(p, (list, tuple)) and len(p) >= 2]
        if not pts:
            return None
        lat_pad = pad_m / 110574.0
        mid = sum(p[0] for p in pts) / len(pts)
        lon_pad = pad_m / (111320.0 * max(0.1, math.cos(math.radians(mid))))
        box = {"s": min(p[0] for p in pts) - lat_pad, "n": max(p[0] for p in pts) + lat_pad,
               "w": min(p[1] for p in pts) - lon_pad, "e": max(p[1] for p in pts) + lon_pad}
        covering = [a for a in self.areas() if a.get("obstacles") and _bbox_overlaps(a["bbox"], box)]
        if not covering:
            return None
        elements, seen = [], set()
        for a in covering:
            data = self._read_json(self.root / "obstacles" / f"{a['id']}.json", {})
            for el in data.get("elements", []):
                k = (el.get("type"), el.get("id"))
                if k in seen:
                    continue
                if _element_overlaps(el, box):
                    seen.add(k)
                    elements.append(el)
        full = any(_bbox_contains(a["bbox"], box) for a in covering)
        return {"elements": elements, "complete": full}

    # ---------------------------------------------------------- download

    def estimate(self, req: dict) -> dict:
        area = self._area_from_request(req)
        counts = {layer: count_tiles(layer_bbox(area, layer), zooms) for layer, zooms in area_zooms(area).items()}
        total = sum(counts.values())
        # Typical sizes: imagery ~18 KB, labels ~4 KB, terrarium ~90 KB.
        mb = (counts.get("imagery", 0) * 18 + counts.get("labels", 0) * 4 + counts.get("elevation", 0) * 90) / 1024
        return {"tiles": counts, "total": total, "approx_mb": round(mb, 1),
                "too_big": total > MAX_DOWNLOAD_TILES, "limit": MAX_DOWNLOAD_TILES}

    def _area_from_request(self, req: dict) -> dict:
        bbox = validate_bbox(req.get("bbox"))
        try:
            max_zoom = int(req.get("max_zoom", 17))
            elev_zoom = int(req.get("elev_zoom", 14))
        except (TypeError, ValueError):
            raise HTTPException(400, "max_zoom / elev_zoom must be whole numbers")
        max_zoom = max(MIN_IMAGERY_ZOOM, min(MAX_IMAGERY_ZOOM, max_zoom))
        elev_zoom = max(ELEVATION_ZOOMS[0], min(ELEVATION_ZOOMS[-1], elev_zoom))
        name = str(req.get("name") or "").strip()[:64] or f"Area {time.strftime('%d %b %H:%M')}"
        return {"bbox": bbox, "max_zoom": max_zoom, "elev_zoom": elev_zoom, "name": name,
                "labels": bool(req.get("labels", True)), "obstacles": bool(req.get("obstacles", True))}

    def start_download(self, req: dict) -> dict:
        if self.mode == "offline":
            raise HTTPException(409, "Offline mode is on: switch to 'Use internet' to download maps")
        area = self._area_from_request(req)
        est = self.estimate(req)
        if est["too_big"]:
            raise HTTPException(400, f"{est['total']:,} tiles is more than the {MAX_DOWNLOAD_TILES:,} limit: "
                                     "zoom in on a smaller area or lower the imagery detail")
        with self._lock:
            area.update(id=uuid.uuid4().hex[:10], created=time.strftime("%Y-%m-%dT%H:%M:%S"), complete=False,
                        total=est["total"])
            areas = self.areas()
            areas.append(area)
            self._save_areas(areas)
            if self.job.get("state") == "running":
                # Another download is running: this one waits its turn.
                area["queued"] = True
                self._dl_queue.append(area)
                return {"state": "queued", "kind": "download", "name": area["name"], "area_id": area["id"],
                        "position": len(self._dl_queue)}
            self._start_download_now(area)
            return dict(self.job)

    def _start_download_now(self, area: dict) -> None:
        """Starts one download (caller holds self._lock)."""
        self._cancel_dl.clear()
        self.job = {"state": "running", "kind": "download", "name": area["name"], "area_id": area["id"],
                    "done": 0, "total": area.get("total", 0), "failed": 0, "bytes": 0, "step": "imagery",
                    "started": time.time()}
        threading.Thread(target=self._run_download, args=(area,), name="map-download", daemon=True).start()

    def _next_download(self) -> None:
        with self._lock:
            if self._dl_queue and self.job.get("state") != "running":
                self._start_download_now(self._dl_queue.pop(0))

    def queue(self) -> list[dict]:
        return [{"area_id": a["id"], "name": a["name"], "total": a.get("total", 0)} for a in self._dl_queue]

    def cancel_download(self, everything: bool = False) -> None:
        """Stops the running download (and with everything=True, drops the queue)."""
        if everything:
            with self._lock:
                self._dl_queue.clear()
        self._cancel_dl.set()

    def cancel_files(self) -> None:
        self._cancel_files.set()

    # ---------------------------------------------------------------- jobs

    def _begin_job(self, kind: str, name: str, **extra) -> dict:
        """The file slot (DEM, pack import, DEM removal): one at a time, and
        independent of map downloads, which keep running meanwhile."""
        with self._lock:
            if self.file_job.get("state") == "running":
                what = {"dem": "An elevation file is being added", "import": "A map pack is being imported",
                        "rebuild": "An elevation file is being removed"}.get(self.file_job.get("kind"), "A file job is running")
                raise HTTPException(409, f"{what} (\"{self.file_job.get('name')}\") - wait for it to finish or cancel it")
            self._cancel_files.clear()
            self.file_job = {"state": "running", "kind": kind, "name": name, "done": 0, "total": 0,
                             "failed": 0, "bytes": 0, "step": "starting", "started": time.time(), **extra}
            return self.file_job

    def _run_job(self, fn, *args) -> None:
        job = self.file_job

        def run():
            try:
                fn(job, *args)
                job["state"] = "cancelled" if self._cancel_files.is_set() else "done"
            except mi.ImportError_ as e:
                job.update(state="cancelled" if self._cancel_files.is_set() else "error", error=str(e))
            except Exception as e:  # noqa: BLE001 - reported in the panel
                log.exception("map job failed")
                job.update(state="error", error=str(e))
            finally:
                job["finished"] = time.time()
                self.invalidate_filled()

        threading.Thread(target=run, name=f"map-{job['kind']}", daemon=True).start()

    # ----------------------------------------------------------------- DEMs

    def dems(self) -> list[dict]:
        return self._read_json(self._dem_index_path, [])

    def add_dem(self, path: Path, keep_original: bool = False) -> dict:
        """Starts converting a DEM GeoTIFF. A file outside this station's store
        is copied in first (in the job), so a pendrive can be removed later."""
        if path.suffix.lower() not in mi.DEM_EXTENSIONS:
            raise HTTPException(400, f"{path.name} is not a DEM file: choose a GeoTIFF (.tif or .tiff)")
        if not path.is_file():
            raise HTTPException(400, f"No file at {path} on the ground station")
        try:
            info = mi.dem_info(path)  # refuse a bad file at once, not after a copy
        except mi.ImportError_ as e:
            raise HTTPException(400, str(e))
        same = lambda a, b: all(abs(a[k] - b[k]) < 1e-6 for k in ("s", "w", "n", "e"))  # noqa: E731
        twin = next((d for d in self.dems() if same(d["bbox"], info["bbox"]) and abs(d["res_m"] - info["res_m"]) < 0.01), None)
        if twin:
            if path.parent.resolve() == (self.root / "uploads").resolve():
                path.unlink(missing_ok=True)
            raise HTTPException(409, f"{path.name} is already added (as {twin['file']}): same area and detail. "
                                     "Delete that one first to add it again.")
        job = self._begin_job("dem", path.name, step=f"reading {path.name}")

        def work(job, src: Path):
            dem_dir = self.root / "dem"
            if src.parent.resolve() != dem_dir.resolve():
                dest = mi.free_destination(dem_dir, mi._safe_name(src.name))
                job["step"] = f"copying {src.name}"
                if keep_original:
                    shutil.copy2(src, dest)
                else:
                    shutil.move(str(src), dest)
                src = dest
            result = mi.dem_to_tiles(self, src, job, self._cancel_files)
            if self._cancel_files.is_set():
                return
            entry = {"id": uuid.uuid4().hex[:10], "file": src.name, "added": mi.now_iso(), **result}
            with self._lock:
                self._write_json(self._dem_index_path, self.dems() + [entry])
            job["dem"] = entry

        job["coverage"] = info["bbox"]
        self._run_job(work, path)
        return dict(job)

    def delete_dem(self, dem_id: str) -> dict:
        dems = self.dems()
        dem = next((d for d in dems if d["id"] == dem_id), None)
        if not dem:
            raise HTTPException(404, "No such DEM file")
        job = self._begin_job("rebuild", dem["file"], step=f"removing {dem['file']}")

        def work(job):
            rest = [d for d in dems if d["id"] != dem_id]
            with self._lock:
                self._write_json(self._dem_index_path, rest)
            (self.root / "dem" / dem["file"]).unlink(missing_ok=True)
            for z, x, y in iter_tiles(dem["bbox"], range(mi.DEM_MIN_ZOOM, mi.DEM_MAX_ZOOM + 1)):
                (self.root / "dem_tiles" / f"{z}_{x}_{y}.png").unlink(missing_ok=True)
            # Other DEMs that shared that ground draw it again.
            for d in rest:
                if _bbox_overlaps(d["bbox"], dem["bbox"]) and (self.root / "dem" / d["file"]).is_file():
                    mi.dem_to_tiles(self, self.root / "dem" / d["file"], job, self._cancel_files)

        self._run_job(work)
        return dict(job)

    # ---------------------------------------------------------------- packs

    def import_pack(self, path: str) -> dict:
        """Starts importing a Terrain Route Planner map pack (copy, then use)."""
        try:
            root = mi.find_pack_root(path, self.root)
            manifest = json.loads((root / "offline" / "manifest.json").read_text(encoding="utf-8"))
            mi.check_pack_imagery(root, manifest)
        except mi.ImportError_ as e:
            raise HTTPException(400, str(e))
        except (OSError, ValueError) as e:
            raise HTTPException(400, f"The map pack's list of contents (offline/manifest.json) cannot be read: {e}")
        dest = self.root / "packs" / mi._safe_name(root.name)
        job = self._begin_job("import", root.name, step=f"checking {root.name}")

        def work(job):
            mi.copy_pack(root, dest, job, self._cancel_files)
            for name in sorted(n for p in manifest.get("packs") or [] for n in p.get("imagery_files") or []):
                problem = mi.check_mbtiles(dest / "offline" / "basemap_mbtiles" / name)
                if problem:
                    raise mi.ImportError_(f"{name} {problem} after copying it to the ground station - check "
                                          "that the disk has enough free space, then import the pack again.")
            with self._lock:
                if str(dest) not in self._source_paths:
                    self._source_paths.append(str(dest))
                    self._save_config()
                self._reload_sources()
                self._filled.clear()
            for tif in sorted((dest / "offline" / "elevation_dem").glob("*.tif*")) \
                    if (dest / "offline" / "elevation_dem").is_dir() else []:
                if self._cancel_files.is_set():
                    break
                copy = mi.free_destination(self.root / "dem", mi._safe_name(tif.name))
                shutil.copy2(tif, copy)
                result = mi.dem_to_tiles(self, copy, job, self._cancel_files)
                entry = {"id": uuid.uuid4().hex[:10], "file": copy.name, "added": mi.now_iso(),
                         "pack": root.name, **result}
                with self._lock:
                    self._write_json(self._dem_index_path, self.dems() + [entry])
            job["packs"] = mi.pack_info(dest)

        self._run_job(work)
        return dict(job)

    def add_imagery_file(self, path: Path) -> dict:
        problem = mi.check_mbtiles(path)
        if problem:
            path.unlink(missing_ok=True)
            raise HTTPException(400, f"{path.name} {problem}")
        dest = mi.free_destination(self.root / "imagery_mbtiles", mi._safe_name(path.name))
        shutil.move(str(path), dest)
        self._reload_own_mbtiles()
        return {"imagery_file": dest.name}

    def _run_download(self, area: dict) -> None:
        job = self.job
        try:
            with httpx.Client(timeout=httpx.Timeout(20.0, connect=6.0), headers={"User-Agent": USER_AGENT},
                              follow_redirects=True) as client:
                order = ("elevation", "imagery", "labels")  # terrain first: the planner needs it most
                zooms = area_zooms(area)
                for layer in order:
                    if layer not in zooms or self._cancel_dl.is_set():
                        continue
                    job["step"] = layer
                    self._download_layer(client, layer, layer_bbox(area, layer), zooms[layer], job)
                if area.get("obstacles") and not self._cancel_dl.is_set():
                    job["step"] = "obstacles"
                    n, ok = self._download_obstacles(client, area)
                    job["obstacles"] = n
                    if not ok:
                        job["obstacle_error"] = "OpenStreetMap obstacle data could not be downloaded for part of the area"
            with self._lock:
                areas = self.areas()
                for a in areas:
                    if a["id"] == area["id"]:
                        a["complete"] = not self._cancel_dl.is_set() and job["failed"] == 0
                        a["tiles"] = job["done"] - job["failed"]
                        a["failed"] = job["failed"]
                        a["bytes"] = job["bytes"]
                        a["obstacles"] = bool(area.get("obstacles")) and job.get("obstacles") is not None
                        a["obstacle_count"] = job.get("obstacles", 0)
                self._save_areas(areas)
            job["state"] = "cancelled" if self._cancel_dl.is_set() else "done"
        except Exception as e:  # noqa: BLE001 - reported in the panel
            log.exception("map download failed")
            job["state"] = "error"
            job["error"] = str(e)
        finally:
            job["finished"] = time.time()
            self.invalidate_filled()
            self._next_download()

    def _download_layer(self, client: httpx.Client, layer: str, bbox: dict, zooms, job: dict) -> None:
        url = LAYERS[layer]["url"]
        lock = threading.Lock()

        def fetch(t):
            z, x, y = t
            if self._cancel_dl.is_set():
                return
            ok = False
            if self.local(layer, z, x, y) is not None:
                ok = True
            else:
                for attempt in range(3):
                    try:
                        r = client.get(url.format(z=z, x=x, y=y))
                    except httpx.HTTPError:
                        time.sleep(0.5 * (attempt + 1))
                        continue
                    if r.status_code == 200 and r.content and is_placeholder(r.content):
                        ok = True  # no imagery at this zoom upstream: not a failure
                        break
                    if r.status_code == 200 and r.content:
                        self.save(layer, z, x, y, r.content)
                        with lock:
                            job["bytes"] += len(r.content)
                        ok = True
                        break
                    if r.status_code == 404:
                        # Nothing there upstream (open sea for labels): not a failure.
                        ok = True
                        break
                    time.sleep(0.5 * (attempt + 1))
            with lock:
                job["done"] += 1
                if not ok:
                    job["failed"] += 1

        with ThreadPoolExecutor(max_workers=8) as pool:
            for _ in pool.map(fetch, iter_tiles(bbox, zooms)):
                if self._cancel_dl.is_set():
                    break

    def _download_obstacles(self, client: httpx.Client, area: dict) -> tuple[int, bool]:
        b = area["bbox"]
        elements: dict = {}
        all_ok = True
        lat = b["s"]
        while lat < b["n"] and not self._cancel_dl.is_set():
            lon = b["w"]
            lat2 = min(b["n"], lat + OBSTACLE_CHUNK_DEG)
            while lon < b["e"] and not self._cancel_dl.is_set():
                lon2 = min(b["e"], lon + OBSTACLE_CHUNK_DEG)
                bb = f"{lat:.6f},{lon:.6f},{lat2:.6f},{lon2:.6f}"
                q = "[out:json][timeout:90];(" + "".join(f"{f}({bb});" for f in OVERPASS_FILTERS) + ");out tags geom;"
                got = None
                for mirror in OVERPASS_MIRRORS:
                    try:
                        r = client.post(mirror, data={"data": q}, timeout=httpx.Timeout(120.0, connect=6.0))
                    except httpx.HTTPError:
                        continue
                    if r.status_code == 200:
                        try:
                            got = r.json()
                            break
                        except ValueError:
                            continue
                if got is None:
                    all_ok = False
                else:
                    for el in got.get("elements", []):
                        elements[(el.get("type"), el.get("id"))] = el
                lon = lon2
            lat = lat2
        self._write_json(self.root / "obstacles" / f"{area['id']}.json",
                         {"bbox": b, "elements": list(elements.values())})
        return len(elements), all_ok

    # ------------------------------------------------------------ status

    def status(self) -> dict:
        return {
            "mode": self.mode,
            "online": self.online_state(),
            "root": str(self.root),
            "areas": self.areas(),
            "sources": [dict(s.summary(), fixed=str(s.root) in self._env_sources,
                             imported=self._is_imported(str(s.root))) for s in self.sources],
            "dems": self.dems(),
            "imagery_files": [{"file": m.path.name, "minzoom": m.minzoom, "maxzoom": m.maxzoom} for m in self._own_mb],
            "imagery_problems": self._own_mb_problems,
            "rasterio": _has_rasterio(),
            "job": dict(self.job),
            "file_job": dict(self.file_job),
            "queue": self.queue(),
            "pillow": Image is not None,
            "limits": {"max_tiles": MAX_DOWNLOAD_TILES, "max_zoom": MAX_IMAGERY_ZOOM,
                       "elevation_zooms": list(ELEVATION_ZOOMS)},
        }

    def close(self) -> None:
        self._cancel_files.set()
        self._cancel_dl.set()
        for s in self.sources:
            s.close()
        for m in self._own_mb:
            m.close()


def _has_rasterio() -> bool:
    try:
        import rasterio  # noqa: F401
        return True
    except ImportError:
        return False


def _element_overlaps(el: dict, box: dict) -> bool:
    if "lat" in el and "lon" in el:
        return box["s"] <= el["lat"] <= box["n"] and box["w"] <= el["lon"] <= box["e"]
    geom = el.get("geometry") or []
    if not geom:
        bounds = el.get("bounds")
        if bounds:
            return _bbox_overlaps(box, {"s": bounds["minlat"], "n": bounds["maxlat"],
                                        "w": bounds["minlon"], "e": bounds["maxlon"]})
        return False
    lats = [g["lat"] for g in geom if g]
    lons = [g["lon"] for g in geom if g]
    if not lats:
        return False
    return _bbox_overlaps(box, {"s": min(lats), "n": max(lats), "w": min(lons), "e": max(lons)})


# ------------------------------------------------------------------ routes

_choose_lock = threading.Lock()


def make_router(maps: OfflineMaps) -> APIRouter:
    router = APIRouter(prefix="/tablet/maps")

    @router.get("/status")
    async def status() -> JSONResponse:
        import asyncio
        return JSONResponse(await asyncio.to_thread(maps.status), headers=NO_STORE)

    @router.get("/usage")
    async def usage() -> JSONResponse:
        import asyncio
        free = shutil.disk_usage(maps.root).free
        return JSONResponse({"bytes": await asyncio.to_thread(maps.disk_usage), "free": free}, headers=NO_STORE)

    @router.post("/mode")
    async def set_mode(request: Request) -> JSONResponse:
        body = await _json(request)
        maps.set_mode(str(body.get("mode", "")))
        return JSONResponse({"mode": maps.mode, "online": maps.online_state()}, headers=NO_STORE)

    @router.post("/estimate")
    async def estimate(request: Request) -> JSONResponse:
        return JSONResponse(maps.estimate(await _json(request)), headers=NO_STORE)

    @router.post("/download")
    async def download(request: Request) -> JSONResponse:
        return JSONResponse(maps.start_download(await _json(request)), headers=NO_STORE)

    @router.get("/download")
    async def download_status() -> JSONResponse:
        return JSONResponse(dict(maps.job, queue=maps.queue()), headers=NO_STORE)

    @router.delete("/download")
    async def download_cancel(all: bool = False) -> JSONResponse:  # noqa: A002 - query name
        maps.cancel_download(everything=all)
        return JSONResponse({"cancelling": True}, headers=NO_STORE)

    @router.get("/jobs")
    async def jobs() -> JSONResponse:
        """Both background slots: downloads (with their queue) and files."""
        return JSONResponse({"download": dict(maps.job), "queue": maps.queue(), "files": dict(maps.file_job)},
                            headers=NO_STORE)

    @router.delete("/jobs/files")
    async def files_cancel() -> JSONResponse:
        maps.cancel_files()
        return JSONResponse({"cancelling": True}, headers=NO_STORE)

    @router.delete("/areas/{area_id}")
    async def delete_area(area_id: str) -> JSONResponse:
        import asyncio
        return JSONResponse(await asyncio.to_thread(maps.delete_area, area_id), headers=NO_STORE)

    @router.delete("/cache")
    async def clear_cache() -> JSONResponse:
        import asyncio
        return JSONResponse(await asyncio.to_thread(maps.clear_cache), headers=NO_STORE)

    @router.post("/sources")
    async def add_source(request: Request) -> JSONResponse:
        body = await _json(request)
        import asyncio
        return JSONResponse(await asyncio.to_thread(maps.add_source, str(body.get("path", ""))), headers=NO_STORE)

    @router.delete("/sources")
    async def remove_source(request: Request) -> JSONResponse:
        body = await _json(request)
        maps.remove_source(str(body.get("path", "")))
        return JSONResponse({"removed": True}, headers=NO_STORE)

    @router.post("/upload")
    async def upload(file: UploadFile) -> JSONResponse:
        """A DEM GeoTIFF (converted to terrain) or an .mbtiles imagery file."""
        import asyncio
        name = mi._safe_name(file.filename or "")
        suffix = Path(name).suffix.lower()
        if suffix not in (*mi.DEM_EXTENSIONS, ".mbtiles"):
            raise HTTPException(400, f"{name}: choose an elevation file (.tif / .tiff GeoTIFF DEM) or an imagery "
                                     "file (.mbtiles). For a whole map pack use Import map pack.")
        tmp = maps.root / "uploads" / f".{name}.uploading"
        try:
            with tmp.open("wb") as f:
                while chunk := await file.read(1 << 20):
                    f.write(chunk)
            dest = mi.free_destination(maps.root / "uploads", name)
            tmp.replace(dest)
        finally:
            tmp.unlink(missing_ok=True)
        if suffix == ".mbtiles":
            return JSONResponse(await asyncio.to_thread(maps.add_imagery_file, dest), headers=NO_STORE)
        try:
            return JSONResponse(maps.add_dem(dest), headers=NO_STORE)
        except HTTPException:
            dest.unlink(missing_ok=True)
            raise

    @router.post("/dem")
    async def add_dem_from_path(request: Request) -> JSONResponse:
        """A DEM already on the ground station (e.g. a pendrive): copied in, then converted."""
        body = await _json(request)
        path = Path(str(body.get("path", "")).strip().strip('"').strip("'")).expanduser()
        return JSONResponse(maps.add_dem(path, keep_original=True), headers=NO_STORE)

    @router.delete("/dem/{dem_id}")
    async def delete_dem(dem_id: str) -> JSONResponse:
        return JSONResponse(maps.delete_dem(dem_id), headers=NO_STORE)

    @router.post("/import")
    async def import_pack(request: Request) -> JSONResponse:
        body = await _json(request)
        return JSONResponse(maps.import_pack(str(body.get("path", ""))), headers=NO_STORE)

    @router.post("/choose")
    async def choose(request: Request) -> JSONResponse:
        """Opens the ground station's own folder / file window. Only for a
        browser on that computer: a tap on the tablet must not open a window
        on a screen nobody is looking at."""
        import asyncio
        if not request.client or request.client.host not in ("127.0.0.1", "::1", "localhost"):
            raise HTTPException(403, "Browse opens a window on the ground station's own screen, so it works only "
                                     "in a browser on that computer. Type the location instead.")
        body = await _json(request)
        kind = "file" if body.get("kind") == "file" else "folder"
        title = ("Choose the map pack folder (for example \"Thar Offline Maps\")" if kind == "folder"
                 else "Choose the elevation (DEM) GeoTIFF file")
        if not _choose_lock.acquire(blocking=False):
            raise HTTPException(409, "A window is already open on the ground station.")
        try:
            return JSONResponse({"path": await asyncio.to_thread(mi.choose_path, kind, title)}, headers=NO_STORE)
        except mi.ImportError_ as e:
            raise HTTPException(500, str(e))
        finally:
            _choose_lock.release()

    @router.get("/tile/{layer}/{z}/{x}/{y}")
    async def tile(layer: str, z: int, x: int, y: int, request: Request) -> Response:
        import asyncio
        if layer not in LAYERS or not (0 <= z <= 22 and 0 <= x < (1 << z) and 0 <= y < (1 << z)):
            raise HTTPException(404, "no such tile")
        spec = LAYERS[layer]
        data = await asyncio.to_thread(maps.local, layer, z, x, y)
        if data is None and z <= spec["max_fetch_zoom"] and maps.net_allowed():
            client: httpx.AsyncClient = request.app.state.tiles_http
            try:
                r = await client.get(spec["url"].format(z=z, x=x, y=y))
                maps.net_ok()
                if r.status_code == 200 and r.content and not is_placeholder(r.content):
                    data = r.content
                    await asyncio.to_thread(maps.save, layer, z, x, y, data)
            except httpx.HTTPError:
                maps.net_failed()
        if data is not None:
            return Response(data, media_type=spec["media"], headers={"Cache-Control": "private, max-age=600"})
        if layer == "imagery":
            filled = await asyncio.to_thread(maps.filled, z, x, y)
            if filled:
                return Response(filled, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})
            return Response(EMPTY_PNG, media_type="image/png", headers={"Cache-Control": "no-cache"})
        if layer == "labels":
            return Response(EMPTY_PNG, media_type="image/png", headers={"Cache-Control": "no-cache"})
        # elevation: the page steps down to a coarser zoom
        return Response(status_code=404, headers={"Cache-Control": "no-cache"})

    return router


async def _json(request: Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}
