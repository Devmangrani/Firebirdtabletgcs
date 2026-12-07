"""Adding maps from files to the tablet ground station — the same two ways as
the Terrain Route Planner's "Offline data" panel:

* **Elevation (DEM) file** — a GeoTIFF (``.tif`` / ``.tiff``) in any
  projection, uploaded from the browser or read from a path on the ground
  station. It is converted into the terrain tiles the map and the elevation
  profile already use (``offline/dem_tiles/{z}_{x}_{y}.png``, terrarium
  encoding), and those tiles are preferred over downloaded terrain wherever
  the DEM covers the ground. The original file is kept in ``offline/dem/``.
* **Map pack** — a Terrain Route Planner offline map pack folder (it holds
  ``README.txt`` and ``offline/manifest.json``). Its imagery is checked first
  (a file cut short by a full pendrive is refused, naming the file), then the
  pack is copied to ``offline/packs/<name>/`` and used from there, so the
  pendrive can be removed. DEM files inside the pack are converted as above.

Also: an ``.mbtiles`` imagery file can be uploaded on its own, and the ground
station's own folder dialog can be opened from a browser on the same computer.
"""
from __future__ import annotations

import ctypes
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import time
from io import BytesIO
from pathlib import Path

log = logging.getLogger("tablet_ui.maps.import")

DEM_EXTENSIONS = (".tif", ".tiff")
DEM_MIN_ZOOM = 10
DEM_MAX_ZOOM = 15
NODATA_ELEV = -32768.0          # terrarium (0, 0, 0): "no ground here", the page skips it
WEB_MERCATOR_HALF = 20037508.342789244


class ImportError_(RuntimeError):
    """A file or folder that cannot be imported; the message says why in words."""


def _safe_name(name: str) -> str:
    name = Path(str(name).replace("\\", "/")).name
    name = re.sub(r"[^A-Za-z0-9._ -]+", "_", name).strip(" .")
    return name or "file"


def free_destination(folder: Path, name: str) -> Path:
    """`folder/name`, or `name (2)` ... when a different file has that name."""
    dest = folder / name
    stem, suffix = Path(name).stem, Path(name).suffix
    n = 2
    while dest.exists():
        dest = folder / f"{stem} ({n}){suffix}"
        n += 1
    return dest


# ---------------------------------------------------------------- imagery file

def check_mbtiles(path: Path) -> str | None:
    """Why an imagery file cannot be used, or None when it is whole. The
    SQLite header says how long the file should be, so a copy cut short is
    found with one 100-byte read (Terrain Route Planner's check)."""
    try:
        size = path.stat().st_size
        with path.open("rb") as f:
            header = f.read(100)
    except OSError as e:
        return f"cannot be read ({e.strerror or e})"
    if size < 100 or not header.startswith(b"SQLite format 3\x00"):
        return "is not a map imagery file (damaged, or not fully copied)"
    page_size = int.from_bytes(header[16:18], "big") or 65536
    if page_size == 1:
        page_size = 65536
    expected = page_size * int.from_bytes(header[28:32], "big")
    if expected and size < expected:
        return (f"is incomplete - {size / 1e9:.2f} GB of {expected / 1e9:.2f} GB arrived "
                "(the copy was cut short)")
    return None


# ------------------------------------------------------------------ DEM files

def _require_rasterio():
    try:
        import numpy as np  # noqa: F401
        import rasterio  # noqa: F401
    except ImportError as e:  # pragma: no cover - in requirements.txt
        raise ImportError_("Reading DEM files needs rasterio on the ground station: "
                           "pip install -r tablet_ui/requirements.txt") from e


