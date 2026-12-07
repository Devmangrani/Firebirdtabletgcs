# test_offline_maps.py — the tablet's offline maps: tiles served from disk and
# map folders, offline mode never touching the network, area bookkeeping, and
# obstacles answered from downloaded data.
import json
import re
import sqlite3
from io import BytesIO

import pytest
from PIL import Image

from tablet_ui import offline_maps as om


def _jpg(color=(10, 120, 30)) -> bytes:
    out = BytesIO()
    Image.new("RGB", (256, 256), color).save(out, format="JPEG")
    return out.getvalue()


def _terrarium(elev_m: float) -> bytes:
    v = elev_m + 32768.0
    r, g = int(v // 256), int(v % 256)
    b = int(round((v - int(v)) * 256))
    out = BytesIO()
    Image.new("RGB", (256, 256), (r, g, b)).save(out, format="PNG")
    return out.getvalue()


@pytest.fixture()
def no_network(monkeypatch):
    """Any outgoing HTTP request fails the test."""
    import httpx

    def boom(*a, **k):
        raise AssertionError("offline mode must not use the network")

    monkeypatch.setattr(httpx.AsyncClient, "get", boom)
    monkeypatch.setattr(httpx.AsyncClient, "post", boom)


def test_page_needs_no_internet(server):
    _, client = server
    page = client.get("/").text
    assert not re.search(r'(src|href)="https?://', page)         # every script / style is local
    assert "arcgis" not in page.lower() and "googleapis" not in page
    assert client.get("/assets/vendor/leaflet/leaflet.js").status_code == 200
    for there in ("mapsCard", "btnMapsDownload", "mapsOnline", "areaPicker", "c1Lat", "c2Lon",
                  "importModal", "packPath", "btnPackImport", "demFile", "btnDemAdd", "chipMaps"):
        assert there in page


def test_tiles_from_own_store_and_offline_mode(server, no_network):
    srv, client = server
    assert client.post("/tablet/maps/mode", json={"mode": "offline"}).json()["mode"] == "offline"
    srv.MAPS.save("imagery", 12, 2929, 1776, _jpg())
    srv.MAPS.save("elevation", 12, 2929, 1776, _terrarium(512.0))

    r = client.get("/tablet/maps/tile/imagery/12/2929/1776")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    r = client.get("/tablet/maps/tile/elevation/12/2929/1776")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"

    # Deeper than anything on disk: enlarged from the zoom-12 tile.
    r = client.get("/tablet/maps/tile/imagery/14/11716/7105")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    # Nothing anywhere near: an empty tile, not an error (and no network).
    r = client.get("/tablet/maps/tile/imagery/12/100/100")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    # Terrain that is not on disk: 404, so the page tries a coarser zoom.
    assert client.get("/tablet/maps/tile/elevation/13/1/1").status_code == 404
    assert client.get("/tablet/maps/tile/nope/1/0/0").status_code == 404


def test_mode_is_remembered(server, tmp_path):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    again = om.OfflineMaps(srv.MAPS.root)
    assert again.mode == "offline"
    assert client.post("/tablet/maps/mode", json={"mode": "bad"}).status_code == 400


def test_download_refused_in_offline_mode_and_estimate(server):
    _, client = server
    req = {"bbox": {"s": 23.22, "w": 77.41, "n": 23.24, "e": 77.43}, "max_zoom": 16}
    est = client.post("/tablet/maps/estimate", json=req).json()
    assert est["total"] > 0 and not est["too_big"]
    assert set(est["tiles"]) == {"imagery", "labels", "elevation"}
    huge = client.post("/tablet/maps/estimate", json={"bbox": {"s": 20, "w": 70, "n": 30, "e": 80}, "max_zoom": 18}).json()
    assert huge["too_big"]
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    assert client.post("/tablet/maps/download", json=req).status_code == 409
    assert client.post("/tablet/maps/estimate", json={"bbox": {"s": 5, "w": 1, "n": 4, "e": 2}}).status_code == 400


def test_terrain_route_planner_pack_folder(server, tmp_path, no_network):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    pack = tmp_path / "Thar Offline Maps"
    mb_dir = pack / "offline" / "basemap_mbtiles"
    mb_dir.mkdir(parents=True)
    (pack / "offline" / "elevation_tiles").mkdir()
    (pack / "offline" / "elevation_tiles" / "11_1415_866.png").write_bytes(_terrarium(250.0))
    conn = sqlite3.connect(mb_dir / "thar-01.mbtiles")
    conn.executescript("CREATE TABLE metadata (name TEXT, value TEXT);"
                       "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);")
    conn.executemany("INSERT INTO metadata VALUES (?, ?)", [("minzoom", "10"), ("maxzoom", "10")])
    conn.execute("INSERT INTO tiles VALUES (10, 700, ?, ?)", ((1 << 10) - 1 - 430, _jpg()))
    conn.commit()
    conn.close()

    assert client.post("/tablet/maps/sources", json={"path": str(tmp_path / "missing")}).status_code == 400
    info = client.post("/tablet/maps/sources", json={"path": str(pack)}).json()
    assert info["imagery"] and info["elevation"] and info["mbtiles"] == ["thar-01.mbtiles"]

    assert client.get("/tablet/maps/tile/imagery/10/700/430").headers["content-type"] == "image/jpeg"
    assert client.get("/tablet/maps/tile/elevation/11/1415/866").status_code == 200
    st = client.get("/tablet/maps/status").json()
    assert [s["path"] for s in st["sources"]] == [str(pack)]

    assert client.request("DELETE", "/tablet/maps/sources", json={"path": str(pack)}).status_code == 200
    assert client.get("/tablet/maps/tile/elevation/11/1415/866").status_code == 404


def _fake_area(srv, area_id, bbox, obstacles=None):
    area = {"id": area_id, "name": area_id, "bbox": bbox, "max_zoom": 12, "elev_zoom": 12,
            "labels": False, "obstacles": obstacles is not None, "complete": True}
    srv.MAPS._save_areas(srv.MAPS.areas() + [area])
    if obstacles is not None:
        (srv.MAPS.root / "obstacles" / f"{area_id}.json").write_text(json.dumps({"bbox": bbox, "elements": obstacles}))
    return area


def test_obstacles_answer_from_downloaded_area_when_offline(server, no_network):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    near = {"type": "node", "id": 1, "lat": 23.2300, "lon": 77.4200, "tags": {"power": "tower"}}
    far = {"type": "node", "id": 2, "lat": 23.3000, "lon": 77.5000, "tags": {"power": "tower"}}
    way = {"type": "way", "id": 3, "tags": {"building": "yes"},
           "geometry": [{"lat": 23.2310, "lon": 77.4195}, {"lat": 23.2312, "lon": 77.4199}]}
    _fake_area(srv, "a1", {"s": 23.2, "w": 77.4, "n": 23.25, "e": 77.45}, [near, far, way])

    body = {"query": "[out:json];node(1);out;", "path": [[23.229, 77.42], [23.232, 77.42]]}
    out = client.post("/tablet/overpass", json=body).json()
    assert out["ok"] and out["source"] == "offline" and out["complete"]
    assert sorted(e["id"] for e in out["data"]["elements"]) == [1, 3]

    # A path no downloaded area touches: the usual "unavailable".
    body["path"] = [[10.0, 10.0], [10.01, 10.0]]
    out = client.post("/tablet/overpass", json=body).json()
    assert out["ok"] is False


def test_delete_area_keeps_tiles_another_area_needs(server):
    srv, client = server
    a = _fake_area(srv, "a", {"s": 23.20, "w": 77.40, "n": 23.21, "e": 77.41})
    b = _fake_area(srv, "b", {"s": 23.205, "w": 77.60, "n": 23.215, "e": 77.61})
    only_a = om.tile_range(a["bbox"], 12)
    za, xa = 12, only_a[0]
    srv.MAPS.save("imagery", za, xa, only_a[2], _jpg())
    shared = om.tile_range(b["bbox"], 8)                 # at zoom 8 both areas fall in one tile
    assert om.OfflineMaps._tile_in(a["bbox"], 8, shared[0], shared[2])
    srv.MAPS.save("imagery", 8, shared[0], shared[2], _jpg())

    res = client.delete("/tablet/maps/areas/a").json()
    assert res["deleted"] == "a"
    assert not srv.MAPS._own_path("imagery", za, xa, only_a[2]).exists()
    assert srv.MAPS._own_path("imagery", 8, shared[0], shared[2]).exists()   # b still needs it
    assert [x["id"] for x in client.get("/tablet/maps/status").json()["areas"]] == ["b"]
    assert client.delete("/tablet/maps/areas/a").status_code == 404


def test_clear_cache_keeps_area_tiles(server):
    srv, client = server
    a = _fake_area(srv, "keep", {"s": 23.20, "w": 77.40, "n": 23.21, "e": 77.41})
    x0, _, y0, _ = om.tile_range(a["bbox"], 10)
    srv.MAPS.save("imagery", 10, x0, y0, _jpg())          # part of the area
    srv.MAPS.save("imagery", 10, 5, 5, _jpg())            # browsing cache
    assert client.delete("/tablet/maps/cache").json() == {"tiles_removed": 1}
    assert srv.MAPS._own_path("imagery", 10, x0, y0).exists()
    assert not srv.MAPS._own_path("imagery", 10, 5, 5).exists()


def test_tile_math():
    x, y = om.lonlat_to_tile(77.4205, 23.2265, 14)
    assert (x, y) == (11715, 7104)
    assert om.count_tiles({"s": 23.22, "w": 77.41, "n": 23.23, "e": 77.42}, [8]) == 1
    padded = om.layer_bbox({"bbox": {"s": 23.0, "w": 77.0, "n": 23.1, "e": 77.1}}, "elevation")
    assert padded["s"] < 23.0 - 0.04 and padded["e"] > 77.1 + 0.04


# ------------------------------------------------------------ maps from files

def _wait_job(client, timeout=60, slot="files"):
    import time
    end = time.time() + timeout
    while time.time() < end:
        job = client.get("/tablet/maps/jobs").json()[slot]
        if job.get("state") != "running":
            return job
        time.sleep(0.1)
    raise AssertionError("map job did not finish")


def _make_dem(path, *, west=77.40, north=23.24, size=120, res=0.0003, base=500.0, crs="EPSG:4326"):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    elev = (base + np.arange(size, dtype="float32")[None, :] * 0.0 + np.zeros((size, size), "float32"))
    with rasterio.open(path, "w", driver="GTiff", width=size, height=size, count=1, dtype="float32",
                       crs=crs, transform=from_origin(west, north, res, res), nodata=-9999) as ds:
        ds.write(elev, 1)
    return path


def test_dem_upload_becomes_terrain_tiles(server, tmp_path, no_network):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    dem = _make_dem(tmp_path / "area dem.tif")
    with dem.open("rb") as f:
        r = client.post("/tablet/maps/upload", files={"file": ("area dem.tif", f, "image/tiff")})
    assert r.status_code == 200, r.text
    job = _wait_job(client)
    assert job["state"] == "done", job
    dems = client.get("/tablet/maps/status").json()["dems"]
    assert len(dems) == 1 and dems[0]["tiles"] > 0 and dems[0]["max_zoom"] >= 14
    assert (srv.MAPS.root / "dem" / dems[0]["file"]).is_file()

    # The terrain tile over the DEM decodes to its height.
    x, y = om.lonlat_to_tile(77.418, 23.222, 14)
    r = client.get(f"/tablet/maps/tile/elevation/14/{x}/{y}")
    assert r.status_code == 200
    from tablet_ui.map_import import decode_terrarium
    import numpy as np
    elev = decode_terrarium(r.content)
    assert abs(np.nanmedian(elev) - 500.0) < 1.0

    # Removing it removes its tiles.
    assert client.delete(f"/tablet/maps/dem/{dems[0]['id']}").status_code == 200
    assert _wait_job(client)["state"] == "done"
    assert client.get(f"/tablet/maps/tile/elevation/14/{x}/{y}").status_code == 404
    assert client.get("/tablet/maps/status").json()["dems"] == []


def test_dem_refuses_bad_files(server, tmp_path):
    _, client = server
    bad = tmp_path / "x.tif"
    bad.write_bytes(b"not a tiff")
    assert client.post("/tablet/maps/dem", json={"path": str(bad)}).status_code == 400
    assert client.post("/tablet/maps/dem", json={"path": str(tmp_path / "missing.tif")}).status_code == 400
    r = client.post("/tablet/maps/upload", files={"file": ("roads.osm.pbf", b"x", "application/octet-stream")})
    assert r.status_code == 400 and "map pack" in r.json()["detail"]


def test_dem_from_path_keeps_the_original(server, tmp_path):
    srv, client = server
    dem = _make_dem(tmp_path / "usb.tif", crs="EPSG:4326")
    assert client.post("/tablet/maps/dem", json={"path": str(dem)}).status_code == 200
    assert _wait_job(client)["state"] == "done"
    assert dem.is_file()                                   # the pendrive's copy is left alone
    assert (srv.MAPS.root / "dem" / "usb.tif").is_file()
    again = client.post("/tablet/maps/dem", json={"path": str(dem)})
    assert again.status_code == 409 and "already added" in again.json()["detail"]


def _make_pack(root, name="Test Offline Maps", broken=False):
    pack = root / name
    mb_dir = pack / "offline" / "basemap_mbtiles"
    mb_dir.mkdir(parents=True)
    (pack / "README.txt").write_text("pack")
    (pack / "offline" / "elevation_tiles").mkdir()
    (pack / "offline" / "elevation_tiles" / "11_1415_866.png").write_bytes(_terrarium(250.0))
    mb = mb_dir / "test-01.mbtiles"
    conn = sqlite3.connect(mb)
    conn.executescript("CREATE TABLE metadata (name TEXT, value TEXT);"
                       "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);")
    conn.executemany("INSERT INTO metadata VALUES (?, ?)", [("minzoom", "10"), ("maxzoom", "10")])
    conn.execute("INSERT INTO tiles VALUES (10, 700, ?, ?)", ((1 << 10) - 1 - 430, _jpg()))
    conn.commit()
    conn.close()
    manifest = {"packs": [{"id": "test", "name": "Test", "bbox": {"south": 23, "west": 68, "north": 26, "east": 71},
                           "max_zoom": 10, "imagery_files": ["test-01.mbtiles", "test-02.mbtiles" if broken else "test-01.mbtiles"],
                           "imagery_bytes": {"test-01.mbtiles": mb.stat().st_size}}]}
    (pack / "offline" / "manifest.json").write_text(json.dumps(manifest))
    return pack


def test_import_map_pack_copies_and_uses_it(server, tmp_path, no_network):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    usb = tmp_path / "usb"
    pack = _make_pack(usb)
    # The pendrive itself (one pack on it) is accepted, like Terrain Route Planner.
    assert client.post("/tablet/maps/import", json={"path": str(usb)}).status_code == 200
    job = _wait_job(client)
    assert job["state"] == "done", job
    st = client.get("/tablet/maps/status").json()
    src = st["sources"][0]
    assert src["imported"] and src["packs"][0]["name"] == "Test" and src["packs"][0]["bbox"]["s"] == 23
    import shutil
    shutil.rmtree(pack)                                     # the pendrive is gone: the copy serves
    assert client.get("/tablet/maps/tile/imagery/10/700/430").headers["content-type"] == "image/jpeg"
    assert client.get("/tablet/maps/tile/elevation/11/1415/866").status_code == 200
    # Removing an imported pack deletes the station's copy.
    assert client.request("DELETE", "/tablet/maps/sources", json={"path": src["path"]}).status_code == 200
    assert not (srv.MAPS.root / "packs" / "Test Offline Maps").exists()


def test_import_refuses_incomplete_pack_and_non_pack(server, tmp_path):
    _, client = server
    pack = _make_pack(tmp_path, broken=True)
    r = client.post("/tablet/maps/import", json={"path": str(pack)})
    assert r.status_code == 400 and "test-02.mbtiles is missing" in r.json()["detail"]
    r = client.post("/tablet/maps/import", json={"path": str(tmp_path / "nothing")})
    assert r.status_code == 400
    (tmp_path / "plain").mkdir()
    r = client.post("/tablet/maps/import", json={"path": str(tmp_path / "plain")})
    assert r.status_code == 400 and "not an offline map pack" in r.json()["detail"]


def test_imagery_file_upload(server, tmp_path, no_network):
    _, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    pack = _make_pack(tmp_path)
    data = (pack / "offline" / "basemap_mbtiles" / "test-01.mbtiles").read_bytes()
    r = client.post("/tablet/maps/upload", files={"file": ("my area.mbtiles", data, "application/octet-stream")})
    assert r.status_code == 200, r.text
    assert client.get("/tablet/maps/tile/imagery/10/700/430").headers["content-type"] == "image/jpeg"
    r = client.post("/tablet/maps/upload", files={"file": ("half.mbtiles", data[:50], "application/octet-stream")})
    assert r.status_code == 400


def test_browse_only_from_the_ground_station(server, monkeypatch):
    _, client = server
    opened = []
    monkeypatch.setattr(om.mi, "choose_path", lambda *a: opened.append(a) or "/x")
    # The test client is not this computer (like a tablet on Wi-Fi): refused, no window opened.
    r = client.post("/tablet/maps/choose", json={"kind": "folder"})
    assert r.status_code == 403 and "Type the location" in r.json()["detail"]
    assert opened == []


# ------------------------------------------- placeholders and parallel jobs

def _placeholder_bytes():
    """A stand-in with the placeholder's hash registered for the test."""
    return b"esri placeholder tile"


def test_placeholder_tiles_are_never_shown(server, no_network, monkeypatch):
    srv, client = server
    client.post("/tablet/maps/mode", json={"mode": "offline"})
    fake = _placeholder_bytes()
    import hashlib
    monkeypatch.setattr(om, "ESRI_PLACEHOLDER_MD5", om.ESRI_PLACEHOLDER_MD5 | {hashlib.md5(fake).hexdigest()})
    srv.MAPS.save("imagery", 12, 2929, 1776, _jpg())                 # real imagery one level up
    srv.MAPS.save("imagery", 13, 5858, 3552, fake)                   # cached "map data not yet available"
    r = client.get("/tablet/maps/tile/imagery/13/5858/3552")
    assert r.status_code == 200 and r.content != fake                 # enlarged from zoom 12 instead
    assert srv.MAPS.purge_placeholders() == 1
    assert not srv.MAPS._own_path("imagery", 13, 5858, 3552).exists()
    assert srv.MAPS._own_path("imagery", 12, 2929, 1776).exists()


def test_layer_urls_ask_for_404_not_placeholder():
    assert "blankTile=false" in om.LAYERS["imagery"]["url"]
    assert "blankTile=false" in om.LAYERS["labels"]["url"]


def test_files_can_be_added_while_a_download_runs(server, tmp_path, monkeypatch):
    srv, client = server
    import threading
    gate = threading.Event()
    started = threading.Event()

    def slow_download(self, area):                       # a download that runs until released
        started.set()
        gate.wait(10)
        self.job["state"] = "done"
        self._next_download()

    monkeypatch.setattr(om.OfflineMaps, "_run_download", slow_download)
    req = {"bbox": {"s": 23.22, "w": 77.41, "n": 23.23, "e": 77.42}, "max_zoom": 12, "name": "first"}
    assert client.post("/tablet/maps/download", json=req).json()["state"] == "running"
    assert started.wait(5)
    # A second download waits its turn instead of being refused.
    second = client.post("/tablet/maps/download", json=dict(req, name="second")).json()
    assert second["state"] == "queued" and second["position"] == 1
    assert [q["name"] for q in client.get("/tablet/maps/jobs").json()["queue"]] == ["second"]

    # A DEM goes in at the same time.
    dem = _make_dem(tmp_path / "while.tif")
    r = client.post("/tablet/maps/dem", json={"path": str(dem)})
    assert r.status_code == 200, r.text
    assert _wait_job(client)["state"] == "done"
    assert client.get("/tablet/maps/jobs").json()["download"]["state"] == "running"

    gate.set()                                          # first ends, second starts, then ends
    import time
    for _ in range(100):
        j = client.get("/tablet/maps/jobs").json()
        if j["download"].get("name") == "second" and j["download"]["state"] == "done" and not j["queue"]:
            break
        time.sleep(0.05)
    assert j["download"]["name"] == "second" and j["queue"] == []
