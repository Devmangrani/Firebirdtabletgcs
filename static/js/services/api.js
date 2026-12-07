// Backend API client. Everything goes to this page's own origin; the tablet
// server proxies it to the strike backend.
import { DEMO_MODE } from '../config.js';
import { destination } from '../core/geo.js';

export class ApiError extends Error {
    constructor(message, status, detail) {
        super(message);
        this.status = status;
        this.detail = detail;
    }
}

/** Turn FastAPI error bodies into one readable sentence. */
function detailMessage(body, status) {
    const d = body && body.detail;
    if (!d) return `Request failed (${status})`;
    if (typeof d === 'string') return d;
    if (d.message) return d.message;
    if (Array.isArray(d)) {
        return d.map(e => `${(e.loc || []).slice(-1)[0] || 'field'}: ${e.msg}`).join('; ');
    }
    return JSON.stringify(d);
}

async function request(method, path, { body, timeout = 15000, signal } = {}) {
    if (DEMO_MODE) return demoRequest(method, path, body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeout);
    const onAbort = () => ctrl.abort(signal.reason);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
        const resp = await fetch(path, {
            method,
            headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: ctrl.signal,
            cache: 'no-store',
        });
        const text = await resp.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        if (!resp.ok) throw new ApiError(detailMessage(json, resp.status), resp.status, json && json.detail);
        return json;
    } catch (err) {
        if (err instanceof ApiError) throw err;
        if (ctrl.signal.aborted && !(signal && signal.aborted)) {
            throw new ApiError('The strike backend did not answer in time', 504);
        }
        throw err;
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

/** GET that returns plain text (run logs). */
async function requestText(path, { timeout = 10000, signal } = {}) {
    if (DEMO_MODE) return 'Demo mode: no backend run log is available.';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
        const resp = await fetch(path, { signal: ctrl.signal, cache: 'no-store' });
        const text = await resp.text();
        if (!resp.ok) {
            let detail = null;
            try { detail = JSON.parse(text); } catch (_) { /* plain text */ }
            throw new ApiError(detailMessage(detail, resp.status), resp.status);
        }
        return text;
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

const enc = encodeURIComponent;

// Browser-only stand-ins. The static showcase never issues requests to the
// tablet server, strike backend, or aircraft agent.
const DEMO_STORE = 'rodella.demo.missions';
const demoRead = () => { try { return JSON.parse(localStorage.getItem(DEMO_STORE) || '[]'); } catch (_) { return []; } };

function segmentRadius(a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const n = dx * dx + dy * dy;
    const t = n ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / n)) : 0;
    return Math.hypot(a.x + t * dx, a.y + t * dy);
}

function routeAroundRadius(start, end, radius, count = 5) {
    const d0 = Math.hypot(start.x, start.y);
    const d1 = Math.hypot(end.x, end.y);
    const direct = () => Array.from({ length: count }, (_, i) => {
        const f = (i + 1) / (count + 1);
        return { x: start.x + (end.x - start.x) * f, y: start.y + (end.y - start.y) * f };
    });
    if (segmentRadius(start, end) >= radius + 40 || d0 <= radius || d1 <= radius) return direct();

    const phi0 = Math.atan2(start.y, start.x);
    const phi1 = Math.atan2(end.y, end.x);
    const build = (r, direction) => {
        const alpha0 = Math.acos(r / d0);
        const alpha1 = Math.acos(r / d1);
        const a0 = phi0 + (direction > 0 ? alpha0 : -alpha0);
        const a1 = phi1 + (direction > 0 ? -alpha1 : alpha1);
        const sweep = direction > 0 ? (a1 - a0 + Math.PI * 2) % (Math.PI * 2) : -((a0 - a1 + Math.PI * 2) % (Math.PI * 2));
        const n = Math.max(8, Math.ceil(Math.abs(sweep) / (Math.PI / 24)));
        const path = [start, { x: r * Math.cos(a0), y: r * Math.sin(a0) }];
        for (let i = 1; i < n; i++) {
            const a = a0 + sweep * i / n;
            path.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
        }
        path.push({ x: r * Math.cos(a1), y: r * Math.sin(a1) }, end);
        const lengths = [0];
        for (let i = 1; i < path.length; i++) lengths.push(lengths[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y));
        const total = lengths[lengths.length - 1];
        const at = (f) => {
            const d = total * f;
            let i = 1;
            while (i < lengths.length - 1 && lengths[i] < d) i++;
            const leg = lengths[i] - lengths[i - 1];
            const t = leg ? (d - lengths[i - 1]) / leg : 0;
            return { x: path[i - 1].x + (path[i].x - path[i - 1].x) * t, y: path[i - 1].y + (path[i].y - path[i - 1].y) * t };
        };
        const handles = Array.from({ length: count }, (_, i) => at((i + 1) / (count + 1)));
        const chain = [start, ...handles, end];
        return { handles, length: total, clear: chain.slice(1).every((p, i) => segmentRadius(chain[i], p) > radius + 20) };
    };

    for (let r = radius + 50; r < Math.min(d0, d1) - 20; r += 40) {
        const paths = [build(r, 1), build(r, -1)].sort((a, b) => a.length - b.length);
        const safe = paths.find(p => p.clear);
        if (safe) return safe.handles;
    }
    return direct();
}

