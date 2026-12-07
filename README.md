# Rodella Strike — Tablet UI (the main ground station UI)

## Public UI demo (Vercel)

This repository includes a browser-only showcase build. It preserves the tablet
UI and supplies sample aircraft telemetry, terrain, route planning and
browser-local mission saves. Strike execution, aircraft controls, file imports
and offline-area downloads are previews; they do not connect to a backend.
Map imagery and labels are streamed from Esri, so the map itself needs internet.

In Vercel, set **Root Directory** to the repository root (`.`), not the nested
`tablet_ui` backend folder shown in the Python requirements error. Set
**Framework Preset** to **Other**. `vercel.json` builds the root `static/`
directory into `dist`; no environment variables or backend services are
required. To use the requested `firebirdgcs.vercel.app` address,
add it under the Vercel project's **Settings → Domains** after deploying (the
domain must be available to the Vercel account). The local Vercel CLI is not
installed in this workspace, so deployment and domain assignment still need
to be completed from an authenticated Vercel account.

To preview it locally, from this repository root run:

```bash
npm run build
npm run preview
```

Then open `http://localhost:4173` in your browser. `Ctrl-C` stops the local
server.

Desktop licensing and packaging: see [../LICENSING-GUIDE.md](../LICENSING-GUIDE.md) and [../packaging/README.md](../packaging/README.md).

**This is the main GCS UI.** Start it with `./start_gcs.sh` from the repo root
(or install it as a service on the ground Radxa, see *Run it as a service*).
It works **with no internet**: the map, place names, terrain and obstacles come
from this server's offline map store (see *Offline maps*). The older desktop UI
(`strike_backend`, port 8000) still exists.

A touch-first strike ground station for an iPad / Android tablet (it works the
same in a desktop browser), on its **own port (8081)** in its **own process**. It is complete on its own: it runs its own
copy of the strike backend (`strike_backend/app` — the same planner, straight
planner, run launcher, strike script, mock dive and aircraft-agent routes), its
own SQLite database and its own MAVLink telemetry listener.

```
iPad (Chrome) ──Wi-Fi──► tablet server :8081 ──► MAVProxy :14553 (telemetry)
                         ├─ backend copy          strike script ──► :14551
                         └─ ~/.strike_tablet (db, run logs)

Desktop browser ───────► strike backend :8000 ──► MAVProxy :14552 (telemetry)
                         └─ ~/.strike_backend
```

