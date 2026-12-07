// Rodella Strike — tablet UI bootstrap.

import { BUILD, CFG, STORAGE, GROUNDED_MSG, groundedWithNoTakeoff, loadPref, savePref, DEMO_MODE } from './config.js';
import { createStore } from './core/store.js';
import { bearing, destination, distance, wrap360 } from './core/geo.js';
import { strikePoints } from './core/strike.js';
import { api } from './services/api.js';
import { terrain } from './services/terrain.js';
import { TelemetryClient } from './services/telemetry.js';
import { PlanService } from './services/planner.js';
import { suggestStrike } from './core/suggest.js';
import { MapView } from './map/map-view.js';
import { StrikeRing } from './map/strike-ring.js';
import { PlanLayer } from './map/plan-layer.js';
import { ProfileSheet } from './ui/profile-sheet.js';
import { Sidebar } from './ui/sidebar.js';
import { AltitudeWheel } from './ui/altitude-wheel.js';
import { MissionDock } from './ui/mission-dock.js';
import { AircraftPanel } from './ui/aircraft-panel.js';
import { OfflineMapsPanel } from './ui/offline-maps.js';
import { toast } from './ui/toast.js';

const defaultSettings = {
    conn: CFG.run.conn,
    turnRadius: CFG.turnRadius,
    margin: CFG.margin,
    noTakeoff: CFG.run.no_takeoff,
};

const store = createStore({
    telemetry: null,
    link: { ws: 'connecting', stale: true, ageS: null },
    target: null,
    targetGroundAmsl: null,
    // straight: heading follows the aircraft (backend straight planner). entryAuto /
    // diveAuto: the value is set from the terrain for the chosen heading; false
    // once the operator sets it by hand.
    params: { heading: 270, diveAngle: CFG.defaultDiveAngle, entryAlt: CFG.defaultEntryAboveNet, alignDist: CFG.defaultAlignDist, straight: true, entryAuto: true, diveAuto: true },
    settings: { ...defaultSettings, ...loadPref(STORAGE.settings, {}) },
    plan: null,
    planState: { state: 'idle' },
    suggestion: null,
    suggestState: 'idle',
    mapAvailable: true,
    analysis: null,
    pathInfo: null,
    home: { ground: null, source: null },
    editMode: 'target',
    selectedPoint: null,
    run: null,
    dragging: false,
    locked: false,       // mission confirmed: nothing about it may change
    missions: [],
    lastSavedMission: null, // name of the mission the last Confirm/Save stored
    aircraft: null,         // last /aircraft/status (Radxa agent), from the panel
    runs: [],
});

// A confirmed mission is frozen: while `locked`, every write to the mission
// (target, strike values, route, selection) is dropped here, whoever asks
// (steppers, map drags, the profile line, the wheel, the planner, a mission
// load). Telemetry, the run, history and everything else keep flowing.
const FROZEN = new Set(['target', 'params', 'plan', 'planState', 'selectedPoint', 'editMode', 'suggestion', 'suggestState']);
const writeStore = store.set;
store.set = (partial) => {
    if (!store.get().locked) return writeStore(partial);
    const kept = {};
    for (const [k, v] of Object.entries(partial)) if (!FROZEN.has(k)) kept[k] = v;
    return writeStore(kept);
};

const planner = new PlanService(store);

// ---- saved-mission helpers (Confirm auto-save, Save, Load, Deploy)

/** StrikeConfig stored with a mission: what POST /runs and the aircraft agent fly. */
function missionConfig(s) {
    return { ...CFG.run, conn: s.settings.conn, ...planner.configFor(s) };
}

// The backend's ingress guardrails (strike_backend/app/core/planner.py):
// consecutive points >= MIN_INGRESS_SEP_M apart, the handoff (last point)
// >= HANDOFF_KEEPOUT_M from A. A little margin on top.
const INGRESS_MIN_SEP_M = 22;
const HANDOFF_KEEPOUT_M = 25;

/** Plain straight approach on the strike heading: two points behind A. Always valid. */
function straightIngress(s) {
    const sp = strikePoints(s.target, s.params);
    if (!sp) return null;
    const back = wrap360(s.params.heading + 180);
    return [600, 300].map((d) => {
        const q = destination(s.target.lat, s.target.lon, back, sp.aDist + d);
        return [Math.round(q.lat * 1e7) / 1e7, Math.round(q.lon * 1e7) / 1e7, s.params.entryAlt];
    });
}

