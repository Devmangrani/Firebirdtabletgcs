// Terrain + obstacle data.
//
// Ground: terrain-height tiles ("terrarium" PNGs) served by this tablet server
// from its offline map store (tablet_ui/offline_maps.py). They are on disk for
// every downloaded area; with internet in "auto" mode the server fetches a
// missing tile once and keeps it. No internet is ever needed for an area that
// has been downloaded.
// Obstacles: OpenStreetMap via Overpass (buildings, towers, masts, pylons,
// power lines) in a corridor around a polyline, through the tablet server. With
// no internet the server answers from the obstacles downloaded with an offline
// area. Failures trip a CIRCUIT BREAKER: after a failed round (or HTTP 429) no
// request is made until a back-off expires (1 → 2 → 4 … 15 min).

import { enu } from '../core/geo.js';
import { DEMO_MODE } from '../config.js';

const TILE = 256;
const ELEV_URL = (z, x, y) => `/tablet/maps/tile/elevation/${z}/${x}/${y}`;
const MIN_ZOOM = 10;        // coarsest terrain zoom tried (~120 m pixels)
const TILE_CACHE = 96;      // decoded tiles kept in memory (256 KB each)

const HEIGHT_DEFAULTS = {
    building: 7, 'building:apartments': 18, 'building:commercial': 12, 'building:office': 15,
    'building:retail': 9, 'building:industrial': 10, 'building:warehouse': 10, 'building:hospital': 15,
    'building:hotel': 18, 'building:church': 15, 'building:mosque': 15, 'building:temple': 12,
    'building:school': 10, 'building:hangar': 12, 'building:garage': 3, 'building:shed': 3,
    'man_made:tower': 30, 'man_made:communications_tower': 60, 'man_made:mast': 30,
    'man_made:chimney': 40, 'man_made:water_tower': 25, 'man_made:silo': 20,
    'power:tower': 30, 'power:pole': 10, 'power:line': 25, 'power:minor_line': 9,
};

/** Bounded LRU map. */
class Lru {
    constructor(cap) { this.cap = cap; this.map = new Map(); }
    get(k) {
        if (!this.map.has(k)) return undefined;
        const v = this.map.get(k);
        this.map.delete(k);
        this.map.set(k, v);
        return v;
    }
    set(k, v) {
        this.map.delete(k);
        this.map.set(k, v);
        while (this.map.size > this.cap) this.map.delete(this.map.keys().next().value);
    }
}

export class TerrainService {
    constructor() {
        this._tiles = new Lru(TILE_CACHE);   // "z/x/y" -> Float32Array | null (none on the server)
        this._tileLoads = new Map();         // in-flight tile loads, deduplicated
        this._terrainCache = new Lru(60);
        this._obstacleCache = new Lru(30);
        this._blockedUntil = 0;
        this._backoffMs = 60000;
        this.lastObstacleSource = null;      // 'online' | 'offline'
    }

    /** Is the obstacle source cooling down after failures? (ms left, 0 = no) */
    obstacleCooldown() {
        return Math.max(0, this._blockedUntil - Date.now());
    }

    /** Forget the obstacle back-off and the missing-tile memory, so the next
     *  profile asks again (Refresh, or after a download). */
    retryObstacles() {
        this._blockedUntil = 0;
        this._backoffMs = 60000;
        this.forgetMissing();
    }

    /** Tiles the server did not have may exist now (a download finished). */
    forgetMissing() {
        [...this._tiles.map.entries()].forEach(([k, v]) => { if (v === null) this._tiles.map.delete(k); });
        this._terrainCache = new Lru(60);
    }

    /** Terrain zoom for a resolution in metres (z14 ≈ 9.5 m pixels at the equator). */
    static _zoomFor(res) {
        if (res <= 12) return 14;
        if (res <= 24) return 13;
        if (res <= 48) return 12;
        return 11;
    }