function sampleLine(points, count) {
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
    const total = lengths[lengths.length - 1];
    return Array.from({ length: count }, (_, idx) => {
        const d = total * (idx + 1) / (count + 1);
        let i = 1;
        while (i < lengths.length - 1 && lengths[i] < d) i++;
        const leg = lengths[i] - lengths[i - 1];
        const t = leg ? (d - lengths[i - 1]) / leg : 0;
        return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * t, y: points[i - 1].y + (points[i].y - points[i - 1].y) * t };
    });
}

function mod2pi(angle) {
    return ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
}

function dubinsCandidates(start, end, startHeading, endHeading, radius) {
    const dx = (end.x - start.x) / radius;
    const dy = (end.y - start.y) / radius;
    const d = Math.hypot(dx, dy);
    const theta = Math.atan2(dy, dx);
    const alpha = mod2pi(startHeading - theta);
    const beta = mod2pi(endHeading - theta);
    const sa = Math.sin(alpha), sb = Math.sin(beta);
    const ca = Math.cos(alpha), cb = Math.cos(beta);
    const cab = Math.cos(alpha - beta);
    const paths = [];
    const add = (types, t, p, q) => {
        if ([t, p, q].every(Number.isFinite) && p >= 0) paths.push({ types, lengths: [t, p, q], total: (t + p + q) * radius });
    };

    let p2 = 2 + d * d - 2 * cab + 2 * d * (sa - sb);
    if (p2 >= 0) {
        const tmp = Math.atan2(cb - ca, d + sa - sb);
        add('LSL', mod2pi(-alpha + tmp), Math.sqrt(p2), mod2pi(beta - tmp));
    }
    p2 = 2 + d * d - 2 * cab + 2 * d * (-sa + sb);
    if (p2 >= 0) {
        const tmp = Math.atan2(ca - cb, d - sa + sb);
        add('RSR', mod2pi(alpha - tmp), Math.sqrt(p2), mod2pi(-beta + tmp));
    }
    p2 = -2 + d * d + 2 * cab + 2 * d * (sa + sb);
    if (p2 >= 0) {
        const p = Math.sqrt(p2);
        const tmp = Math.atan2(-ca - cb, d + sa + sb) - Math.atan2(-2, p);
        add('LSR', mod2pi(-alpha + tmp), p, mod2pi(-beta + tmp));
    }
    p2 = d * d - 2 + 2 * cab - 2 * d * (sa + sb);
    if (p2 >= 0) {
        const p = Math.sqrt(p2);
        const tmp = Math.atan2(ca + cb, d - sa - sb) - Math.atan2(2, p);
        add('RSL', mod2pi(alpha - tmp), p, mod2pi(beta - tmp));
    }
    let tmp = (6 - d * d + 2 * cab + 2 * d * (sa - sb)) / 8;
    if (Math.abs(tmp) <= 1) {
        const p = mod2pi(Math.PI * 2 - Math.acos(tmp));
        const t = mod2pi(alpha - Math.atan2(ca - cb, d - sa + sb) + p / 2);
        add('RLR', t, p, mod2pi(alpha - beta - t + p));
    }
    tmp = (6 - d * d + 2 * cab + 2 * d * (-sa + sb)) / 8;
    if (Math.abs(tmp) <= 1) {
        const p = mod2pi(Math.PI * 2 - Math.acos(tmp));
        const t = mod2pi(-alpha - Math.atan2(ca - cb, d + sa - sb) + p / 2);
        add('LRL', t, p, mod2pi(beta - alpha - t + p));
    }
    return paths;
}