/**
 * The run-in points to store: the route shown on the map, as the desktop Plan
 * Editor saves it — cleaned to pass the backend's save check. A route the
 * planner generated ends its editable points ON A (0–11 m away), which the
 * check rejects (handoff must be >= 20 m from A), and spline points can sit
 * closer than 20 m. Those points are dropped: the locked alignment onto A is
 * re-solved from the new last point, so the route flown is the same. With
 * fewer than two points left, the plain straight approach is stored.
 */
function missionIngress(s) {
    if (!s.target) return null;
    const shown = s.plan ? s.plan.waypoints.filter(w => w.editable).map(w => [w.lat, w.lon, w.alt]) : [];
    const sp = strikePoints(s.target, s.params);
    const A = (s.plan && s.plan.align_a) || (sp && sp.A);
    const pts = [];
    for (const q of shown) {
        const prev = pts[pts.length - 1];
        if (!prev || distance(prev[0], prev[1], q[0], q[1]) >= INGRESS_MIN_SEP_M) pts.push(q);
    }
    while (A && pts.length && distance(pts[pts.length - 1][0], pts[pts.length - 1][1], A.lat, A.lon) < HANDOFF_KEEPOUT_M) pts.pop();
    return pts.length >= 2 ? pts : straightIngress(s);
}

function missionSignature(s) {
    if (!s.target || !s.plan) return null;
    return JSON.stringify([missionConfig(s), missionIngress(s)]);
}