def dem_info(path: Path) -> dict:
    """Coverage (WGS84) and ground resolution of a GeoTIFF DEM."""
    _require_rasterio()
    import rasterio
    import rasterio.warp

    try:
        with rasterio.open(path) as ds:
            if ds.crs is None:
                raise ImportError_(f"{path.name} has no map projection (CRS), so its position is unknown. "
                                   "Export it again as a GeoTIFF with its coordinate system.")
            w, s, e, n = rasterio.warp.transform_bounds(ds.crs, "EPSG:4326", *ds.bounds)
            res_x, res_y = abs(ds.transform.a), abs(ds.transform.e)
            if ds.crs.is_geographic:
                res_m = max(res_x * 111320 * math.cos(math.radians((s + n) / 2)), res_y * 110574)
            else:
                res_m = max(res_x, res_y)
            return {"bbox": {"s": s, "w": w, "n": n, "e": e}, "res_m": round(res_m, 2),
                    "width": ds.width, "height": ds.height, "crs": ds.crs.to_string()}
    except rasterio.errors.RasterioIOError as e:
        raise ImportError_(f"{path.name} is not a readable GeoTIFF elevation file (damaged, or another "
                           "kind of file with a .tif name). Export the DEM again as a GeoTIFF.") from e


DEM_PROFILE_ZOOM = 14  # the zoom the elevation profile asks for first


def dem_max_zoom(res_m: float, lat: float) -> int:
    """The zoom whose tile pixels are about as fine as the DEM - and at least
    the profile's zoom, so a coarse DEM is never shadowed by finer downloaded
    terrain at that zoom (it is resampled smoothly instead)."""
    pix0 = 156543.03392 * math.cos(math.radians(lat))
    z = math.ceil(math.log2(pix0 / max(res_m, 0.5)))
    return max(DEM_PROFILE_ZOOM, min(DEM_MAX_ZOOM, z))


def _tile_merc_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    size = 2 * WEB_MERCATOR_HALF / (1 << z)
    left = -WEB_MERCATOR_HALF + x * size
    top = WEB_MERCATOR_HALF - y * size
    return left, top - size, left + size, top


def encode_terrarium(elev):
    """Elevation array (nan = no data) -> RGB PNG bytes."""
    import numpy as np
    from PIL import Image

    v = np.where(np.isfinite(elev), elev, NODATA_ELEV) + 32768.0
    v = np.clip(v, 0, 65535.996)
    r = np.floor(v / 256.0)
    g = np.floor(v - r * 256.0)
    b = np.floor((v - np.floor(v)) * 256.0)
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    out = BytesIO()
    Image.fromarray(rgb, "RGB").save(out, format="PNG", optimize=False)
    return out.getvalue()


def decode_terrarium(data: bytes):
    import numpy as np
    from PIL import Image

    arr = np.asarray(Image.open(BytesIO(data)).convert("RGB"), dtype=np.float64)
    elev = arr[..., 0] * 256.0 + arr[..., 1] + arr[..., 2] / 256.0 - 32768.0
    elev[elev <= -12000] = np.nan
    return elev


def dem_to_tiles(maps, path: Path, job: dict, cancel) -> dict:
    """Converts one DEM into terrain tiles in the station's dem_tiles store.
    Ground the DEM does not cover keeps what was there (another DEM, or the
    downloaded terrain); where nothing is known the tile says "no data"."""
    _require_rasterio()
    import numpy as np
    import rasterio
    from rasterio.transform import from_bounds
    from rasterio.warp import Resampling, reproject

    from tablet_ui.offline_maps import iter_tiles, count_tiles

    info = dem_info(path)
    b = info["bbox"]
    top = dem_max_zoom(info["res_m"], (b["s"] + b["n"]) / 2)
    zooms = list(range(DEM_MIN_ZOOM, top + 1))
    total = count_tiles(b, zooms)
    job.update(step=f"converting {path.name}", done=0, total=total)
    out_dir = maps.root / "dem_tiles"
    out_dir.mkdir(parents=True, exist_ok=True)

    with rasterio.open(path) as ds:
        band = ds.read(1, masked=True).astype("float32").filled(np.nan)
        src_transform, src_crs = ds.transform, ds.crs
    written = 0
    for z, x, y in iter_tiles(b, zooms):
        if cancel.is_set():
            break
        dst = np.full((256, 256), np.nan, dtype="float32")
        reproject(source=band, destination=dst, src_transform=src_transform, src_crs=src_crs,
                  src_nodata=np.nan, dst_transform=from_bounds(*_tile_merc_bounds(z, x, y), 256, 256),
                  dst_crs="EPSG:3857", dst_nodata=np.nan, resampling=Resampling.bilinear)
        job["done"] += 1
        if not np.isfinite(dst).any():
            continue
        target = out_dir / f"{z}_{x}_{y}.png"
        if not np.isfinite(dst).all():
            # Fill the rest from what was known before: another DEM's tile,
            # else downloaded / pack terrain at the same zoom.
            for prev in (target.read_bytes() if target.exists() else None,
                         maps.local_terrain_download(z, x, y)):
                if prev is None:
                    continue
                old = decode_terrarium(prev)
                dst = np.where(np.isfinite(dst), dst, old).astype("float32")
                if np.isfinite(dst).all():
                    break
        tmp = target.with_name(f".{target.name}.part")
        tmp.write_bytes(encode_terrarium(dst))
        tmp.replace(target)
        written += 1
    return {"bbox": b, "res_m": info["res_m"], "max_zoom": top, "tiles": written, "crs": info["crs"]}


