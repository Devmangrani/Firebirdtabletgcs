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
export function makeDemoPlan(config, ingress) {
    const [lat, lon, alt] = String(config.net).split(',').map(Number);
    const target = { lat, lon, alt };
    const heading = Number(config.heading) || 270;
    const angle = Number(config.dive_angle) || 45;
    const entry = Math.max(alt + 100, Number(config.entry_alt) || alt + 150);
    const gDist = (entry - alt) / Math.tan(angle * Math.PI / 180);
    const A = destination(lat, lon, (heading + 180) % 360, gDist + (Number(config.align_dist) || 300));
    const G = destination(lat, lon, (heading + 180) % 360, gDist);
    const points = ingress || [900, 600, 300].map(d => destination(lat, lon, (heading + 180) % 360, gDist + 300 + d));
    const waypoints = points.map((p, i) => ({ lat: Array.isArray(p) ? p[0] : p.lat, lon: Array.isArray(p) ? p[1] : p.lon, alt: Array.isArray(p) ? p[2] : entry, editable: true, role: 'runin' }));
    waypoints.push({ lat: A.lat, lon: A.lon, alt: entry, editable: false, role: 'A' });
    return { waypoints, gothrough: { lat: G.lat, lon: G.lon, alt: entry }, align_a: A, heading_deg: heading, start: { source: 'demo' } };
}
async function demoRequest(method, path, body) {
    if (['/plan/preview', '/plan/straight', '/plan/recompute'].includes(path)) {
        const data = body || {};
        return makeDemoPlan(data.config || {}, path.endsWith('/recompute') ? data.ingress_wps : null);
    }
    if (path === '/plan' && method === 'GET') return { plans: demoRead() };
    if (path.startsWith('/plan/') && method === 'GET') return demoRead().find(x => x.name === decodeURIComponent(path.slice(6))) || {};
    if (path.startsWith('/plan/') && method === 'PUT') {
        const entries = demoRead().filter(x => x.name !== body.name); entries.push(body); localStorage.setItem(DEMO_STORE, JSON.stringify(entries)); return body;
    }
    if (path.startsWith('/plan/') && method === 'DELETE') { localStorage.setItem(DEMO_STORE, JSON.stringify(demoRead().filter(x => x.name !== decodeURIComponent(path.slice(6))))); return { ok: true }; }
    if (path.includes('/maps/')) {
        if (path.endsWith('/estimate')) return { tiles: 250, bytes: 32000000, elevation_tiles: 40 };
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

