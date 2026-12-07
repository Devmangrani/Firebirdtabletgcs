"""Simulated strike flight for testing the tablet UI (no aircraft, no SITL).

Posts flat telemetry to a strike backend's POST /api/telemetry at 5 Hz:

  1. sits on the ground at HOME (so the UI captures the take-off point),
  2. takes off and climbs ALONG the route towards A (no circling),
  3. flies the align leg A -> G at entry altitude,
  4. dives from G into the target at the dive angle, then pulls up and loiters.

Use a backend whose MAVLink link points nowhere, so SITL cannot interfere:

    python -m tablet_ui.tools.sim_flight --backend http://127.0.0.1:8082 \\
        --home 23.2140,77.4140 --target 23.2265,77.4205,0 \\
        --heading 65 --dive 35 --entry 160 --align 300
"""
from __future__ import annotations

import argparse
import math
import time

import httpx

R = 6371000.0


def dest(lat, lon, brg_deg, dist):
    p1, l1, b, d = math.radians(lat), math.radians(lon), math.radians(brg_deg), dist / R
    p2 = math.asin(math.sin(p1) * math.cos(d) + math.cos(p1) * math.sin(d) * math.cos(b))
    l2 = l1 + math.atan2(math.sin(b) * math.sin(d) * math.cos(p1), math.cos(d) - math.sin(p1) * math.sin(p2))
    return math.degrees(p2), math.degrees(l2)


def dist(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.atan2(math.sqrt(h), math.sqrt(1 - h))


def brg(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dl = math.radians(b[1] - a[1])
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--backend", default="http://127.0.0.1:8082")
    ap.add_argument("--home", required=True, help="lat,lon of the take-off point")
    ap.add_argument("--target", required=True, help="lat,lon,alt (alt rel home)")
    ap.add_argument("--heading", type=float, required=True)
    ap.add_argument("--dive", type=float, default=35.0)
    ap.add_argument("--entry", type=float, default=160.0)
    ap.add_argument("--align", type=float, default=300.0)
    ap.add_argument("--speed", type=float, default=22.0, help="cruise ground speed m/s")
    ap.add_argument("--ground-s", type=float, default=6.0, help="seconds parked before take-off")
    ap.add_argument("--rate", type=float, default=5.0)
    a = ap.parse_args()

    home = tuple(float(x) for x in a.home.split(","))
    tlat, tlon, talt = (float(x) for x in a.target.split(","))
    g_dist = (a.entry - talt) / math.tan(math.radians(a.dive))
    back = (a.heading + 180) % 360
    G = dest(tlat, tlon, back, g_dist)
    A = dest(tlat, tlon, back, g_dist + a.align)
    dt = 1.0 / a.rate
    url = a.backend.rstrip("/") + "/api/telemetry"

    with httpx.Client(timeout=3.0) as http:
        def post(lat, lon, alt, hdg, gs, climb, armed, mode, battery):
            http.post(url, json={
                "latitude": lat, "longitude": lon, "altitude": round(alt, 2), "heading": round(hdg, 1),
                "groundspeed": round(gs, 2), "airspeed": round(gs, 2), "climb": round(climb, 2),
                "pitch": round(math.degrees(math.atan2(climb, max(gs, 1))), 1), "roll": 0.0, "yaw": hdg,
                "armed": armed, "mode": mode, "battery_remaining": int(battery),
                "voltage": 12.6, "current": 8.0,
            })

        battery = 98.0
        print(f"parked at home {home} for {a.ground_s:.0f}s")
        t_end = time.time() + a.ground_s
        while time.time() < t_end:
            post(home[0], home[1], 0.0, a.heading, 0.0, 0.0, False, "MANUAL", battery)
            time.sleep(dt)

        def leg(p0, p1, alt0, alt1, mode, speed):
            nonlocal battery
            L = dist(p0, p1)
            h = brg(p0, p1)
            n = max(1, int(L / (speed * dt)))
            for i in range(1, n + 1):
                f = i / n
                lat = p0[0] + (p1[0] - p0[0]) * f
                lon = p0[1] + (p1[1] - p0[1]) * f
                alt = alt0 + (alt1 - alt0) * f
                climb = (alt1 - alt0) / max(L / speed, dt)
                battery -= 0.004 * (2.5 if climb > 0.5 else 1.0)
                post(lat, lon, alt, h, speed, climb, True, mode, battery)
                time.sleep(dt)

        print("take-off + climb along the route to A")
        leg(home, A, 0.0, a.entry, "AUTO", a.speed)
        print("align leg A -> G")
        leg(A, G, a.entry, a.entry, "AUTO", a.speed)
        print("dive G -> target")
        dive_speed = a.speed * 1.5
        leg(G, (tlat, tlon), a.entry, talt + 2, "GUIDED", dive_speed)
        print("pull-up + loiter")
        out = dest(tlat, tlon, a.heading, 400)
        leg((tlat, tlon), out, talt + 2, talt + 80, "LOITER", a.speed)
        for k in range(int(30 * a.rate)):
            ang = (a.heading + k * 3) % 360
            lat, lon = dest(out[0], out[1], ang, 150)
            post(lat, lon, talt + 80, (ang + 90) % 360, a.speed, 0.0, True, "LOITER", battery)
            time.sleep(dt)
        print("done")


if __name__ == "__main__":
    main()