# ---------------------------------------------------------------- map packs

def find_pack_root(path: str | Path, own_root: Path) -> Path:
    """The folder holding offline/manifest.json: the pack folder itself, its
    offline/ folder, or a parent (a pendrive) with exactly one pack in it."""
    p = Path(str(path).strip().strip('"').strip("'")).expanduser()
    if not p.exists():
        raise ImportError_(f"Folder not found on the ground station: {p}")
    if p.is_file():
        p = p.parent

    def is_pack(c: Path) -> bool:
        return (c / "offline" / "manifest.json").is_file() and own_root.resolve() not in (c.resolve(), *c.resolve().parents)

    for c in (p, p.parent):
        if is_pack(c):
            return c
    try:
        inside = sorted(c for c in p.iterdir() if c.is_dir() and is_pack(c))
    except OSError:
        inside = []
    if len(inside) == 1:
        return inside[0]
    if len(inside) > 1:
        raise ImportError_(f"{p} holds several map packs ({', '.join(c.name for c in inside)}) - choose one of them.")
    raise ImportError_(f"{p} is not an offline map pack - choose the folder that contains README.txt "
                       "and an 'offline' folder (for example \"Thar Offline Maps\").")


def check_pack_imagery(root: Path, manifest: dict) -> None:
    """Refuses a pack whose imagery did not arrive whole, before copying."""
    folder = root / "offline" / "basemap_mbtiles"
    listed = {n for pack in manifest.get("packs") or [] for n in pack.get("imagery_files") or []}
    sizes = {n: s for pack in manifest.get("packs") or [] for n, s in (pack.get("imagery_bytes") or {}).items()}
    present = {p.name: p for p in folder.glob("*.mbtiles") if not p.name.startswith("._")} if folder.is_dir() else {}
    problems = [f"{n} is missing" for n in sorted(listed - set(present))]
    for name, p in sorted(present.items()):
        problem = check_mbtiles(p)
        if not problem and name in sizes and p.stat().st_size != sizes[name]:
            problem = (f"is not the size the pack was built with ({p.stat().st_size / 1e9:.2f} GB "
                       f"instead of {sizes[name] / 1e9:.2f} GB)")
        if problem:
            problems.append(f"{name} {problem}")
    if problems:
        raise ImportError_(
            f"The satellite imagery in '{root.name}' did not arrive complete: " + "; ".join(problems) + ". "
            "Nothing was imported. Copy the whole pack folder again from the original (exFAT or NTFS pendrive "
            "with enough free space, not zipped), then import it again.")


