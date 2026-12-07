// Strike geometry — the same construction the flight script uses
// (README_PN_STRIKE.md): G sits (entry − net) / tan(dive) back from the net on
// the reverse strike heading, A sits a further `alignDist` back.

import { destination, distance, wrap360 } from './geo.js';

const RAD = Math.PI / 180;

/** G / A for a target + strike parameters, or null if the geometry is invalid. */
export function strikePoints(target, p) {
    if (!target || !p) return null;
    const { heading, diveAngle, entryAlt, alignDist } = p;
    if (![heading, diveAngle, entryAlt, alignDist].every(Number.isFinite)) return null;
    if (diveAngle <= 0 || diveAngle > 89 || entryAlt <= target.alt || alignDist <= 0) return null;
    const gDist = (entryAlt - target.alt) / Math.tan(diveAngle * RAD);
    const aDist = gDist + alignDist;
    const back = wrap360(heading + 180);
    const g = destination(target.lat, target.lon, back, gDist);
    const a = destination(target.lat, target.lon, back, aDist);
    return {
        gDist, aDist,
        G: { lat: g.lat, lon: g.lon, alt: entryAlt },
        A: { lat: a.lat, lon: a.lon, alt: entryAlt },
        diveSlant: gDist / Math.cos(diveAngle * RAD),
    };
}

/** Dive angle that puts G `gDist` metres from the net (inverse of strikePoints). */
export function diveAngleForG(target, entryAlt, gDist) {
    return Math.atan2(entryAlt - target.alt, Math.max(1, gDist)) / RAD;
}

/**
 * The flight path to the net as vertices [{lat, lon, alt, role, d}], role
 * 'uav' | 'runin' | 'A' | 'G' | 'net', d = metres along the path.
 *   - with a plan: its whole run-in (start … A), then G, then the net;
 *   - otherwise:   UAV (when known) → A → G → net in straight legs.
 * The path is ANCHORED: it is not rebuilt as the aircraft flies it, so the
 * aircraft can be shown moving along it.
 */
export function buildPath({ target, params, plan, uav }) {
    const sp = strikePoints(target, params);
    if (!target || !sp) return null;
    const net = { lat: target.lat, lon: target.lon, alt: target.alt, role: 'net' };
    let verts;
    let kind;
    if (plan && plan.waypoints && plan.waypoints.length && plan.gothrough) {
        verts = plan.waypoints.map((w, i, arr) => ({
            lat: w.lat, lon: w.lon, alt: w.alt, role: i === arr.length - 1 ? 'A' : 'runin', editable: w.editable,
        }));
        verts.push({ lat: plan.gothrough.lat, lon: plan.gothrough.lon, alt: params.entryAlt, role: 'G' });
        verts.push(net);
        kind = 'plan';
    } else {
        verts = [];
        if (uav && Number.isFinite(uav.lat)) {
            verts.push({ lat: uav.lat, lon: uav.lon, alt: Number.isFinite(uav.altRel) ? uav.altRel : 0, role: 'uav' });
        }
        verts.push({ ...sp.A, role: 'A' }, { ...sp.G, role: 'G' }, net);
        kind = 'estimated';
    }
    let d = 0;
    verts.forEach((v, i) => {
        if (i > 0) d += distance(verts[i - 1].lat, verts[i - 1].lon, v.lat, v.lon);
        v.d = d;
    });
    return { verts, kind, length: d, ...sp };
}

/**
 * Sample a path polyline for the terrain query. Every leg gets a share of
 * `budget` by length, but the align leg and dive always get ≥ 40 samples.
 */
export function samplePath(verts, budget = 320) {
    const out = [];
    const L = verts[verts.length - 1].d || 1;
    for (let i = 0; i < verts.length - 1; i++) {
        const a = verts[i];
        const b = verts[i + 1];
        const len = b.d - a.d;
        const strike = b.role === 'G' || b.role === 'net';
        const n = Math.max(strike ? 40 : 4, Math.round((budget * len) / L));
        for (let k = 0; k < n; k++) {
            const f = k / n;
            out.push({ d: a.d + len * f, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f });
        }
    }
    const last = verts[verts.length - 1];
    out.push({ d: last.d, lat: last.lat, lon: last.lon });
    return out;
}