    /** One decoded terrarium tile (metres, row-major 256×256), or null when the server has none. */
    _tile(z, x, y) {
        const key = `${z}/${x}/${y}`;
        const hit = this._tiles.get(key);
        if (hit !== undefined) return Promise.resolve(hit);
        if (this._tileLoads.has(key)) return this._tileLoads.get(key);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        const p = fetch(ELEV_URL(z, x, y), { signal: ctrl.signal })
            .then(async (resp) => {
                if (resp.status === 404) return null;
                if (!resp.ok) throw new Error(`terrain tile HTTP ${resp.status}`);
                return TerrainService._decode(await resp.blob());
            })
            .then((arr) => { this._tiles.set(key, arr); return arr; })
            .finally(() => { clearTimeout(timer); this._tileLoads.delete(key); });
        this._tileLoads.set(key, p);
        return p;
    }

    static async _decode(blob) {
        const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(TILE, TILE) : Object.assign(document.createElement('canvas'), { width: TILE, height: TILE });
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0, TILE, TILE);
        if (bmp.close) bmp.close();
        const px = ctx.getImageData(0, 0, TILE, TILE).data;
        const out = new Float32Array(TILE * TILE);
        for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
        return out;
    }

    /** World pixel coordinates of a point at zoom z. */
    static _world(lat, lon, z) {
        const n = TILE * 2 ** z;
        const r = Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180;
        return { gx: (lon + 180) / 360 * n, gy: (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n };
    }

    /** Bilinear sample inside one tile (pixel centres; clamped at the tile edge). */
    static _sample(arr, fx, fy) {
        const x = Math.min(TILE - 1, Math.max(0, fx - 0.5));
        const y = Math.min(TILE - 1, Math.max(0, fy - 0.5));
        const x0 = Math.floor(x);
        const y0 = Math.floor(y);
        const x1 = Math.min(TILE - 1, x0 + 1);
        const y1 = Math.min(TILE - 1, y0 + 1);
        const tx = x - x0;
        const ty = y - y0;
        const a = arr[y0 * TILE + x0];
        const b = arr[y0 * TILE + x1];
        const c = arr[y1 * TILE + x0];
        const d = arr[y1 * TILE + x1];
        // -32768 = "no ground here" (the edge of an added DEM): ask a coarser tile.
        if (a <= -12000 || b <= -12000 || c <= -12000 || d <= -12000) return NaN;
        return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    }

    /**
     * Ground elevation (m AMSL) for each {lat, lon}.
     * opts.res: wanted resolution in m (10 = profile accuracy, 19 = wide
     * sweeps). Where that detail is not on the ground station, the next
     * coarser terrain is used. Throws when a point has no terrain at all
     * (not downloaded, and no internet): clearance must never be guessed.
     */
    async elevations(points, { res = 10 } = {}) {
        if (DEMO_MODE) return points.map(p => 420 + 95 * Math.sin(p.lat * 7.1) + 65 * Math.cos(p.lon * 6.2) + 18 * Math.sin((p.lat + p.lon) * 24));
        if (!points.length) return [];
        const key = points.length <= 400 ? `${res}|` + points.map(p => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join(';') : null;
        const hit = key && this._terrainCache.get(key);
        if (hit) return hit;

        const out = new Array(points.length).fill(NaN);
        let todo = points.map((_, i) => i);
        for (let z = TerrainService._zoomFor(res); z >= MIN_ZOOM && todo.length; z--) {
            const byTile = new Map();
            todo.forEach((i) => {
                const w = TerrainService._world(points[i].lat, points[i].lon, z);
                const tx = Math.floor(w.gx / TILE);
                const ty = Math.floor(w.gy / TILE);
                const k = `${tx}/${ty}`;
                if (!byTile.has(k)) byTile.set(k, { tx, ty, items: [] });
                byTile.get(k).items.push({ i, fx: w.gx - tx * TILE, fy: w.gy - ty * TILE });
            });
            const groups = [...byTile.values()];
            const tiles = await this._mapLimited(groups, 6, g => this._tile(z, g.tx, g.ty).catch(() => null));
            const next = [];
            groups.forEach((g, gi) => {
                const arr = tiles[gi];
                g.items.forEach((it) => {
                    const v = arr ? TerrainService._sample(arr, it.fx, it.fy) : NaN;
                    if (Number.isFinite(v)) out[it.i] = v;
                    else next.push(it.i);
                });
            });
            todo = next;
        }
        if (todo.length) {
            const err = new Error('No terrain data for this area on the ground station. Download it in Offline maps (needs internet once), or add a map folder.');
            err.code = 'no_terrain';
            throw err;
        }
        if (key) this._terrainCache.set(key, out);
        return out;
    }

    async _mapLimited(items, limit, fn) {
        const out = new Array(items.length);
        let next = 0;
        const worker = async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await fn(items[i]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
        return out;
    }

    /**
     * Start loading the terrain around a point before it is needed: the
     * coarse tiles the suggestion sweep uses (±3.5 km).
     */
    prefetch(lat, lon) {
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const dLat = 3500 / 110574;
        const dLon = 3500 / (111320 * Math.cos(lat * Math.PI / 180));
        const pts = [];
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) pts.push({ lat: lat + i * dLat, lon: lon + j * dLon });
        this.elevations(pts, { res: 19 }).catch(() => {});
    }

    async elevation(lat, lon) {
        return (await this.elevations([{ lat, lon }]))[0];
    }

    // ------------------------------------------------------------ obstacles

    static _height(tags, key) {
        const parse = (raw) => {
            if (raw === undefined) return null;
            const s = String(raw).toLowerCase();
            const v = parseFloat(s.replace(',', '.'));
            if (!Number.isFinite(v) || v <= 0) return null;
            return s.includes("'") || s.includes('ft') ? v * 0.3048 : v;
        };
        const h = parse(tags.height) || parse(tags['building:height']);
        if (h) return { height: h, estimated: false };
        const lv = parseFloat(tags['building:levels']);
        if (Number.isFinite(lv) && lv > 0) return { height: (lv + (parseFloat(tags['roof:levels']) || 0)) * 3.2 + 1, estimated: true };
        return { height: HEIGHT_DEFAULTS[key] || HEIGHT_DEFAULTS.building, estimated: true };
    }

    static _classify(tags) {
        if (tags.power === 'line' || tags.power === 'minor_line') return { kind: 'power_line', key: `power:${tags.power}`, label: 'Power line' };
        if (tags.power === 'tower' || tags.power === 'pole') return { kind: 'tower', key: `power:${tags.power}`, label: 'Power pylon' };
        if (tags.man_made) return { kind: 'tower', key: `man_made:${tags.man_made}`, label: tags.man_made.replace(/_/g, ' ') };
        const b = tags.building && tags.building !== 'yes' ? tags.building : null;
        return { kind: 'building', key: b && HEIGHT_DEFAULTS[`building:${b}`] ? `building:${b}` : 'building', label: b ? `Building (${b})` : 'Building' };
    }

    /** Overpass query through the tablet server (it tries every mirror). */
    async _overpass(query, signal, path) {
        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), 60000);
        try {
            const resp = await fetch('/tablet/overpass', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query, path: path || [] }),
                signal: ctrl.signal,
                cache: 'no-store',
            });
            const out = resp.ok ? await resp.json() : { ok: false, error: `HTTP ${resp.status}` };
            if (out.ok) {
                this.lastObstacleSource = out.source || 'online';
                return out.data;
            }
            const err = new Error(out.error || 'Overpass unavailable');
            if (out.retry_ms) err.retryMs = out.retry_ms;
            throw err;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    /**
     * Obstacles near a [{lat, lon}] polyline. Returns { obstacles, status }
     * where status is 'ok' | 'cooldown' | 'unavailable' | 'too_long'. Never
     * throws (except when the caller aborts).
     *   obstacle: { kind, label, height, estimated, from, to } (along-track m)
     */
    async obstacles(path, { corridor = 35, pointCorridor = 60, signal } = {}) {
        if (DEMO_MODE) return { obstacles: [], status: 'ok', source: 'demo' };
        const pts = path.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
        if (pts.length < 2) return { obstacles: [], status: 'ok' };
        const e = enu(pts[0].lat, pts[0].lon);
        const legs = [];
        let total = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const a = e.toXY(pts[i].lat, pts[i].lon);
            const b = e.toXY(pts[i + 1].lat, pts[i + 1].lon);
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            if (len < 1) continue;
            legs.push({ a, ux: (b.x - a.x) / len, uy: (b.y - a.y) / len, len, offset: total });
            total += len;
        }
        if (total > 30000) return { obstacles: [], status: 'too_long' };

        const key = pts.map(p => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`).join('>');
        const hit = this._obstacleCache.get(key);
        if (hit) return { obstacles: hit.list, status: 'ok', source: hit.source };
        if (this.obstacleCooldown() > 0) return { obstacles: [], status: 'cooldown' };

        const line = pts.map(p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join(',');
        const q = `[out:json][timeout:25];(
way["building"](around:${corridor},${line});
way["man_made"~"^(tower|chimney|water_tower|silo|mast|communications_tower)$"](around:${corridor},${line});
node["man_made"~"^(tower|mast|chimney|communications_tower|water_tower)$"](around:${pointCorridor},${line});
node["power"="tower"](around:${pointCorridor},${line});
way["power"~"^(line|minor_line)$"](around:${corridor},${line});
);out tags geom;`;

        let json;
        try {
            json = await this._overpass(q, signal, pts.map(p => [p.lat, p.lon]));
            this._backoffMs = 60000;
        } catch (err) {
            if (signal && signal.aborted) throw err;
            const wait = err.retryMs || this._backoffMs;
            this._blockedUntil = Date.now() + wait;
            this._backoffMs = Math.min(this._backoffMs * 2, 15 * 60000);
            return { obstacles: [], status: 'unavailable' };
        }

        const proj = (leg, q2) => {
            const dx = q2.x - leg.a.x;
            const dy = q2.y - leg.a.y;
            return { along: dx * leg.ux + dy * leg.uy, cross: dx * leg.uy - dy * leg.ux };
        };
        const out = [];
        for (const el of json.elements || []) {
            const tags = el.tags || {};
            const { kind, key: hk, label } = TerrainService._classify(tags);
            const { height, estimated } = TerrainService._height(tags, hk);
            const geom = (el.geometry || []).map(g => e.toXY(g.lat, g.lon));
            if (el.type === 'node' || (kind === 'tower' && geom.length < 3)) {
                const q2 = e.toXY(el.lat ?? el.geometry[0].lat, el.lon ?? el.geometry[0].lon);
                let best = null;
                legs.forEach((leg) => {
                    const p = proj(leg, q2);
                    if (p.along < -4 || p.along > leg.len + 4 || Math.abs(p.cross) > pointCorridor) return;
                    if (!best || Math.abs(p.cross) < Math.abs(best.cross)) best = { d: leg.offset + p.along, cross: p.cross };
                });
                if (best) out.push({ kind: 'tower', label, height, estimated, from: Math.max(0, best.d - 4), to: Math.min(total, best.d + 4) });
                continue;
            }
            if (geom.length < 2) continue;
            if (kind === 'power_line') {
                legs.forEach((leg) => {
                    for (let i = 0; i < geom.length - 1; i++) {
                        const p0 = proj(leg, geom[i]);
                        const p1 = proj(leg, geom[i + 1]);
                        if ((p0.cross <= 0 && p1.cross >= 0) || (p0.cross >= 0 && p1.cross <= 0)) {
                            const t = p0.cross === p1.cross ? 0 : p0.cross / (p0.cross - p1.cross);
                            const hitD = p0.along + (p1.along - p0.along) * t;
                            if (hitD >= 0 && hitD <= leg.len) {
                                const d = leg.offset + hitD;
                                out.push({ kind, label, height, estimated, from: Math.max(0, d - 3), to: Math.min(total, d + 3) });
                            }
                        }
                    }
                });
                continue;
            }
            let best = null;
            legs.forEach((leg) => {
                const pr = geom.map(g => proj(leg, g));
                const cs = pr.map(p => p.cross);
                const minC = Math.min(...cs);
                const maxC = Math.max(...cs);
                const near = minC <= 0 && maxC >= 0 ? 0 : Math.min(Math.abs(minC), Math.abs(maxC));
                if (near > corridor) return;
                const as = pr.map(p => p.along);
                const from = Math.max(0, Math.min(...as));
                const to = Math.min(leg.len, Math.max(...as));
                if (to <= 0 || from >= leg.len || to - from < 0.5) return;
                if (!best || near < best.near) best = { near, from: leg.offset + from, to: leg.offset + to };
            });
            if (best) out.push({ kind, label, height, estimated, from: best.from, to: best.to });
        }
        out.sort((a, b) => a.from - b.from);
        const source = this.lastObstacleSource;
        this._obstacleCache.set(key, { list: out, source });
        return { obstacles: out, status: 'ok', source };
    }
}

export const terrain = new TerrainService();