def pack_info(root: Path) -> list[dict]:
    """The packs a pack folder's manifest describes (name, area, detail)."""
    try:
        manifest = json.loads((root / "offline" / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    out = []
    for p in manifest.get("packs") or []:
        bb = p.get("bbox") or {}
        bbox = {"s": bb.get("south"), "w": bb.get("west"), "n": bb.get("north"), "e": bb.get("east")} if bb else None
        out.append({"id": p.get("id"), "name": p.get("name") or root.name, "bbox": bbox,
                    "max_zoom": p.get("max_zoom"), "built_at": p.get("built_at"),
                    "description": p.get("description", "")})
    return out


def _clone(src: Path, dest: Path) -> bool:
    """macOS APFS clone: instant, no extra space (same volume only)."""
    if sys.platform != "darwin":
        return False
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        return libc.clonefile(os.fsencode(src), os.fsencode(dest), 0) == 0
    except (OSError, AttributeError):
        return False


PACK_DIRS = ("basemap_mbtiles", "basemap_tiles", "elevation_tiles", "elevation_dem")


def copy_pack(root: Path, dest: Path, job: dict, cancel) -> None:
    """Copies the parts of a pack the tablet uses (imagery, terrain, DEMs and
    the manifest), skipping files already there with the same size. Big
    files go to a temporary name first, so a half-copied file is never read."""
    src = root / "offline"
    files = [src / "manifest.json"] + [f for d in PACK_DIRS if (src / d).is_dir() for f in (src / d).rglob("*")
                                       if f.is_file() and not f.name.startswith("._") and f.name != ".DS_Store"]
    total = sum(f.stat().st_size for f in files)
    job.update(step=f"copying {root.name}", total_mb=max(1, total // 1_000_000), copied_mb=0)
    done = 0
    for f in files:
        if cancel.is_set():
            raise ImportError_("Import cancelled")
        target = dest / "offline" / f.relative_to(src)
        size = f.stat().st_size
        if not (target.exists() and target.stat().st_size == size):
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + ".part")
            tmp.unlink(missing_ok=True)
            if not _clone(f, tmp):
                with f.open("rb") as r, tmp.open("wb") as w:
                    while chunk := r.read(8 << 20):
                        if cancel.is_set():
                            tmp.unlink(missing_ok=True)
                            raise ImportError_("Import cancelled")
                        w.write(chunk)
                        job["copied_mb"] = (done + w.tell()) // 1_000_000
            os.replace(tmp, target)
        done += size
        job["copied_mb"] = done // 1_000_000
    for readme in ("README.txt",):
        if (root / readme).is_file():
            shutil.copy2(root / readme, dest / readme)


# ------------------------------------------------------------- folder dialog

_MAC_SCRIPT = 'POSIX path of (choose {what} with prompt "{title}")'
_TK_SCRIPT = (
    "import sys, tkinter, tkinter.filedialog as fd\n"
    "r = tkinter.Tk(); r.withdraw(); r.attributes('-topmost', True)\n"
    "kind, title = sys.argv[1], sys.argv[2]\n"
    "p = fd.askdirectory(title=title) if kind == 'folder' else "
    "fd.askopenfilename(title=title, filetypes=[('Elevation (DEM) GeoTIFF', '*.tif *.tiff'), ('All files', '*')])\n"
    "print(p or '')\n"
)


def choose_path(kind: str, title: str) -> str | None:
    """Opens this computer's own folder / file window and returns the choice
    (None if cancelled). kind: 'folder' | 'file'."""
    if sys.platform == "darwin":
        what = "folder" if kind == "folder" else "file"
        cmd = ["osascript", "-e", _MAC_SCRIPT.format(what=what, title=title.replace('"', "'"))]
    else:
        cmd = [sys.executable, "-c", _TK_SCRIPT, kind, title]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        return None
    except OSError as e:
        raise ImportError_(f"The {kind} window could not be opened: {e}") from e
    if r.returncode != 0:
        if "User canceled" in (r.stderr or "") or "-128" in (r.stderr or ""):
            return None
        detail = (r.stderr or "").strip().splitlines()[-1:] or ["no display?"]
        raise ImportError_(f"The {kind} window could not be opened ({detail[0]}). Type the location instead.")
    chosen = (r.stdout or "").strip()
    return chosen.rstrip("/") if chosen and kind == "folder" else (chosen or None)


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")
