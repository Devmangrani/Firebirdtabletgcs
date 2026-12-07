// Entry altitude and dive angle for the heading the OPERATOR chose.
//
// The heading is never picked here. For the given heading this samples the
// terrain along the strike axis (target → G → A) and along the run-in from the
// aircraft to A (widened by one turn radius on each side, since the aircraft
// climbs at its take-off point and turns onto the run-in), then:
//
//   ENTRY ALTITUDE = highest ground on that route + PEAK_CLEARANCE (100 m),
//                    and never less than MIN_DIVE_HEIGHT above the target;
//   DIVE ANGLE     = the gentlest angle ≥ 35° whose dive line clears the ground
//                    under it by the safety margin (tapered to the target, as
//                    analysis.js).
//
// Either value can be held fixed (`fixedEntry`, `fixedDive`) when the operator
// has set it by hand; the other one is then solved around it. A and G move with
// the dive angle and entry altitude, so the two are solved together, a few
// passes at most. A result is always returned when terrain is available; if the
// dive has to be steep it carries a warning.

import { CFG } from '../config.js';
import { bearing, destination, distance, wrap360 } from './geo.js';
import { minSafeDiveAngle } from './analysis.js';

const RAD = Math.PI / 180;
const AXIS_STEP_M = 40;      // sampling step along the strike axis
const RUNIN_STEP_M = 60;     // sampling step along the run-in
const HARD_MAX_DIVE = 80;    // steeper than this is never chosen
const HARD_MIN_DIVE = 10;
// Coarse (19 m) DEM: the area around the aircraft is prefetched at this
// resolution, and the 100 m buffer over the peaks swamps its ~±6 m error.
const SWEEP = { res: 19, pad: 600 };

const up10 = (v) => Math.ceil(v / 10) * 10;

function axisSamples(target, heading, range) {
    const back = wrap360(heading + 180);
    const out = [];
    for (let s = 0; s <= range; s += AXIS_STEP_M) out.push({ s, ...destination(target.lat, target.lon, back, s) });
    return out;
}

/** Run-in corridor: the line aircraft → A plus one turn radius either side. */
function corridorSamples(uav, A, turnRadius) {
    const L = distance(uav.lat, uav.lon, A.lat, A.lon);
    const brg = bearing(uav.lat, uav.lon, A.lat, A.lon);
    const n = Math.min(80, Math.max(2, Math.ceil(L / RUNIN_STEP_M)));
    const out = [];
    for (let i = 0; i <= n; i++) {
        const d = (L * i) / n;
        const c = destination(uav.lat, uav.lon, brg, d);
        out.push({ ...c, d });
        out.push({ ...destination(c.lat, c.lon, wrap360(brg + 90), turnRadius), d });
        out.push({ ...destination(c.lat, c.lon, wrap360(brg - 90), turnRadius), d });
    }
    return out;
}

/**
 * @param heading     strike heading, deg (the operator's choice)
 * @param fixedDive   dive angle the operator set by hand (null = solve it)
 * @param fixedEntry  entry altitude the operator set by hand (null = solve it)
 * @returns {Promise<object|null>} null only when there is no target
 */
export async function suggestStrike({
    terrain, target, uav, heading, homeGround, margin, alignDist, turnRadius,
    fixedDive = null, fixedEntry = null,
}) {
    if (!target || !Number.isFinite(heading)) return null;
    const net = target.alt;
    const align = alignDist || CFG.defaultAlignDist;
    const hasUav = !!(uav && Number.isFinite(uav.lat));
    const floor = up10(net + CFG.minDiveHeight);

    // The strike axis, once (served from the cached elevation sampler).
    const axisPts = axisSamples(target, heading, CFG.suggestRange);
    const za = await terrain.elevations(axisPts, SWEEP);
    const axis = axisPts.map((p, i) => ({ s: p.s, top: za[i] - homeGround }));

    let E = fixedEntry !== null ? fixedEntry : floor;
    let theta = fixedDive !== null ? fixedDive : CFG.preferredDive;
    let need = 0;
    let gDist = 0;
    let aDist = 0;
    let axisPeak = { top: -Infinity, s: 0 };
    let runInPeak = { top: -Infinity, d: 0 };

    for (let pass = 0; pass < 5; pass++) {
        need = minSafeDiveAngle(axis, net, E, margin).angle;
        if (fixedDive === null) theta = Math.min(HARD_MAX_DIVE, Math.max(CFG.preferredDive, need + 3));
        gDist = (E - net) / Math.tan(theta * RAD);
        aDist = gDist + align;

        // Highest ground under the align leg and the upper dive. The last
        // stretch to the target is the dive line's job (judged by `need`).
        axisPeak = { top: -Infinity, s: 0 };
        axis.forEach((p) => {
            if (p.s >= Math.min(gDist, 60) && p.s <= aDist && p.top > axisPeak.top) axisPeak = p;
        });

        runInPeak = { top: -Infinity, d: 0 };
        if (hasUav) {
            const A = destination(target.lat, target.lon, wrap360(heading + 180), aDist);
            const pts = corridorSamples(uav, A, turnRadius);
            const zr = await terrain.elevations(pts, SWEEP);
            pts.forEach((p, i) => {
                const top = zr[i] - homeGround;
                if (top > runInPeak.top) runInPeak = { top, d: p.d };
            });
        }

        if (fixedEntry !== null) break;
        const peak = Math.max(axisPeak.top, runInPeak.top);
        const E2 = up10(Math.max(E, floor, peak + CFG.peakClearance));
        if (E2 <= E) break;
        E = E2;
    }

    // Clearance under the align leg and dive line (tapered rule, as analysis.js).
    const tan = Math.tan(theta * RAD);
    let minClr = Infinity;
    axis.forEach((p) => {
        if (p.s < 8 || p.s > aDist) return;
        minClr = Math.min(minClr, (p.s >= gDist ? E : net + p.s * tan) - p.top);
    });

    const peakTop = Math.max(axisPeak.top, runInPeak.top);
    const viaRunIn = runInPeak.top >= axisPeak.top;
    const steep = fixedDive === null && theta > CFG.maxDive;
    return {
        heading,
        entryAlt: Math.round(E),
        diveAngle: Math.round(theta),
        peak: Number.isFinite(peakTop) ? peakTop : null,
        peakWhere: Number.isFinite(peakTop) ? (viaRunIn ? 'run-in' : 'target') : null,
        peakDist: viaRunIn ? runInPeak.d : axisPeak.s,
        entryBasis: Number.isFinite(peakTop) && peakTop + CFG.peakClearance > floor ? 'peak' : 'target',
        minAngle: need,
        minClearance: minClr,
        steep,
        warning: steep ? `Terrain near the target needs a ${Math.round(theta)}° dive` : null,
    };
}
