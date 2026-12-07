// Geodesy helpers (WGS-84 sphere approximation, metres / degrees).

const R_EARTH = 6371000;
const RAD = Math.PI / 180;

export function distance(lat1, lon1, lat2, lon2) {
    const p1 = lat1 * RAD;
    const p2 = lat2 * RAD;
    const dp = (lat2 - lat1) * RAD;
    const dl = (lon2 - lon1) * RAD;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R_EARTH * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Initial bearing 1 → 2, degrees 0..360 (0 = north). */
export function bearing(lat1, lon1, lat2, lon2) {
    const p1 = lat1 * RAD;
    const p2 = lat2 * RAD;
    const dl = (lon2 - lon1) * RAD;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) / RAD + 360) % 360;
}

/** Point `dist` metres from (lat, lon) along `brg` degrees. */
export function destination(lat, lon, brg, dist) {
    const p1 = lat * RAD;
    const l1 = lon * RAD;
    const b = brg * RAD;
    const d = dist / R_EARTH;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return { lat: p2 / RAD, lon: (((l2 / RAD) + 540) % 360) - 180 };
}

/** Local tangent plane (x = east, y = north, metres) centred on lat0/lon0. */
export function enu(lat0, lon0) {
    const mLat = 110574;
    const mLon = 111320 * Math.cos(lat0 * RAD);
    return {
        toXY: (lat, lon) => ({ x: (lon - lon0) * mLon, y: (lat - lat0) * mLat }),
        toLatLon: (x, y) => ({ lat: lat0 + y / mLat, lon: lon0 + x / mLon }),
    };
}

export function wrap360(d) {
    return ((d % 360) + 360) % 360;
}

/** Smallest signed difference a − b in degrees, −180..180. */
export function angleDiff(a, b) {
    return ((a - b + 540) % 360) - 180;
}

/** Total length of a [{lat, lon}] polyline. */
export function polylineLength(pts) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += distance(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    return L;
}

/**
 * Project a point onto a polyline. Returns { along, cross, seg } with `along`
 * the distance from the polyline start to the closest point and `cross` the
 * distance off it (metres).
 */
export function projectOnPolyline(pts, lat, lon) {
    if (!pts || pts.length < 2) return null;
    const e = enu(lat, lon);
    const xy = pts.map(p => e.toXY(p.lat, p.lon));
    let best = null;
    let offset = 0;
    for (let i = 0; i < xy.length - 1; i++) {
        const a = xy[i];
        const b = xy[i + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy;
        const len = Math.sqrt(len2);
        const t = len2 > 0 ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / len2)) : 0;
        const cross = Math.hypot(a.x + t * dx, a.y + t * dy);
        if (!best || cross < best.cross) best = { along: offset + t * len, cross, seg: i };
        offset += len;
    }
    return best;
}

/** Point `d` metres along a [{lat, lon, ...}] polyline. */
export function pointAlong(pts, d) {
    if (!pts.length) return null;
    let acc = 0;
    for (let i = 0; i < pts.length - 1; i++) {
        const L = distance(pts[i].lat, pts[i].lon, pts[i + 1].lat, pts[i + 1].lon);
        if (acc + L >= d) {
            const f = L > 0 ? (d - acc) / L : 0;
            return {
                lat: pts[i].lat + (pts[i + 1].lat - pts[i].lat) * f,
                lon: pts[i].lon + (pts[i + 1].lon - pts[i].lon) * f,
            };
        }
        acc += L;
    }
    return { lat: pts[pts.length - 1].lat, lon: pts[pts.length - 1].lon };
}