Neither server needs the other: start, stop or restart either one at any time.
They meet in exactly one place, `strike_core/fc_claim.py`: while one of them is
flying a strike or a mock dive, the other refuses to start one ("a strike run is
active from another station (port 8000); abort it there first").

---

## Run it

From the **repo root** (`dive_guidance/`):

```bash
./start_gcs.sh
```

(the same as `./tablet_ui/run.sh`)

or `python -m uvicorn tablet_ui.server:app --host 0.0.0.0 --port 8081 --workers 1`.

On the tablet (same Wi-Fi), open Chrome at `http://<mac-ip>:8081` (the script
prints the address; `ipconfig getifaddr en0` shows it). For a full-screen app
feel: Chrome menu → *Add to Home screen*. If the tablet cannot connect, allow
Python in *System Settings → Network → Firewall → Options*.

MAVProxy needs one output per listener, for example
`mavproxy.py --master=tcp:127.0.0.1:5760 --out=udp:127.0.0.1:14550 --out=udp:127.0.0.1:14551 --out=udp:127.0.0.1:14552 --out=udp:127.0.0.1:14553`
(14551 strike script, 14552 desktop backend, 14553 tablet).

| Environment variable   | Default                         | Meaning                                  |
|------------------------|---------------------------------|------------------------------------------|
| `TABLET_MAVLINK_CONN`  | `udpin:127.0.0.1:14553`         | telemetry listener                       |
| `TABLET_DATA_DIR`      | `~/.strike_tablet`              | database + run logs                      |
| `TABLET_INTERPRETER`   | `~/miniconda3/envs/gcs_env/bin/python` | python that runs the strike script |
| `TABLET_PORT`          | `8081`                          | port (run.sh) and name in refusals       |
| `TABLET_AIRCRAFT_URL`  | (none)                          | on-board strike agent, if any            |
| `STRIKE_FC_CLAIM_FILE` | `~/.strike_fc_claim.json`       | claim shared with the desktop backend    |
| `TABLET_OFFLINE_DIR`   | `<TABLET_DATA_DIR>/offline`     | offline map store                        |
| `TABLET_MAP_SOURCES`   | (none)                          | extra map folders, read in place (`:`-separated) |
| `TABLET_MAP_MODE`      | last set in the panel (`auto`)  | `auto` or `offline` (never use the internet) |

Requirements: `tablet_ui/requirements.txt` (the backend's, plus pymavlink,
Pillow, and rasterio / numpy / python-multipart for DEM files and uploads).

### Run it as a service (ground Radxa)

```bash
sudo ./tablet_ui/deploy/install.sh
```

creates `tablet_ui/.venv`, installs `strike-tablet.service` and starts it on
port 8081 at every boot. Settings (telemetry port, map mode, a map folder on a
USB drive) are the commented `Environment=` lines in
`/etc/systemd/system/strike-tablet.service`.

---

## Using it

1. **Place the target:** tap the map, or type its latitude, longitude and altitude
   in the Target panel (works with or without a map). Once a target
   exists, a map tap asks *"Move target here"* first.
2. **Choose the heading.** It starts as **straight in** from the aircraft, planned
   by the backend's straight planner (`/plan/straight`): the heading follows the
   aircraft, so aircraft, A, G and the carrot lie on one line. Change the heading
   (steppers, or drag **G** around the ring on the map) and the app never picks
   another one for you. *Straight in* goes back.
3. **Entry altitude and dive angle** are then set from the terrain for that
   heading (see below) and kept up to date. The small text under each value says
   what it is based on. Set either by hand (stepper, drag **G** in or out on the
   map, or **drag the orange dive line in the elevation profile**) and it stays
   yours (*set by you · tap for auto* hands it back to the terrain). A new
   heading or target starts from the terrain again.
   **Entry altitude wheel:** once a target exists, an iPad-style picker appears on
   the right, above the elevation profile. It opens on the altitude the terrain
   suggests and turns to the new suggestion whenever it changes. Swipe it (or
   drag with the mouse, use the mouse wheel, tap a row, or the arrow / PageUp /
   PageDown keys) to set the altitude yourself, 5 m per row, lowest at the top
   (swipe up = higher); *Auto* hands it back to the terrain. Red rows are below
   the minimum the profile needs to clear the ground. It stays in step with the
   Entry altitude stepper in the side panel.
4. **Run-in plan.** Drag a green point to edit the route (`/plan/recompute`);
   edited points are flown as shown, otherwise the script plans its own run-in
   from where the aircraft is after take-off.
5. The **elevation profile** (bottom sheet) shows the ground and obstacles under
   the whole flight path with the safety margin. Grab the handle on the orange
   dive line and move it: the line through the target sets the dive angle (10 to
   80°), the map ring follows live, the route is re-planned when you let go.
   *Refresh* reloads terrain and obstacles.
6. **Hold to start strike** (1.5 s) launches the strike script. **Abort strike**
   replaces it while it runs.
7. **Missions** (save / load / deploy / delete, in this server's database —
   the same named plans and calls as the desktop Plan Editor). **Confirm
   mission** saves the mission there automatically (as `Mission-<date>-<time>`,
   with the run-in exactly as shown); confirming it again unchanged does not
   save a copy. **Load** puts the saved target, strike values and route back on
   the map; **Deploy** sends it to the aircraft Radxa (it arrives disarmed) and
   is only enabled while the Aircraft mission panel shows the Radxa connected.
   **Run history** (status, result, log; *Clear* removes finished runs from the
   list, the log and CSV files stay on disk) are further down the sidebar.
8. **Aircraft mission** is immediately below Run history. Set the aircraft
   Radxa's agent URL (`http://<aircraft-radxa-ip>:8100`) in the panel if it is
   not already configured. In Missions, tap **Deploy** on a saved mission to
   load it onto that aircraft. The panel reports connection, plan/run, code
   version and readiness; it also shows the RC consent/recycle log while a
   mission is active. **Arm** and **Start** each require confirmation;
   **Abort** is immediate. The available controls follow the agent's mission
   state, and failed requests are shown as errors.

**No current mission after a server start.** The page remembers its target across
a reload, but only within one server run: the saved mission carries the server's
build id. After the server restarts, a page opened later starts empty, and a page
that stayed open reloads itself and starts empty. Saved *missions* are in the
database and are not affected.

A loaded mission restores the target and strike settings (as values you set); the
route is re-planned from where the aircraft is now. Edited run-in points are
saved as they are.

Settings (top of the panel): MAVLink connection used by the strike script, turn
radius, safety margin, "aircraft already airborne" (sends `--no-takeoff`; the
start button stays disabled while the aircraft is disarmed).

### Mission dock (top right of the map)

Appears once a target exists. **Confirm mission** locks it: target, heading, entry
altitude, dive angle, route and turn radius / margin cannot change (the panels dim,
map drags, the profile line and the wheel are inert, no re-planning) until you tap
**Confirmed** again to unlock. **Clear all** clears the mission (same as the Target
panel's Clear, and it also unlocks). **Hold to strike** is the same 1.5 s hold button
as in the Strike run panel (same actions, same disabled reasons).

### Wheel layout on different screens

The wheel sits at the right edge, directly above the elevation profile, and
follows the profile as it opens, closes or resizes. It uses the room that is
left: five rows on tablets and desktops, three rows (and no title) when the
screen is short, and it is hidden only when not even that fits (a short phone in
landscape with the profile open). It then appears as soon as the profile is
collapsed, and the Entry altitude stepper in the side panel works the whole
time. On a narrow phone the side panel covers it; close the panel to see it.

## Offline maps

The whole ground station runs with no internet. Nothing in the page is loaded
from the internet (map library, chart library and fonts are local), and the
map tiles, terrain and obstacles all come from this server
(`tablet_ui/offline_maps.py`):

| Layer      | What                                           | Stored as |
|------------|------------------------------------------------|-----------|
| imagery    | satellite imagery (Esri World Imagery)         | `offline/imagery/{z}/{x}/{y}.jpg` |
| labels     | place names and borders over the imagery       | `offline/labels/{z}/{x}/{y}.png` |
| elevation  | terrain heights, "terrarium" tiles (AWS open data) | `offline/elevation/{z}_{x}_{y}.png` |
| elevation from your DEMs | converted GeoTIFFs, preferred where they cover | `offline/dem_tiles/`, originals in `offline/dem/` |
| obstacles  | OpenStreetMap buildings, towers, power lines   | `offline/obstacles/<area>.json` |

The panel shows at a glance what is on the ground station (**Satellite map**,
**Terrain**, **Obstacles**: a green tick when there is some) and has two
buttons:

**Download an area** (needs internet once). A card opens beside the map:

1. *Choose the area*: tap the map at two opposite corners (yellow **1** and
   **2**). Drag a corner to adjust it, or tap again to move the nearer corner.
   You can also type each corner's latitude and longitude (pasting
   `23.2265, 77.4205` into one box fills both), or press *Use visible map*.
   The card shows the area's size in km and its corner coordinates.
2. *What to download*: a name, the map detail (zoom 14–18), the terrain detail
   (~10 m by default), place names and obstacles. The size and tile count
   appear before you start; an area over 200,000 tiles is refused.

While the card is open, map taps set corners (they never move the target), and
the mission dock, the altitude wheel and the profile are hidden. Terrain is
downloaded **5 km beyond** the area, because the run-in and the entry-altitude
suggestion reach outside it. The download runs on the server: the map keeps
working, and the panel shows progress (*Cancel* keeps what has arrived;
downloading the same area again fills the gaps).

**Everything runs in the background, side by side.** Downloads and files have
separate slots: while an area downloads you can import a map pack or add a DEM
(each shows its own progress bar and *Cancel*). Starting another download
while one runs puts it in line ("Waiting: …"); it starts by itself when the
current one ends (*Cancel all* also empties the line). Adding a DEM that is
already there (same area and detail) is refused rather than copied twice.

**"Map data not yet available".** Where Esri has no imagery at a zoom level
(often past zoom 17–18 outside towns) its tile service used to answer with a
grey picture saying so, and it was stored like imagery. Tiles are now asked
for with `blankTile=false`, so such places come back as "none" and the map
shows the nearest real imagery enlarged instead. Placeholder tiles already on
disk are deleted when the server starts, and any inside a map pack or
`.mbtiles` file are skipped. A page left open since before the fix may keep
showing one from the browser cache for up to 10 minutes; reload it.

**Add maps from files**: the same choices as the Terrain Route Planner's
*Offline data* panel:

* **Map pack**: a Route Planner offline map pack folder (for example
  *Thar Offline Maps*, with `README.txt` and an `offline` folder). Type its
  location, or press *Browse…* in a browser on the ground station itself. The
  pack folder, its `offline` folder, or a pendrive with one pack on it are all
  accepted. The imagery is checked first: a file that is missing or was cut
  short (a full pendrive) is refused, naming the file, and nothing is copied.
  Then the pack is copied to `offline/packs/<name>/` (instant on the same Mac
  disk) and used from there, so the pendrive can be removed. DEM files inside
  the pack are added too.
* **Elevation file (DEM)**: a GeoTIFF (`.tif` / `.tiff`) in any projection,
  either chosen from the device you are using (it is uploaded, with progress)
  or typed / browsed as a file on the ground station (copied in; the original
  is left alone). It is converted into terrain tiles from zoom 10 to at least
  14 (`offline/dem_tiles/`), and wherever it covers the ground it is used
  instead of the downloaded heights. Its edge blends into the downloaded
  terrain where there is some; beyond that the page uses the next coarser
  terrain it has. An `.mbtiles` imagery file can be added the same way.
* **Use a map folder without copying it**: reads a Route Planner
  `data/offline` folder or pack in place (for very large packs on a disk that
  stays plugged in). Same as `TABLET_MAP_SOURCES`.

The lists below the buttons show the downloaded areas and map packs (*Show*
flies there; *Delete* removes an area's tiles, except those another area still
needs, or the station's copy of a pack; a folder read in place is only
*Removed* from the list) and the elevation files (*Delete* removes its terrain
tiles; other DEMs that overlap it are drawn again). *Show map coverage*
outlines them on the map: green areas (amber when incomplete), cyan map packs,
purple DEM files. *Storage* shows the disk use and free space and can clear
the tiles kept while browsing online.

**Use internet when available** (on by default, the `auto` mode): a tile not
on disk is fetched once and kept, so ground seen online works offline later.
When the internet drops, the server stops asking for 30 s at a time and uses
what is on disk. Switched off (`offline`), the server never opens a network
connection, and *Download* is disabled. The pill at the top says *Maps
online* / *Maps offline*.

Where the imagery for a zoom level is missing, the nearest shallower tile is
enlarged, so the map zooms in everywhere. Where **terrain** is missing, the
next coarser terrain on disk is used (down to ~120 m); where there is none at
all the profile says *No terrain data for this area on the ground station*,
and entry altitude / dive angle fall back to defaults (150 m above the target,
35°), so check clearance yourself. Clearance is never computed from guessed
ground.

Obstacles: online, the server asks the public Overpass mirrors; with no
internet (or when they fail) it answers from the obstacles downloaded with the
areas, and the profile footer says *OpenStreetMap, downloaded*. With neither,
the profile is terrain only ("obstacle data unavailable — terrain only").

Telemetry, the run-in plan, missions, history and starting a strike never
needed the internet: they only need this server and the aircraft. The target
can always be typed in the Target panel.

Server routes (all under `/tablet/maps`): `GET status`, `GET usage`,
`POST mode`, `POST estimate`, `POST|GET|DELETE download` (the one map job at a
time: download, DEM, import), `DELETE areas/{id}`, `DELETE cache`,
`POST|DELETE sources`, `POST upload` (multipart `.tif` / `.mbtiles`),
`POST dem` (a path), `DELETE dem/{id}`, `POST import` (a pack path),
`POST choose` (the station's own folder / file window; refused unless the
browser is on that computer), `GET tile/{imagery|labels|elevation}/{z}/{x}/{y}`.

---

## How entry altitude and dive angle are chosen

For the heading **you** chose:

1. Terrain is sampled along the strike axis (target → G → A) and along the run-in
   from the aircraft to A, widened by one turn radius on each side.
2. **Entry altitude = highest ground on that route + 100 m**, and never less than
   100 m above the target.
3. **Dive angle** = the gentlest angle (preferring 35°) whose dive line clears the
   ground under it by the safety margin.

G and A move with the dive angle and entry altitude, so the two are solved
together (a few passes). A value you set by hand is held fixed and the other one
is solved around it. There is always an answer when terrain is available; if the
dive has to be steep the hint says so. Only one heading is evaluated, so this
takes about a second the first time and 0.1 s after that.

## Terrain speed

Terrain comes from terrarium tiles served by this server (see *Offline maps*):
~10 m (zoom 14) for the profile, ~19 m (zoom 13) for the wide suggestion
sweep, each sampled bilinearly. A tile is fetched from the server once and
decoded into memory (at most 96 tiles); every later profile refresh, G drag or
suggestion in that area is answered from memory. The area around the aircraft
is loaded as soon as its position arrives.

---

## Engineering notes

**No stale code.** `Cache-Control: no-store` on the page and every asset, and
asset URLs carry a build id that changes on every server start. No service
worker. Only small operator inputs live in `localStorage`.

**No memory leaks.** One telemetry WebSocket with back-off reconnects; telemetry
pushed to the UI at most 10×/s; map graphics created once and mutated; capped
trails; one Chart.js instance; every request has a timeout and is dropped when
superseded; bounded caches (at most four terrain samplers).

**Obstacles** (OpenStreetMap / Overpass) are fetched by the tablet server
(`POST /tablet/overpass`), which tries each mirror and always answers 200, so a
down mirror never shows as a browser error; with no internet it answers from
the downloaded areas. The page backs off 1 → 15 min.

**Heights** are "above home", the strike script's frame: home ground = terrain
at the spot the aircraft sat on the ground (GPS altitude, or the ground under
the aircraft, if the page opens mid-flight). The profile footer says which.

## Layout

```
tablet_ui/
├── server.py            FastAPI: static (no-cache) + its own backend copy
├── offline_maps.py      offline map store: tiles, map folders, area downloads
├── map_import.py        DEM GeoTIFF → terrain tiles, map pack import, folder window
├── run.sh               launcher (prints the tablet URL); ../start_gcs.sh calls it
├── deploy/              systemd unit + install.sh (ground Radxa)
├── requirements.txt
├── tests/               pytest (server routes) + node:test (UI logic)
├── tools/sim_flight.py  simulated strike flight (POST /api/telemetry)
└── static/
    ├── index.html, css/app.css, img/icon.svg
    ├── vendor/chartjs/  Chart.js (local, works offline)
    ├── vendor/leaflet/  Leaflet 1.9.4 (local map library, works offline)
    └── js/
        ├── app.js       bootstrap + actions
        ├── config.js    defaults (strike run = desktop form defaults)
        ├── core/        pure logic: geo, store, strike geometry, clearance
        │                analysis, suggestion engine, wheel range + layout
        ├── services/    api, telemetry socket, terrain/obstacles, plan service
        ├── map/         Leaflet map, strike ring, plan points
        └── ui/          sidebar, profile sheet (dive-line drag), entry altitude
                         wheel, offline maps panel, toasts
```

## Tests

```bash
python -m pytest tablet_ui/tests        # the tablet server's own routes + offline maps
node --test tablet_ui/tests/*.test.mjs  # aircraft panel, planner rules and wheel behavior (Node 22.7+)
node --test tablet_ui/tests/suggest.test.mjs   # entry altitude / dive angle rules (Node 22.7+)
node --test tablet_ui/tests/wheel.test.mjs     # entry altitude wheel range, snapping, layout
python -m pytest strike_backend/tests/test_aircraft_proxy.py  # aircraft mission API, using a fake agent
```

## Testing without an aircraft

Run a tablet server whose MAVLink listener points at an unused port, then feed
it simulated telemetry:

```bash
TABLET_MAVLINK_CONN=udpin:127.0.0.1:14599 TABLET_DATA_DIR=/tmp/tablet_sim \
  python -m uvicorn tablet_ui.server:app --port 8082
python -m tablet_ui.tools.sim_flight --backend http://127.0.0.1:8082 \
  --home 23.2140,77.4140 --target 23.2265,77.4205,0 --heading 65 --dive 35 --entry 160 --align 300
```

Starting a strike against a test server launches the real strike script; point
*Settings → MAVLink connection* at an unused port so it can't reach SITL.
