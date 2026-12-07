// Plan service — keeps the run-in plan in sync with the target and strike
// inputs, through the backend's own planners so the map shows exactly what
// would fly: /plan/straight (straight-in, the default), /plan/preview (a chosen
// heading) and /plan/recompute (edited points).

import { CFG } from '../config.js';
import { api } from './api.js';
import { distance } from '../core/geo.js';
import { strikePoints } from '../core/strike.js';
import { DEMO_MODE } from '../config.js';
import { makeDemoPlan } from './api.js';

export class PlanService {
    constructor(store) {
        this.store = store;
        this._timer = null;
        this._abort = null;
        this._seq = 0;
        this._pendingIngress = null; // saved route to show on the next generate()
    }

    /** StrikeConfig fields the /plan endpoints need. */
    configFor(s, extra = {}) {
        const { target, params, settings } = s;
        return {
            net: `${target.lat.toFixed(7)},${target.lon.toFixed(7)},${target.alt.toFixed(1)}`,
            heading: Math.round(params.heading * 10) / 10,
            dive_angle: params.diveAngle,
            entry_alt: params.entryAlt,
            align_dist: params.alignDist,
            turn_radius: settings.turnRadius,
            carrot_dist: CFG.carrotDist,
            spline_points: CFG.splinePoints,
            ...extra,
        };
    }

    _ready(s) {
        return s.target && strikePoints(s.target, s.params);
    }

