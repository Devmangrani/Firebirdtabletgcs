"""Rodella Strike — tablet UI server.

A self-contained ground station for a tablet. It runs in its OWN process with its
OWN copy of the strike backend (``strike_backend/app``: the same planner, the
same straight planner, the same run launcher and strike script, the same mock
dive and aircraft-agent routes), its OWN SQLite database and its OWN MAVLink
telemetry listener. Nothing is proxied to the desktop backend on port 8000:
either server can be started, stopped or restarted without touching the other.

The two meet in exactly one place: ``strike_core.fc_claim``. While either one is
flying a strike or a mock dive, the other refuses to start one.

Run (from the repo root)::

    python -m uvicorn tablet_ui.server:app --host 0.0.0.0 --port 8081 --workers 1

Environment (all optional):
    TABLET_MAVLINK_CONN   telemetry listener (default udpin:127.0.0.1:14553 — a
                          MAVProxy output of its own; the desktop uses 14552 and
                          the strike script 14551)
    TABLET_DATA_DIR       database + run logs (default ~/.strike_tablet)
    TABLET_INTERPRETER    python that runs the strike script
    TABLET_PORT           shown in refusals to other stations (default 8081)
    TABLET_AIRCRAFT_URL   on-board strike agent, if any
    STRIKE_FC_CLAIM_FILE  shared flight-controller claim (default ~/.strike_fc_claim.json)
    TABLET_OFFLINE_DIR    offline map store (default <TABLET_DATA_DIR>/offline)
    TABLET_MAP_SOURCES    extra map folders read in place, e.g. a Terrain Route
                          Planner data/offline folder or map pack (separated by ':')
    TABLET_MAP_MODE       'auto' (internet when reachable, tiles kept on disk) or
                          'offline' (never use the internet); the panel can change it
"""
from __future__ import annotations