function sampleDubins(start, heading, path, radius, end) {
    let pose = { ...start, heading };
    const points = [start];
    for (let i = 0; i < path.types.length; i++) {
        const kind = path.types[i];
        const amount = path.lengths[i];
        const turn = kind === 'L' || kind === 'R';
        const count = turn ? Math.max(2, Math.ceil(amount / (Math.PI / 72))) : Math.max(1, Math.ceil(amount * radius / 25));
        const origin = pose;
        for (let j = 1; j <= count; j++) {
            const f = j / count;
            if (!turn) {
                const dist = amount * radius * f;
                points.push({ x: origin.x + Math.cos(origin.heading) * dist, y: origin.y + Math.sin(origin.heading) * dist });
            } else {
                const sign = kind === 'L' ? 1 : -1;
                const h = origin.heading + sign * amount * f;
                const x = kind === 'L'
                    ? origin.x + radius * (Math.sin(h) - Math.sin(origin.heading))
                    : origin.x + radius * (Math.sin(origin.heading) - Math.sin(h));
                const y = kind === 'L'
                    ? origin.y - radius * (Math.cos(h) - Math.cos(origin.heading))
                    : origin.y + radius * (Math.cos(h) - Math.cos(origin.heading));
                points.push({ x, y });
            }
        }
        pose = turn
            ? { ...points[points.length - 1], heading: origin.heading + (kind === 'L' ? 1 : -1) * amount }
            : { ...points[points.length - 1], heading: origin.heading };
    }
    const last = points[points.length - 1];
    if (Math.hypot(last.x - end.x, last.y - end.y) > 2) return null;
    points[points.length - 1] = end;
    return points;
}

function buildCurvedRunIn(start, end, approach, minRadius, clearance) {
    const distance = Math.hypot(end.x - start.x, end.y - start.y);
    if (distance < 1) return null;
    const startCompass = Number.isFinite(start.heading) ? start.heading * Math.PI / 180 : Math.atan2(end.x - start.x, end.y - start.y);
    const startHeading = Math.PI / 2 - startCompass;
    const endHeading = Math.atan2(approach.y, approach.x);
    let best = null;
    for (const radius of [minRadius, minRadius * 1.25, minRadius * 1.5, minRadius * 2, minRadius * 3]) {
        for (const candidate of dubinsCandidates(start, end, startHeading, endHeading, radius)) {
            const path = sampleDubins(start, startHeading, candidate, radius, end);
            if (!path) continue;
            let clear = true;
            for (let i = 1; i < path.length; i++) {
                if (segmentRadius(path[i - 1], path[i]) <= clearance) { clear = false; break; }
            }
            if (!clear) continue;
            if (!best || candidate.total < best.length) best = { path, length: candidate.total };
        }
    }
    if (!best) return null;
    return { path: best.path.slice(1), handles: sampleLine(best.path, 5) };
}

