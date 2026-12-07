// Clearance analysis of a planned path against terrain + obstacles.
//
// Clearance rule: the full safety margin en route; inside the dive it tapers
// to half the dive line's height above the net (the aircraft must come down to
// the net, so a net on flat ground is not a "conflict"); near a UAV that starts
// on the ground it tapers to 0.25 × distance.

const RAD = Math.PI / 180;

/** Linear interpolation of `key` over points sorted by d. */
export function interp(points, d, key) {
    const n = points.length;
    if (!n) return 0;
    if (d <= points[0].d) return points[0][key];
    if (d >= points[n - 1].d) return points[n - 1][key];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (points[mid].d <= d) lo = mid; else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const t = b.d === a.d ? 0 : (d - a.d) / (b.d - a.d);
    return a[key] + (b[key] - a[key]) * t;
}

/**
 * Minimum safe dive angle for a surface profile along the strike axis.
 * `surface` = [{ s (m before net), top (m rel home) }]. With h = top − net at s
 * metres before the net, the dive line height Y = s·tan(angle) must satisfy
 * Y − h ≥ min(margin, Y/2) → least Y = 2h (h < margin) else h + margin.
 * Points the entry altitude cannot clear are excluded (entry alt covers them).
 */
export function minSafeDiveAngle(surface, netAlt, entryAlt, margin, guard = 8) {
    let best = 0;
    let at = null;
    for (const p of surface) {
        if (p.s < guard) continue;
        const h = p.top - netAlt;
        if (h <= 0 || p.top + margin >= entryAlt) continue;
        const y = h < margin ? 2 * h : h + margin;
        const ang = Math.atan2(y, p.s) / RAD;
        if (ang > best) { best = ang; at = p; }
    }
    return { angle: best, at };
}

/**
 * @param samples   [{d, lat, lon, ground}] ground in m AMSL
 * @param verts     path vertices [{d, alt, role}] (alt rel home)
 * @param obstacles [{kind, label, height, estimated, from, to}]
 * @param homeGround m AMSL of home ground
 */
export function analyse({ samples, verts, obstacles, homeGround, margin, target, params, uavAlt }) {
    const pts = samples.map(s => ({ ...s, groundRel: s.ground - homeGround }));
    const L = verts[verts.length - 1].d;
    const groundAt = (d) => interp(pts, d, 'groundRel');
    const live = verts.map(v => (v.role === 'uav' && Number.isFinite(uavAlt) ? { ...v, alt: uavAlt } : v));
    const planAt = (d) => interp(live, d, 'alt');

    const legs = [];
    for (let i = 0; i < live.length - 1; i++) {
        const b = live[i + 1];
        const role = b.role === 'G' ? 'align' : b.role === 'net' ? 'dive' : 'runin';
        legs.push({ from: live[i].d, to: b.d, role, a: live[i], b });
    }
    const legAt = (d) => legs.find(l => d >= l.from && d <= l.to) || legs[legs.length - 1];

    const blocks = (obstacles || []).map((o) => {
        let base = Math.max(groundAt(o.from), groundAt(o.to));
        pts.forEach((p) => { if (p.d >= o.from && p.d <= o.to) base = Math.max(base, p.groundRel); });
        return { ...o, base, top: base + o.height };
    });
    const topAt = (d) => {
        let top = groundAt(d);
        blocks.forEach((b) => { if (d >= b.from && d <= b.to) top = Math.max(top, b.top); });
        return top;
    };
    const label = (b) => `${b.label}${b.estimated ? ' (est.)' : ''}`;
    const surface = pts.map(p => ({ d: p.d, top: p.groundRel, what: 'Terrain' }));
    blocks.forEach((b) => {
        [b.from, (b.from + b.to) / 2, b.to].forEach(d => surface.push({ d, top: b.top, what: label(b) }));
    });
    surface.sort((a, b) => a.d - b.d);

    const startOnUav = live[0].role === 'uav';
    const reqAt = (d) => {
        let r = margin;
        if (startOnUav && Number.isFinite(uavAlt) && uavAlt < 5) r = Math.min(r, 0.25 * d);
        if (legAt(d).role === 'dive') r = Math.min(r, 0.5 * Math.max(0, planAt(d) - target.alt));
        return r;
    };
    const guard = 8;
    const worst = (from, to) => {
        let w = null;
        surface.forEach((s) => {
            if (s.d < from || s.d > to) return;
            const c = planAt(s.d) - s.top;
            const slack = c - reqAt(s.d);
            if (!w || slack < w.slack) w = { clearance: c, slack, d: s.d, what: s.what };
        });
        return w;
    };
    const byRole = (role) => {
        const ls = legs.filter(l => l.role === role);
        if (!ls.length) return null;
        const from = Math.min(...ls.map(l => l.from));
        const to = Math.min(Math.max(...ls.map(l => l.to)), L - guard);
        return to > from ? worst(from, to) : null;
    };
    const res = {
        pts, live, legs, blocks, surface, topAt, planAt, L, margin,
        targetGround: groundAt(L),
        runin: byRole('runin'), align: byRole('align'), dive: byRole('dive'),
        spans: [],
    };
    const all = [res.runin, res.align, res.dive].filter(Boolean);
    res.status = all.some(r => r.clearance < 0) ? 'conflict' : all.some(r => r.slack < 0) ? 'marginal' : 'clear';
    res.minClearance = all.length ? Math.min(...all.map(r => r.clearance)) : null;

    const step = Math.max(2, L / 600);
    let cur = null;
    for (let d = 0; d <= L - guard; d += step) {
        const c = planAt(d) - topAt(d);
        const level = c < 0 ? 'conflict' : c < reqAt(d) ? 'marginal' : null;
        if (level && cur && cur.level === level) cur.to = d;
        else {
            if (cur) res.spans.push(cur);
            cur = level ? { from: d, to: d, level } : null;
        }
    }
    if (cur) res.spans.push(cur);

    // Strike-axis numbers: A → G → net is straight on the heading.
    const vA = live.find(v => v.role === 'A');
    const axisFrom = vA ? vA.d : 0;
    const axis = surface.filter(s => s.d >= axisFrom && s.d <= L - guard).map(s => ({ s: L - s.d, top: s.top, what: s.what }));
    const m = minSafeDiveAngle(axis, target.alt, params.entryAlt, margin, guard);
    res.minAngle = m.angle;
    res.minAngleAt = m.at;
    const maxTop = axis.reduce((mx, s) => (s.top > mx.top ? s : mx), { top: -Infinity });
    res.minEntryAlt = Number.isFinite(maxTop.top) ? Math.ceil((maxTop.top + margin) / 5) * 5 : null;
    res.highest = surface.filter(s => s.d < L - guard).reduce((mx, s) => (!mx || s.top > mx.top ? s : mx), null);
    return res;
}