import logging
import os
import sys
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "strike_backend"
for p in (str(REPO_ROOT), str(BACKEND_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from app.config import Settings  # noqa: E402  (strike_backend/app)
from app.main import create_app  # noqa: E402

from tablet_ui.offline_maps import OVERPASS_MIRRORS, OfflineMaps, make_router as make_maps_router  # noqa: E402,F401
from tablet_ui.desk_tracker_routes import router as desk_tracker_router  # noqa: E402

log = logging.getLogger("tablet_ui")

STATIC_DIR = Path(__file__).resolve().parent / "static"

# A new value on every server start: asset URLs carry it (?v=BUILD), so a
# restarted server can never be paired with JavaScript cached from an old one.
BUILD = str(int(time.time()))

NO_STORE = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
}



@dataclass(frozen=True)
class TabletSettings(Settings):
    """The backend's Settings with the tablet's own defaults (TABLET_* env)."""
    DB_FILENAME = "strike_tablet.sqlite3"
    station_name: str = "tablet"

    @classmethod
    def from_env(cls) -> "TabletSettings":
        port = int(os.environ.get("TABLET_PORT", "8081"))
        kwargs = cls.core_kwargs_from_env(
            "TABLET",
            default_interpreter=os.environ.get("STRIKE_BACKEND_INTERPRETER",
                                               "~/miniconda3/envs/gcs_env/bin/python"),
            default_data_dir="~/.strike_tablet",
            default_port=port)
        return cls(
            **kwargs,
            mavlink_connection=os.environ.get("TABLET_MAVLINK_CONN", "udpin:127.0.0.1:14553"),
            telemetry_stale_s=float(os.environ.get("TABLET_TELEMETRY_STALE_S", "2.0")),
            aircraft_url=os.environ.get("TABLET_AIRCRAFT_URL", "").rstrip("/"),
            aircraft_timeout_s=float(os.environ.get("TABLET_AIRCRAFT_TIMEOUT", "5.0")),
            station_name=f"tablet, port {port}",
        )


class NoCacheStatic(StaticFiles):
    """StaticFiles that forbids any browser / intermediary caching."""

    async def get_response(self, path, scope):  # type: ignore[override]
        resp = await super().get_response(path, scope)
        for k, v in NO_STORE.items():
            resp.headers[k] = v
        return resp


SETTINGS = TabletSettings.from_env()
backend = create_app(SETTINGS)

MAPS = OfflineMaps(
    Path(os.environ.get("TABLET_OFFLINE_DIR") or (Path(SETTINGS.data_dir) / "offline")).expanduser(),
    extra_sources=[p for p in os.environ.get("TABLET_MAP_SOURCES", "").split(os.pathsep) if p.strip()],
    mode=os.environ.get("TABLET_MAP_MODE") or None,
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.overpass = httpx.AsyncClient(timeout=httpx.Timeout(14.0, connect=4.0))
    app.state.overpass_mirror = 0
    app.state.tiles_http = httpx.AsyncClient(
        timeout=httpx.Timeout(8.0, connect=3.0), follow_redirects=True,
        headers={"User-Agent": "RodellaStrikeGCS/1.0 (offline map cache)"},
        limits=httpx.Limits(max_connections=12))
    # Cached "Map data not yet available" tiles from before blankTile=false.
    import threading
    threading.Thread(target=MAPS.purge_placeholders, name="purge-placeholders", daemon=True).start()
    # The mounted backend's own startup/shutdown (store, run manager, MAVLink
    # listener) does not run by itself under a mount, so it is driven here.
    async with backend.router.lifespan_context(backend):
        log.info("tablet UI build %s: own backend, telemetry %s, data %s",
                 BUILD, SETTINGS.mavlink_connection, SETTINGS.data_dir)
        try:
            yield
        finally:
            await app.state.overpass.aclose()
            await app.state.tiles_http.aclose()
            MAPS.close()


app = FastAPI(title="Rodella Strike — Tablet UI", lifespan=lifespan,
              docs_url=None, redoc_url=None, openapi_url=None)

app.mount("/assets", NoCacheStatic(directory=str(STATIC_DIR)), name="assets")
app.include_router(make_maps_router(MAPS))
app.include_router(desk_tracker_router)


@app.get("/", response_class=HTMLResponse)
async def index() -> HTMLResponse:
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    html = html.replace("__BUILD__", BUILD)
    html = html.replace("<head>", '<head>\n    <base href="/assets/">', 1)
    return HTMLResponse(html, headers=NO_STORE)


@app.get("/tablet/health")
async def tablet_health() -> JSONResponse:
    st = backend.state
    return JSONResponse({
        "tablet": "ok", "build": BUILD,
        "telemetry": SETTINGS.mavlink_connection,
        "data_dir": str(SETTINGS.data_dir),
        "ready": hasattr(st, "store"),
    }, headers=NO_STORE)


@app.delete("/tablet/runs")
async def tablet_clear_runs() -> JSONResponse:
    """Clear this server's run history.

    Removes every FINISHED run (succeeded / failed / aborted) from the tablet's
    own database; queued and running runs stay. The run folders on disk (stdout
    log, CSV track) are kept, so flight data is never lost by tapping Clear.
    """
    store = backend.state.store
    with store._lock:  # the store has no delete; this is the tablet's own database
        cur = store._db.execute("DELETE FROM runs WHERE status NOT IN ('queued', 'running')")
        store._db.commit()
    return JSONResponse({"deleted": cur.rowcount}, headers=NO_STORE)


@app.post("/tablet/overpass")
async def tablet_overpass(request: Request) -> JSONResponse:
    """Run an Overpass query, trying each mirror in turn.

    Body: {"query": "<overpass QL>", "path": [[lat, lon], ...]}. Reply (always 200):
      {"ok": true, "data": {...}, "source": "online" | "offline"}  or
      {"ok": false, "retry_ms": n, "error": "..."}

    With no internet (or in offline mode) the obstacles downloaded with an
    offline map area answer instead, when one covers ``path``: the page
    filters them to its corridor itself, exactly as it does an online answer.
    """
    try:
        body = await request.json()
    except ValueError:
        body = {}
    body = body if isinstance(body, dict) else {}
    query = body.get("query", "")
    path = body.get("path") if isinstance(body.get("path"), list) else []
    if not query or len(query) > 20000:
        return JSONResponse({"ok": False, "retry_ms": 0, "error": "bad query"}, headers=NO_STORE)

    def offline_answer(reason: str) -> JSONResponse:
        found = MAPS.obstacles_for(path) if path else None
        if found is None:
            return JSONResponse({"ok": False, "retry_ms": 0, "error": reason}, headers=NO_STORE)
        return JSONResponse({"ok": True, "source": "offline", "complete": found["complete"],
                             "data": {"elements": found["elements"]}}, headers=NO_STORE)

    if MAPS.mode == "offline":
        return offline_answer("offline mode: no downloaded obstacle data here")
    if not MAPS.net_allowed():
        return offline_answer("no internet")
    client: httpx.AsyncClient = request.app.state.overpass
    start = request.app.state.overpass_mirror
    error = "no mirror reachable"
    for i in range(len(OVERPASS_MIRRORS)):
        idx = (start + i) % len(OVERPASS_MIRRORS)
        try:
            r = await client.post(OVERPASS_MIRRORS[idx], data={"data": query})
        except httpx.HTTPError as exc:
            error = exc.__class__.__name__
            continue
        if r.status_code == 429:
            retry = r.headers.get("Retry-After", "")
            ms = int(float(retry) * 1000) if retry.replace(".", "", 1).isdigit() else 120000
            if path and MAPS.obstacles_for(path) is not None:
                return offline_answer("rate limited")
            return JSONResponse({"ok": False, "retry_ms": ms, "error": "rate limited"}, headers=NO_STORE)
        if r.status_code != 200:
            error = f"HTTP {r.status_code}"
            continue
        try:
            data = r.json()
        except ValueError:
            error = "bad JSON"
            continue
        request.app.state.overpass_mirror = idx
        return JSONResponse({"ok": True, "source": "online", "data": data}, headers=NO_STORE)
    return offline_answer(error)


# Everything else (/runs, /plan, /plan/straight, /presets, /pitch-hold,
# /aircraft, /health, /api/telemetry, /ws/telemetry, ...) is the backend copy.
# Mounted LAST so the tablet's own routes above win.
app.mount("/", backend)