export function makeDemoPlan(config, ingress, start, options = {}) {
    const [lat, lon, alt] = String(config.net).split(',').map(Number);
    const target = { lat, lon, alt };
    const heading = Number(config.heading) || 270;
    const angle = Number(config.dive_angle) || 45;
    const entry = Math.max(alt + 100, Number(config.entry_alt) || alt + 150);
    const gDist = (entry - alt) / Math.tan(angle * Math.PI / 180);
    const A = destination(lat, lon, (heading + 180) % 360, gDist + (Number(config.align_dist) || 300));
    const G = destination(lat, lon, (heading + 180) % 360, gDist);
    let points = ingress || [900, 600, 300].map(d => destination(lat, lon, (heading + 180) % 360, gDist + 300 + d));
    let route = null;
    if (!ingress && start && Number.isFinite(start.lat) && Number.isFinite(start.lon)) {
        const scaleLon = 111320 * Math.cos(start.lat * Math.PI / 180);
        const p0 = { x: (start.lon - lon) * scaleLon, y: (start.lat - lat) * 110574 };
        const pA = { x: (A.lon - lon) * scaleLon, y: (A.lat - lat) * 110574 };
        const pG = { x: (G.lon - lon) * scaleLon, y: (G.lat - lat) * 110574 };
        const clearance = gDist + 30;
        if (options.straightIn) {
            // Explicit STRAIGHT IN: direct, evenly spaced handles when clear;
            // retain the radius bypass if a direct line would clip the circle.
            points = routeAroundRadius(p0, pA, gDist, 5);
            route = [...points, pA];
        } else {
            const curved = buildCurvedRunIn(p0, pA, { x: pG.x - pA.x, y: pG.y - pA.y }, Number(options.turnRadius) || 200, clearance);
            if (curved) {
                points = curved.handles;
                route = curved.path;
            } else {
                // Keep the route clear if this geometry cannot fit a smooth
                // fixed-wing curve outside the target radius.
                points = routeAroundRadius(p0, pA, gDist, 5);
                route = [...points, pA];
            }
        }
        points = points.map(p => ({ lat: p.y / 110574 + lat, lon: p.x / scaleLon + lon, alt: entry }));
        route = route.map(p => ({ lat: p.y / 110574 + lat, lon: p.x / scaleLon + lon, alt: entry }));
    }
    const waypoints = points.map((p, i) => ({ lat: Array.isArray(p) ? p[0] : p.lat, lon: Array.isArray(p) ? p[1] : p.lon, alt: Array.isArray(p) ? p[2] : entry, editable: true, role: 'runin' }));
    waypoints.push({ lat: A.lat, lon: A.lon, alt: entry, editable: false, role: 'A' });
    return { waypoints, route, gothrough: { lat: G.lat, lon: G.lon, alt: entry }, align_a: A, heading_deg: heading, start: { source: 'demo' } };
}
async function demoRequest(method, path, body) {
    if (['/plan/preview', '/plan/straight', '/plan/recompute'].includes(path)) {
        const data = body || {};
        return makeDemoPlan(data.config || {}, path.endsWith('/recompute') ? data.ingress_wps : null, data.start);
    }
    if (path === '/plan' && method === 'GET') return { plans: demoRead() };
    if (path.startsWith('/plan/') && method === 'GET') return demoRead().find(x => x.name === decodeURIComponent(path.slice(6))) || {};
    if (path.startsWith('/plan/') && method === 'PUT') {
        const entries = demoRead().filter(x => x.name !== body.name); entries.push(body); localStorage.setItem(DEMO_STORE, JSON.stringify(entries)); return body;
    }
    if (path.startsWith('/plan/') && method === 'DELETE') { localStorage.setItem(DEMO_STORE, JSON.stringify(demoRead().filter(x => x.name !== decodeURIComponent(path.slice(6))))); return { ok: true }; }
    if (path.includes('/maps/')) {
        if (path.endsWith('/estimate')) return { total: 250, approx_mb: 32, too_big: false, limit: 10000, tiles: 250, bytes: 32000000, elevation_tiles: 40 };
        if (path.endsWith('/download')) return { id: 'browser-demo', state: 'running', name: 'Demo area' };
        if (path.endsWith('/status')) return { online: 'online', mode: 'auto', areas: [], sources: [], dems: [], imagery_files: [], job: { state: 'idle' }, file_job: { state: 'idle' }, usage: 0 };
        if (path.endsWith('/usage')) return { bytes: 0, free: 0 };
        if (path.includes('/tile/')) return null;
        return { ok: true, state: 'done' };
    }
    if (path.includes('/aircraft/')) return { connected: false, state: 'not_set', message: 'Aircraft controls are preview only in this demo.' };
    if (path.startsWith('/runs/') && method === 'GET') return { id: decodeURIComponent(path.slice(6)), status: 'succeeded', exit_code: 0, demo: true };
    if (path === '/runs' && method === 'POST') return { id: 'demo-run', status: 'succeeded', exit_code: 0, demo: true };
    if (path.startsWith('/runs/') && method === 'POST') return { id: 'demo-run', status: 'aborted', exit_code: 0, demo: true };
    if (path.startsWith('/runs') && method === 'GET') return { runs: [] };
    if (path === '/tablet/health') return { build: 'demo' };
    return { ok: true, state: 'done', id: 'demo-run' };
}