    /** Regenerate soon (debounced) — called on any input change. */
    schedule(delay = 600) {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this.generate(), delay);
    }

    clear() {
        clearTimeout(this._timer);
        this._pendingIngress = null;
        if (this._abort) this._abort.abort();
        this.store.set({ plan: null, planState: { state: 'idle' } });
    }

    _begin() {
        if (this._abort) this._abort.abort();
        this._abort = new AbortController();
        const seq = ++this._seq;
        return { signal: this._abort.signal, seq };
    }

    _commit(seq, plan, meta) {
        if (seq !== this._seq) return; // a newer request superseded this one
        const s = this.store.get();
        const t = s.telemetry;
        this.store.set({
            plan,
            planState: {
                state: 'ok',
                builtAt: Date.now(),
                uavAt: t && Number.isFinite(t.lat) ? { lat: t.lat, lon: t.lon } : null,
                ...meta,
            },
        });
    }

    _fail(seq, err, keepPlan) {
        if (seq !== this._seq || (err && err.name === 'AbortError')) return;
        const msg = (err && err.message) || 'Plan failed';
        this.store.set({
            ...(keepPlan ? {} : { plan: null }),
            planState: { state: 'error', message: msg },
        });
    }

    /**
     * Show a saved mission's route exactly as it was saved (the desktop Plan
     * Editor's loadPlan: /plan/recompute on the stored ingress, alignment
     * regenerated). Used on the next generate(), i.e. once the loaded target
     * and strike values are in the store.
     */
    loadIngress(ingress) {
        this._pendingIngress = Array.isArray(ingress) && ingress.length >= 2 ? ingress : null;
        this.schedule(50);
    }

    async generate() {
        const s = this.store.get();
        if (!this._ready(s)) {
            this.clear();
            return;
        }
        if (this._pendingIngress) {
            const ing = this._pendingIngress;
            this._pendingIngress = null;
            return this._recompute(ing);
        }
        const { signal, seq } = this._begin();
        this.store.set({ planState: { ...s.planState, state: 'loading' } });
        const t = s.telemetry;
        const hasUav = t && Number.isFinite(t.lat);
        // Same call as the desktop Strike Run panel: the backend planner builds
        // the shortest run-in from the aircraft and keeps every run-in point at
        // entry altitude (the script climbs there before flying it).
        const start = hasUav
            ? {
                lat: t.lat, lon: t.lon,
                alt: Number.isFinite(t.altRel) ? t.altRel : undefined,
                yaw_deg: Number.isFinite(t.heading) ? t.heading : undefined,
            }
            : undefined;
        try {
            if (DEMO_MODE) {
                const plan = makeDemoPlan(this.configFor(s), null, hasUav ? t : null, {
                    straightIn: !!s.params.straight,
                    turnRadius: s.settings.turnRadius,
                });
                this._commit(seq, plan, { edited: false, straight: !!s.params.straight, source: 'demo' });
                return;
            }
            let plan = null;
            let straightNote = null;
            if (s.params.straight && hasUav) {
                // Straight-in: the backend's straight planner picks the heading
                // that puts aircraft, A, G and the carrot on one line.
                try {
                    plan = await api.straightPlan(this.configFor(s), start, signal);
                } catch (err) {
                    if (err.name === 'AbortError') throw err;
                    straightNote = err.message || 'Straight-in is not possible from here';
                }
            }
            if (plan && Number.isFinite(plan.heading_deg)) {
                if (seq !== this._seq) return;
                const cur = this.store.get().params;
                if (Math.abs(cur.heading - plan.heading_deg) > 0.05) {
                    // Adopt it; the params change re-plans once more with the
                    // same heading, which then settles.
                    this._commit(seq, plan, { edited: false, straight: true, source: plan.start && plan.start.source });
                    this.store.set({ params: { ...cur, heading: plan.heading_deg } });
                    return;
                }
                this._commit(seq, plan, { edited: false, straight: true, source: plan.start && plan.start.source });
                return;
            }
            plan = await api.previewPlan(this.configFor(s), start, signal);
            this._commit(seq, plan, {
                edited: false, straight: false, straightNote,
                source: plan.start && plan.start.source,
            });
        } catch (err) {
            this._fail(seq, err, false);
        }
    }

    _ingress() {
        const p = this.store.get().plan;
        return p ? p.waypoints.filter(w => w.editable).map(w => [w.lat, w.lon, w.alt]) : [];
    }

    async _recompute(ingress) {
        const s = this.store.get();
        if (!this._ready(s) || ingress.length < 2) return;
        const { signal, seq } = this._begin();
        this.store.set({ planState: { ...s.planState, state: 'loading' } });
        try {
            if (DEMO_MODE) {
                this._commit(seq, makeDemoPlan(this.configFor(s), ingress), { edited: true, source: 'demo' });
                return;
            }
            const plan = await api.recomputePlan(this.configFor(s), ingress, signal);
            this._commit(seq, plan, { edited: true, source: 'ingress' });
        } catch (err) {
            this._fail(seq, err, true);
        }
    }

    /** Move editable ingress point `i` (index among editable points). */
    movePoint(i, lat, lon) {
        const ing = this._ingress();
        if (!ing[i]) return;
        ing[i] = [lat, lon, ing[i][2]];
        this._recompute(ing);
    }

    /** Insert a point on the nearest ingress leg (altitude interpolated). */
    addPoint(lat, lon) {
        const ing = this._ingress();
        if (ing.length < 2) return;
        let bestI = ing.length - 1;
        let bestD = Infinity;
        for (let i = 0; i < ing.length - 1; i++) {
            const mLat = (ing[i][0] + ing[i + 1][0]) / 2;
            const mLon = (ing[i][1] + ing[i + 1][1]) / 2;
            const d = distance(lat, lon, mLat, mLon);
            if (d < bestD) { bestD = d; bestI = i + 1; }
        }
        const alt = (ing[bestI - 1][2] + ing[Math.min(bestI, ing.length - 1)][2]) / 2;
        ing.splice(bestI, 0, [lat, lon, Math.round(alt * 10) / 10]);
        this._recompute(ing);
    }

    removePoint(i) {
        const ing = this._ingress();
        if (ing.length <= 2) return;
        ing.splice(i, 1);
        this._recompute(ing);
    }

    reset() {
        clearTimeout(this._timer);
        this._pendingIngress = null;
        this.generate();
    }

    /**
     * Ingress for POST /runs — only when the operator edited the points, as
     * on the desktop (launchWithIngress). Otherwise the strike script plans
     * its own run-in from where the aircraft really is after take-off.
     */
    ingressForRun() {
        const s = this.store.get();
        if (!s.planState || !s.planState.edited) return null;
        const ing = this._ingress();
        return ing.length >= 2 ? ing : null;
    }
}