/** e.g. "Mission-20261129-143205": unique per second, sorts by time. */
function autoMissionName(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `Mission-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

let lastConfirmedSig = null;
let sidebar = null;
let aircraftPanel = null;
let mapView = null;
let suggestSeq = 0;
let suggestTimer = null;
let suggestKeyLast = '';
let logRunId = null;

// --------------------------------------------------------------- home ref
// Heights are "above home" (the strike script's frame). Home ground = DEM at
// the spot the aircraft sat on the ground; GPS AMSL is the fallback (SITL's
// home AMSL often has nothing to do with the real terrain).

let homeFix = loadPref(STORAGE.home, null);
let homeQuery = null;
let homeResolving = false;

async function resolveHome() {
    if (homeFix) {
        const key = `${homeFix.lat.toFixed(5)},${homeFix.lon.toFixed(5)}`;
        if (homeQuery === key) return;
        homeQuery = key;
        try {
            const z = await terrain.elevation(homeFix.lat, homeFix.lon);
            if (Number.isFinite(z)) {
                store.set({ home: { ground: z, source: 'terrain' } });
                return;
            }
        } catch (_) {
            homeQuery = null;
        }
    }
    // No take-off point seen (page opened mid-flight). GPS AMSL is used only if
    // it is physically plausible: it must not put the aircraft underground.
    // SITL typically reports ~0 m AMSL anywhere on Earth, which would make real
    // hills look 1000 m above home; then the ground under the aircraft is the
    // best estimate of home (an aircraft flying near home, as in SITL).
    const t = store.get().telemetry;
    if (!t || !Number.isFinite(t.lat) || homeResolving) return;
    // Reuse an estimate already made in this area, so a reload does not move
    // the reference (and with it every height on screen).
    const kept = loadPref(STORAGE.homeRef, null);
    if (kept && Number.isFinite(kept.ground) && distance(kept.lat, kept.lon, t.lat, t.lon) < 25000) {
        store.set({ home: { ground: kept.ground, source: kept.source } });
        return;
    }
    homeResolving = true;
    try {
        let under = null;
        try { under = await terrain.elevation(t.lat, t.lon); } catch (_) { under = null; }
        const altRel = Number.isFinite(t.altRel) ? t.altRel : 0;
        const gpsHome = Number.isFinite(t.altAmsl) ? t.altAmsl - altRel : null;
        let home = null;
        if (gpsHome !== null && (under === null || gpsHome + altRel >= under - 30)) {
            home = { ground: gpsHome, source: 'gps' };
        } else if (under !== null) {
            home = { ground: under, source: 'uav-ground' };
        }
        if (home) {
            store.set({ home });
            savePref(STORAGE.homeRef, { ...home, lat: t.lat, lon: t.lon });
        }
    } finally {
        homeResolving = false;
    }
}

function trackHome(t) {
    if (!t || !Number.isFinite(t.lat)) return;
    const onGround = Number.isFinite(t.altRel) && Math.abs(t.altRel) < 3 && (t.groundspeed || 0) < 3;
    if (onGround && (!homeFix || distance(homeFix.lat, homeFix.lon, t.lat, t.lon) > 25)) {
        homeFix = { lat: t.lat, lon: t.lon };
        savePref(STORAGE.home, homeFix);
        savePref(STORAGE.homeRef, null); // a real take-off point beats any estimate
        homeQuery = null;
        resolveHome();
    } else if (homeFix && !onGround && distance(homeFix.lat, homeFix.lon, t.lat, t.lon) > 25000) {
        homeFix = null; // from another field / day
        store.set({ home: { ground: null, source: null } });
    }
    if (store.get().home.ground === null && !homeQuery) resolveHome();
}

// ------------------------------------------------- suggestion trigger key
// Entry altitude and dive angle are re-solved when one of these changes: the
// target, the chosen heading, a value set by hand, the safety margin / turn
// radius, the first aircraft fix, or the home reference. The auto values
// themselves are NOT part of the key, so applying a result never re-triggers.

function suggestKey(s) {
    const t = s.target;
    if (!t) return '';
    const p = s.params;
    const tel = s.telemetry;
    return [
        t.lat.toFixed(6), t.lon.toFixed(6), t.alt, Math.round(p.heading),
        p.diveAuto ? 'a' : p.diveAngle, p.entryAuto ? 'a' : p.entryAlt, p.alignDist,
        s.settings.margin, s.settings.turnRadius,
        tel && Number.isFinite(tel.lat) ? 'u' : '-',
        Number.isFinite(s.home.ground) ? Math.round(s.home.ground) : '-',
    ].join('|');
}

// ---------------------------------------------------------------- actions

const actions = {
    async setTarget(lat, lon) {
        const s = store.get();
        let ground = null;
        try { ground = await terrain.elevation(lat, lon); } catch (_) { ground = null; }
        const home = store.get().home;
        const alt = Number.isFinite(ground) && Number.isFinite(home.ground) ? Math.round((ground - home.ground) * 10) / 10 : 0;
        const t = s.telemetry;
        const params = { ...s.params, entryAuto: true, diveAuto: true };
        // Straight in: the heading follows the aircraft. A heading the operator
        // chose stays; the terrain only decides entry altitude and dive angle.
        if (params.straight && t && Number.isFinite(t.lat) && distance(t.lat, t.lon, lat, lon) > 150) {
            params.heading = Math.round(bearing(t.lat, t.lon, lat, lon) * 10) / 10;
        }
        params.entryAlt = Math.round(alt + CFG.defaultEntryAboveNet);
        store.set({
            // altAuto: altitude derived from terrain (follows the home reference)
            target: { lat, lon, alt, altAuto: true },
            targetGroundAmsl: Number.isFinite(ground) ? ground : null,
            params,
            selectedPoint: null,
            editMode: 'target',
        });
        actions.scheduleSuggest(0);
    },

    editTarget({ lat, lon, alt }) {
        const s = store.get();
        const moved = !s.target || distance(s.target.lat, s.target.lon, lat, lon) > 1;
        const altEdited = !s.target || Math.abs(s.target.alt - alt) > 0.05;
        if (moved) {
            return actions.setTarget(lat, lon).then(() => {
                const cur = store.get();
                if (cur.target && altEdited) store.set({ target: { ...cur.target, alt, altAuto: false } });
            });
        }
        if (altEdited) store.set({ target: { ...s.target, alt, altAuto: false } });
        return Promise.resolve();
    },

    snapTargetToGround() {
        const s = store.get();
        if (!s.target || !Number.isFinite(s.targetGroundAmsl) || !Number.isFinite(s.home.ground)) return;
        store.set({ target: { ...s.target, alt: Math.round((s.targetGroundAmsl - s.home.ground) * 10) / 10, altAuto: true } });
    },

    /** Confirm the mission (lock it), or unlock it to edit again. */
    toggleLock() {
        const s = store.get();
        if (s.locked) {
            store.set({ locked: false });
            toast('Mission unlocked. You can edit it again.');
            return;
        }
        if (!s.target || !s.plan || s.planState.state !== 'ok' || s.suggestState === 'loading' || s.dragging) return;
        store.set({ locked: true, editMode: 'target', selectedPoint: null });
        toast('Mission confirmed. It is locked: nothing will change until you unlock it.', 'success');
        // Keep every confirmed mission in Missions (this server's database),
        // ready to Load or Deploy to the aircraft Radxa. Confirming the same
        // mission again (unlock, no change, confirm) does not save a copy.
        const sig = missionSignature(store.get());
        if (sig && sig !== lastConfirmedSig) {
            actions.saveMission(autoMissionName(), { quiet: true }).then((name) => {
                if (name) { lastConfirmedSig = sig; toast(`Mission confirmed and saved as "${name}". Deploy it from Missions.`, 'success', 6000); }
            });
        }
    },

    /** Clear the whole mission (target, strike values, route), locked or not. */
    clearMission() {
        store.set({ locked: false });
        actions.clearTarget();
    },

    clearTarget() {
        clearTimeout(suggestTimer);
        suggestSeq++;
        planner.clear();
        store.set({ target: null, suggestion: null, suggestState: 'idle', analysis: null, pathInfo: null, selectedPoint: null, editMode: 'target' });
    },

    // ---- entry altitude + dive angle for the operator's heading

    /** Recompute soon (debounced). Safe to call often: only runs when an input changed. */
    scheduleSuggest(delay = 250) {
        clearTimeout(suggestTimer);
        suggestTimer = setTimeout(() => actions.suggest(), delay);
    },

    /**
     * Solve entry altitude and dive angle from the terrain for the CURRENT
     * heading and apply them, except any value the operator set by hand.
     */
    async suggest() {
        const s = store.get();
        if (!s.target || s.dragging || s.locked) return;
        suggestKeyLast = suggestKey(s);
        const seq = ++suggestSeq;
        const p = s.params;
        store.set({ suggestState: 'loading' });
        let sg = null;
        try {
            const homeGround = Number.isFinite(s.home.ground) ? s.home.ground
                : (Number.isFinite(s.targetGroundAmsl) ? s.targetGroundAmsl - s.target.alt : null);
            if (homeGround === null) throw new Error('no terrain');
            sg = await suggestStrike({
                terrain, target: s.target, uav: s.telemetry, heading: p.heading, homeGround,
                margin: s.settings.margin, alignDist: p.alignDist, turnRadius: s.settings.turnRadius,
                fixedDive: p.diveAuto ? null : p.diveAngle,
                fixedEntry: p.entryAuto ? null : p.entryAlt,
            });
        } catch (_) {
            sg = null; // terrain unavailable (offline): defaults below
        }
        if (seq !== suggestSeq) return;
        const cur = store.get();
        if (!cur.target) return;
        const next = { ...cur.params };
        if (sg) {
            if (next.entryAuto) next.entryAlt = sg.entryAlt;
            if (next.diveAuto) next.diveAngle = sg.diveAngle;
        } else {
            // No terrain data: sensible defaults, the profile says it is unchecked.
            if (next.entryAuto) next.entryAlt = Math.round(cur.target.alt + CFG.defaultEntryAboveNet);
            if (next.diveAuto) next.diveAngle = CFG.preferredDive;
        }
        const changed = ['diveAngle', 'entryAlt'].filter(k => next[k] !== cur.params[k]);
        store.set({ params: next, suggestion: sg, suggestState: sg ? 'ok' : 'error' });
        if (sidebar && changed.length) sidebar.flashParams(changed);
    },

    /** The operator turned the entry-altitude wheel: that value is theirs now. */
    setEntryAlt(v) {
        const p = store.get().params;
        if (!Number.isFinite(v) || v === p.entryAlt) return;
        store.set({ params: { ...p, entryAlt: v, entryAuto: false } });
    },

    /** Hand a value back to the terrain: 'entry' or 'dive'. */
    setAuto(which) {
        const p = store.get().params;
        store.set({ params: { ...p, [which === 'entry' ? 'entryAuto' : 'diveAuto']: true } });
    },

    updateSettings(patch) {
        if (store.get().locked && ('turnRadius' in patch || 'margin' in patch)) { toast('The mission is confirmed. Unlock it to change the turn radius or margin.', 'info'); return; }
        const settings = { ...store.get().settings, ...patch };
        savePref(STORAGE.settings, settings);
        store.set({ settings });
    },

    resetPlan() {
        store.set({ selectedPoint: null });
        planner.reset();
    },

    setStraightIn() {
        const s = store.get();
        const p = { ...s.params, straight: true };
        if (s.target && s.telemetry && Number.isFinite(s.telemetry.lat) && Number.isFinite(s.telemetry.lon)) {
            p.heading = Math.round(bearing(s.telemetry.lat, s.telemetry.lon, s.target.lat, s.target.lon) * 10) / 10;
        }
        store.set({ params: p, selectedPoint: null });
        planner.reset();
    },

    // ---- saved missions (the backend's named plans, this server's database)

    async refreshMissions() {
        try {
            const res = await api.listPlans();
            store.set({ missions: (res.plans || []).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')) });
        } catch (_) { /* server unreachable: the link pill says so */ }
    },

    /** Save the mission as shown (desktop Plan Editor's saveCurrentPlan). Returns the stored name, or null. */
    async saveMission(rawName, { quiet = false } = {}) {
        const s = store.get();
        if (!s.target || !s.plan) return null;
        // Backend name rule: letters/digits first, then letters, digits, _ . -
        const name = rawName.replace(/\s+/g, '-').replace(/[^A-Za-z0-9_.-]/g, '').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
        if (!name) { toast('Use letters or digits in the mission name.', 'error'); return null; }
        const ingress = missionIngress(s);
        if (!ingress) { toast('Set a valid strike geometry before saving.', 'error'); return null; }
        try {
            try {
                await api.savePlan(name, missionConfig(s), ingress);
            } catch (err) {
                // The shown route still fails a guardrail (e.g. no locked
                // alignment from its last point): store the plain straight
                // approach instead, which always computes.
                const fallback = straightIngress(s);
                if (err.status !== 422 || !fallback || JSON.stringify(fallback) === JSON.stringify(ingress)) throw err;
                await api.savePlan(name, missionConfig(s), fallback);
                toast(`The route on the map could not be stored as drawn (${err.message}). Saved a straight approach on the same heading.`, 'info', 9000);
            }
            if (!quiet) toast(`Mission "${name}" saved.`, 'success');
            store.set({ lastSavedMission: name });
            actions.refreshMissions();
            return name;
        } catch (err) {
            toast(`Could not save the mission: ${err.message}`, 'error', 8000);
            return null;
        }
    },

    async loadMission(name) {
        if (store.get().locked) { toast('The mission is confirmed. Unlock it to load another.', 'info'); return; }
        let rec;
        try { rec = await api.getPlan(name); } catch (err) {
            toast(`Could not load "${name}": ${err.message}`, 'error');
            return;
        }
        const c = rec.config || {};
        const net = String(c.net || '').split(',').map(Number);
        if (net.length < 3 || !net.every(Number.isFinite)) { toast(`"${name}" has no valid target.`, 'error'); return; }
        const s = store.get();
        const params = {
            ...s.params,
            heading: Number.isFinite(c.heading) ? c.heading : s.params.heading,
            diveAngle: Number.isFinite(c.dive_angle) ? c.dive_angle : s.params.diveAngle,
            entryAlt: Number.isFinite(c.entry_alt) ? c.entry_alt : s.params.entryAlt,
            alignDist: Number.isFinite(c.align_dist) ? c.align_dist : s.params.alignDist,
            straight: false,
            entryAuto: false,
            diveAuto: false,
        };
        if (Number.isFinite(c.turn_radius) && c.turn_radius !== s.settings.turnRadius) actions.updateSettings({ turnRadius: c.turn_radius });
        store.set({
            target: { lat: net[0], lon: net[1], alt: net[2], altAuto: false },
            params, selectedPoint: null, editMode: 'target',
        });
        // Show the saved route itself on the map (recompute on the stored
        // ingress, as the desktop Plan Editor's Load does).
        planner.loadIngress(rec.ingress_wps);
        terrain.elevation(net[0], net[1]).then(z => store.set({ targetGroundAmsl: z })).catch(() => {});
        if (mapView && mapView.view) { mapView.setFollow(false); mapView.goTo(net[0], net[1], 16); }
        toast(`Mission "${name}" loaded on the map.`, 'success');
    },

    async deleteMission(name) {
        try {
            await api.deletePlan(name);
            toast(`Mission "${name}" deleted.`);
        } catch (err) {
            toast(`Could not delete "${name}": ${err.message}`, 'error');
        }
        actions.refreshMissions();
    },

    /** Push a saved mission to the aircraft Radxa (desktop Plan Editor's deployPlan). It lands DISARMED. */
    async deployMission(name) {
        const ac = store.get().aircraft;
        if (!ac || !ac.configured) { toast('Set the aircraft Radxa address in Aircraft mission first.', 'error', 7000); return; }
        if (!ac.reachable) { toast('The aircraft Radxa is not connected. Deploy needs it reachable.', 'error', 7000); return; }
        if (!window.confirm(`Deploy mission "${name}" to the aircraft?\nIt arrives DISARMED; arm and start from Aircraft mission.`)) return;
        try {
            const mission = await api.deployPlanToAircraft(name);
            toast(`Mission "${name}" deployed to the aircraft${mission?.state ? ` (${mission.state}).` : '.'}`, 'success');
            if (aircraftPanel) aircraftPanel.refresh();
        } catch (err) {
            toast(`Could not deploy "${name}" to the aircraft: ${err.message}`, 'error', 9000);
        }
    },

    // ---- run history + logs

    async refreshRuns() {
        try {
            const res = await api.listRuns();
            store.set({ runs: res.runs || [] });
        } catch (_) { /* offline */ }
    },

    /** Clear the run history (finished runs only; a running strike stays). */
    async clearRuns() {
        try {
            const res = await api.clearRuns();
            store.set({ runs: store.get().runs.filter(r => r.status === 'running' || r.status === 'queued') });
            toast(res.deleted ? `Run history cleared (${res.deleted}).` : 'Run history is already empty.');
        } catch (err) {
            toast(`Could not clear the run history: ${err.message}`, 'error', 8000);
        }
        actions.refreshRuns();
    },

    async showRunLog(id) {
        logRunId = id;
        await actions.refreshRunLog();
    },

    async refreshRunLog() {
        if (!logRunId) return;
        try {
            const [run, text] = await Promise.all([
                api.getRun(logRunId),
                api.runLog(logRunId, 120).catch(err => (err.status === 404 ? '' : Promise.reject(err))),
            ]);
            if (sidebar) sidebar.renderRunLog(run, text);
        } catch (err) {
            toast(`Could not read the run log: ${err.message}`, 'error');
        }
    },

    closeRunLog() {
        logRunId = null;
        if (sidebar) sidebar.hideRunLog();
    },

    deletePoint() {
        const i = store.get().selectedPoint;
        if (i === null || i === undefined) return;
        store.set({ selectedPoint: null });
        planner.removePoint(i);
    },

    async startRun() {
        const s = store.get();
        if (!s.target || !s.plan) return;
        if (groundedWithNoTakeoff(s)) {
            toast(GROUNDED_MSG, 'error', 9000);
            return;
        }
        const st = s.settings;
        const config = {
            ...CFG.run,
            conn: st.conn,
            no_takeoff: !!st.noTakeoff,
            net: `${s.target.lat.toFixed(7)},${s.target.lon.toFixed(7)},${s.target.alt.toFixed(1)}`,
            heading: Math.round(s.params.heading * 10) / 10,
            dive_angle: s.params.diveAngle,
            entry_alt: s.params.entryAlt,
            align_dist: s.params.alignDist,
            turn_radius: st.turnRadius,
        };
        const ingress = planner.ingressForRun();
        if (ingress) config.ingress_wps = ingress;
        try {
            const run = await api.startRun(config);
            store.set({ run });
            actions.refreshRuns();
            if (mapView && mapView.view) mapView.clearTrail();
            toast(DEMO_MODE ? 'Strike run previewed. No aircraft or backend was contacted.' : `Strike started (${run.id.slice(0, 8)}).`, DEMO_MODE ? 'info' : 'success');
            pollRun(run.id);
        } catch (err) {
            toast(`Could not start the strike: ${err.message}`, 'error', 9000);
        }
    },

    async abortRun() {
        const run = store.get().run;
        if (!run) return;
        try {
            const r = await api.abortRun(run.id);
            store.set({ run: r });
            toast('Abort sent — the aircraft is recovering to LOITER.', 'success');
        } catch (err) {
            toast(`Abort failed: ${err.message}`, 'error', 9000);
        }
    },
};

// -------------------------------------------------------------- run poll

let pollTimer = null;
let pollAbort = null;

function pollRun(id) {
    clearTimeout(pollTimer);
    if (pollAbort) pollAbort.abort();
    const tick = async () => {
        pollAbort = new AbortController();
        try {
            const r = await api.getRun(id, pollAbort.signal);
            store.set({ run: r });
            if (r.status === 'running' || r.status === 'queued') {
                pollTimer = setTimeout(tick, 2000);
            } else {
                toast(`Strike ${r.status}${r.exit_code !== null && r.exit_code !== undefined ? ` (exit ${r.exit_code})` : ''}.`, r.status === 'succeeded' ? 'success' : 'info');
                actions.refreshRuns();
            }
        } catch (err) {
            if (err.name === 'AbortError') return;
            pollTimer = setTimeout(tick, 4000);
        }
    };
    tick();
}

async function restoreActiveRun() {
    try {
        const res = await api.listRuns();
        const active = (res.runs || []).find(r => r.status === 'running' || r.status === 'queued');
        if (active) {
            store.set({ run: active });
            pollRun(active.id);
        }
    } catch (_) { /* backend offline — the link chip says so */ }
}

// ------------------------------------------------------------------ boot

/** The map could not start (very old browser): the map area says so;
 *  telemetry, planning, the profile messages and the controls keep working. */
function mapUnavailable(err) {
    console.warn('Map unavailable; continuing without map features:', err);
    mapView = null;
    store.set({ mapAvailable: false });
    const el = document.getElementById('map');
    el.classList.add('map-unavailable');
    el.innerHTML = '<div class="map-unavailable-message"><strong>Map unavailable</strong>'
        + '<span>Telemetry and mission controls remain available. Enter the target coordinates in the Target panel.</span>'
        + '<button type="button" class="btn" id="btnMapRetry">Retry</button></div>';
    document.getElementById('btnMapRetry').addEventListener('click', () => location.reload());
    document.getElementById('btnFollow').disabled = true;
    document.getElementById('btnCenterTarget').disabled = true;
}

/** A page from an earlier server run must not carry its mission into this one. */
async function checkServerRestart() {
    try {
        const h = await api.health();
        if (BUILD && h && h.build && h.build !== BUILD) {
            savePref(STORAGE.mission, null);
            location.reload();
        }
    } catch (_) { /* still unreachable: the link pill says so */ }
}

async function boot() {
    sidebar = new Sidebar(store, actions);

    const telemetry = new TelemetryClient(store);
    telemetry.start();

    // The profile works without the map; hover markers reach the map once
    // it has loaded (the proxy forwards them).
    const mapProxy = { setHover: (p) => { if (mapView && mapView.view) mapView.setHover(p); } };
    new ProfileSheet(store, mapProxy);
    // Entry-altitude wheel: appears once a target exists, turns to the terrain's suggestion.
    new AltitudeWheel(store, actions);
    new MissionDock(store, actions);
    aircraftPanel = new AircraftPanel(api, (status) => store.set({ aircraft: status }));
    const mapsPanel = new OfflineMapsPanel(store);
    store.subscribe(['locked'], (st) => {
        document.getElementById('app').classList.toggle('locked', !!st.locked);
        if (mapView) mapView.locked = !!st.locked;
    });

    // Telemetry → map + home reference.
    let firstFix = true;
    store.subscribe(['telemetry'], (s) => {
        const t = s.telemetry;
        if (mapView && mapView.view) mapView.updateUav(t);
        trackHome(t);
        if (firstFix && t && Number.isFinite(t.lat)) {
            firstFix = false;
            terrain.prefetch(t.lat, t.lon); // the area's DEM tiles, before a target is placed
            if (s.target) planner.schedule(200); // re-anchor the plan on the aircraft
        }
    });

    // Re-plan when the strike changes (not mid-drag: once the finger lifts).
    store.subscribe(['target', 'params', 'settings', 'dragging'], (s, changed) => {
        if (s.dragging) return;
        if (!s.target) return;
        planner.schedule(changed.has('dragging') ? 100 : 600);
    });
    // Entry altitude + dive angle follow the target and the chosen heading.
    store.subscribe(['target', 'params', 'settings', 'dragging', 'home', 'telemetry'], (s) => {
        if (!s.target || s.dragging) return;
        if (suggestKey(s) !== suggestKeyLast) actions.scheduleSuggest();
    });
    // Home reference changed after the target was placed: a terrain-derived
    // target altitude follows it (a typed one is left alone).
    store.subscribe(['home'], (s) => {
        if (s.target && s.target.altAuto && Number.isFinite(s.targetGroundAmsl) && Number.isFinite(s.home.ground)) {
            const alt = Math.round((s.targetGroundAmsl - s.home.ground) * 10) / 10;
            if (Math.abs(alt - s.target.alt) > 0.5) store.set({ target: { ...s.target, alt } });
        }
    });

    // The server restarted while this page stayed open: start clean.
    let wasClosed = false;
    store.subscribe(['link'], (s) => {
        const ws = s.link && s.link.ws;
        if (ws === 'closed') wasClosed = true;
        else if (ws === 'open' && wasClosed) { wasClosed = false; checkServerRestart(); }
    });

    // Keep the operator's target + strike inputs across a tab reload (tablets
    // reload backgrounded tabs) — but only within one server run: the saved
    // mission carries the server's build id, so after a server restart there is
    // no current mission.
    let saveTimer = null;
    store.subscribe(['target', 'params'], (s) => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => savePref(STORAGE.mission, s.target ? { build: BUILD, target: s.target, params: s.params } : null), 400);
    });
    const saved = loadPref(STORAGE.mission, null);
    if (saved && saved.build === BUILD && saved.target && Number.isFinite(saved.target.lat) && saved.params) {
        store.set({ target: saved.target, params: { ...store.get().params, ...saved.params } });
        terrain.elevation(saved.target.lat, saved.target.lon)
            .then(z => store.set({ targetGroundAmsl: z }))
            .catch(() => {});
        actions.scheduleSuggest(0);
    } else if (saved) {
        savePref(STORAGE.mission, null); // left by an earlier server run
    }

    // An Abort button for a strike already running must never wait on the map.
    restoreActiveRun();
    resolveHome();
    actions.refreshMissions();
    actions.refreshRuns();

    // ---- Map (may be slow or unavailable; nothing above depends on it)
    mapView = new MapView(document.getElementById('map'));
    try {
        await mapView.init(null);
    } catch (err) {
        mapUnavailable(err);
        return;
    }
    // Open where the operator left the map; else on the newest downloaded
    // area (an offline station shows its maps, not a blank country view).
    const lastView = loadPref(STORAGE.mapView, null);
    if (!store.get().telemetry) {
        if (lastView && Number.isFinite(lastView.lat) && Number.isFinite(lastView.zoom)) {
            mapView.view.setView([lastView.lat, lastView.lon], lastView.zoom, { animate: false });
        } else {
            mapsPanel.refresh().then((st) => {
                const areas = (st && st.areas) || [];
                if (areas.length && !mapView.centeredOnUav) mapView.fitBounds(areas[areas.length - 1].bbox);
            });
        }
    }
    let viewTimer = null;
    mapView.view.on('moveend', () => {
        clearTimeout(viewTimer);
        viewTimer = setTimeout(() => {
            const c = mapView.view.getCenter();
            savePref(STORAGE.mapView, { lat: c.lat, lon: c.lng, zoom: mapView.view.getZoom() });
        }, 500);
    });
    mapsPanel.attachMap(mapView);

    const followBtn = document.getElementById('btnFollow');
    mapView.onFollowChange = (on) => followBtn.setAttribute('aria-pressed', String(on));
    followBtn.addEventListener('click', () => mapView.setFollow(!mapView.follow));
    const targetBtn = document.getElementById('btnCenterTarget');
    targetBtn.addEventListener('click', () => {
        const tg = store.get().target;
        if (!tg) return;
        mapView.setFollow(false);
        mapView.goTo(tg.lat, tg.lon, Math.max(16, mapView.zoom() || 0));
    });
    const syncTargetBtn = (st) => { targetBtn.disabled = !st.target; };
    store.subscribe(['target'], syncTargetBtn);
    syncTargetBtn(store.get());

    const ring = new StrikeRing(mapView, store);
    const planLayer = new PlanLayer(mapView, store, planner);
    ring.render(store.get());          // draw what already exists
    planLayer.render(store.get());
    if (store.get().telemetry) mapView.updateUav(store.get().telemetry);

    const tapAction = document.getElementById('tapAction');
    let pendingTap = null;
    let tapTimer = null;
    const hideTap = () => { tapAction.hidden = true; pendingTap = null; clearTimeout(tapTimer); };
    document.getElementById('btnMoveTarget').addEventListener('click', () => {
        if (pendingTap) actions.setTarget(pendingTap.lat, pendingTap.lon);
        hideTap();
    });

    mapView.onTap(({ lat, lon, screen, hitGraphic }) => {
        const s = store.get();
        if (s.locked) { toast('The mission is confirmed. Unlock it to edit.', 'info'); return; }
        if (s.editMode === 'addPoint') {
            planner.addPoint(lat, lon);
            store.set({ editMode: 'target' });
            return;
        }
        const idx = hitGraphic ? planLayer.pointIndexFor(hitGraphic) : null;
        if (idx !== null) {
            store.set({ selectedPoint: s.selectedPoint === idx ? null : idx });
            return;
        }
        if (hitGraphic) return; // ring / G handle
        if (s.selectedPoint !== null) { store.set({ selectedPoint: null }); return; }
        if (!s.target) {
            actions.setTarget(lat, lon);
            return;
        }
        // A target already exists: confirm before moving it (no accidental taps).
        pendingTap = { lat, lon };
        tapAction.style.left = `${screen.x}px`;
        tapAction.style.top = `${screen.y}px`;
        tapAction.hidden = false;
        clearTimeout(tapTimer);
        tapTimer = setTimeout(hideTap, 4000);
    });
    mapView.view.on('dragstart zoomstart', hideTap);
}

boot();