export const api = {
    health: () => request('GET', '/tablet/health', { timeout: 5000 }),
    previewPlan: (config, start, signal) => request('POST', '/plan/preview', { body: start ? { config, start } : { config }, signal }),
    // Backend straight planner (strike_backend/app/core/straight_planner.py):
    // heading auto-set so aircraft, A, G and carrot lie on one line.
    straightPlan: (config, start, signal) => request('POST', '/plan/straight', { body: start ? { config, start } : { config }, signal }),
    // Saved missions = the backend's named plans (SQLite, this server's own db).
    listPlans: (signal) => request('GET', '/plan', { signal, timeout: 8000 }),
    getPlan: (name) => request('GET', `/plan/${enc(name)}`, { timeout: 8000 }),
    savePlan: (name, config, ingressWps) => request('PUT', `/plan/${enc(name)}`, { body: { name, config, ingress_wps: ingressWps } }),
    deletePlan: (name) => request('DELETE', `/plan/${enc(name)}`, { timeout: 8000 }),
    runLog: (id, tail = 60, signal) => requestText(`/runs/${enc(id)}/logs?tail=${tail}`, { signal }),
    // Clear the run history of THIS server (finished runs only; logs stay on disk).
    clearRuns: () => request('DELETE', '/tablet/runs', { timeout: 8000 }),
    recomputePlan: (config, ingressWps, signal) => request('POST', '/plan/recompute', { body: { config, ingress_wps: ingressWps }, signal }),
    startRun: (config) => request('POST', '/runs', { body: config, timeout: 20000 }),
    listRuns: (signal) => request('GET', '/runs?limit=10', { signal, timeout: 8000 }),
    getRun: (id, signal) => request('GET', `/runs/${encodeURIComponent(id)}`, { signal, timeout: 8000 }),
    abortRun: (id) => request('POST', `/runs/${encodeURIComponent(id)}/abort`, { timeout: 10000 }),
    // Aircraft agent mission operations, proxied by the tablet backend.
    getAircraftStatus: () => request('GET', '/aircraft/status', { timeout: 8000 }),
    setAircraftUrl: (url) => request('PUT', '/aircraft/config', { body: { url }, timeout: 8000 }),
    deployPlanToAircraft: (name) => request('POST', `/aircraft/deploy/${enc(name)}`, { timeout: 20000 }),
    setAircraftArmed: (armed) => request('POST', '/aircraft/arm', { body: { armed }, timeout: 12000 }),
    getAircraftLogTail: (tail = 30) => request('GET', `/aircraft/logs?tail=${tail}`, { timeout: 8000 }),
    startAircraftMission: () => request('POST', '/aircraft/start', { timeout: 20000 }),
    abortAircraftMission: () => request('POST', '/aircraft/abort', { timeout: 12000 }),
    // Offline maps (tablet_ui/offline_maps.py).
    maps: {
        status: () => request('GET', '/tablet/maps/status', { timeout: 8000 }),
        usage: () => request('GET', '/tablet/maps/usage', { timeout: 30000 }),
        setMode: (mode) => request('POST', '/tablet/maps/mode', { body: { mode }, timeout: 8000 }),
        estimate: (req) => request('POST', '/tablet/maps/estimate', { body: req, timeout: 8000 }),
        download: (req) => request('POST', '/tablet/maps/download', { body: req, timeout: 15000 }),
        job: () => request('GET', '/tablet/maps/download', { timeout: 5000 }),
        jobs: () => request('GET', '/tablet/maps/jobs', { timeout: 5000 }),
        cancel: (all = false) => request('DELETE', `/tablet/maps/download${all ? '?all=true' : ''}`, { timeout: 5000 }),
        cancelFiles: () => request('DELETE', '/tablet/maps/jobs/files', { timeout: 5000 }),
        deleteArea: (id) => request('DELETE', `/tablet/maps/areas/${enc(id)}`, { timeout: 120000 }),
        clearCache: () => request('DELETE', '/tablet/maps/cache', { timeout: 120000 }),
        addSource: (path) => request('POST', '/tablet/maps/sources', { body: { path }, timeout: 20000 }),
        removeSource: (path) => request('DELETE', '/tablet/maps/sources', { body: { path }, timeout: 60000 }),
        addDem: (path) => request('POST', '/tablet/maps/dem', { body: { path }, timeout: 30000 }),
        deleteDem: (id) => request('DELETE', `/tablet/maps/dem/${enc(id)}`, { timeout: 15000 }),
        importPack: (path) => request('POST', '/tablet/maps/import', { body: { path }, timeout: 30000 }),
        choose: (kind) => request('POST', '/tablet/maps/choose', { body: { kind }, timeout: 900000 }),
        /** Upload a DEM (.tif) or imagery (.mbtiles) file; onProgress(0..1). */
        upload: (file, onProgress) => DEMO_MODE ? Promise.resolve({ ok: true, demo: true, name: file.name }) : new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/tablet/maps/upload');
            xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
            xhr.onload = () => {
                let json = null;
                try { json = JSON.parse(xhr.responseText); } catch (_) { json = null; }
                if (xhr.status >= 200 && xhr.status < 300) resolve(json);
                else reject(new ApiError(detailMessage(json, xhr.status), xhr.status, json && json.detail));
            };
            xhr.onerror = () => reject(new ApiError('The upload was interrupted (connection to the ground station lost)', 0));
            const form = new FormData();
            form.append('file', file);
            xhr.send(form);
        }),
    },
};

