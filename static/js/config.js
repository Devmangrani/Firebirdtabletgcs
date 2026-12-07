// Tablet UI constants. Strike defaults mirror the desktop Strike Run form so a
// strike launched from the tablet flies exactly like one launched from the desk.

export const CFG = {
    // Planning geometry
    turnRadius: 200,          // m, Dubins run-in radius
    carrotDist: 1000,         // m past G
    splinePoints: 2,
    defaultAlignDist: 300,    // m
    defaultDiveAngle: 45,     // deg
    defaultEntryAboveNet: 150,

    // Safety / suggestion model
    margin: 30,               // m required clearance en route
    minDive: 20,              // deg
    maxDive: 65,              // deg
    preferredDive: 35,        // deg — accurate, moderate load
    minDiveHeight: 100,       // m entry above net (PN needs room to settle)
    peakClearance: 100,       // m entry altitude above the highest ground on the route
    suggestRange: 2000,       // m sampled back along each candidate heading

    // Run defaults (POST /runs) — same as the desktop form
    run: {
        conn: 'udp:127.0.0.1:14551',
        no_takeoff: true,
        carrot_dist: 1000,
        spline_points: 2,
        nav_constant: 3,
        accel_limit_g: 4,
        max_attempts: 3,
        stop_agl: 0,
        rotate_time: 2,
        accept_radius: 40,
        predive_margin: 0.8,
        dive_trigger: 150,
        use_vdt: true,
        vdt_actuator: 'relay',
        vdt_relay_instance: 1,
        vdt_target_dist: 5,
        vdt_relay_latency: 0.035,
        log: 'frd_strike_pn.csv',
        live_viz: false,
    },
};

// This build is a public, browser-only showcase. All state and actions stay in
// the visitor's browser; no tablet or aircraft backend is contacted.
export const DEMO_MODE = true;
export const DEMO_AIRCRAFT = Object.freeze({ lat: 32.8863370, lon: 74.4379690, heading: 65 });

export const STORAGE = {
    sidebar: 'tablet.sidebar.open',
    sheet: 'tablet.sheet.open',
    settings: 'tablet.settings',
    home: 'tablet.homeFix',
    homeRef: 'tablet.homeRef',   // estimated home ground when no take-off point was seen
    mission: 'tablet.mission',   // target + strike inputs (survives a tab reload)
    mapView: 'tablet.mapView',   // last map centre + zoom (opens there without telemetry)
    showAreas: 'tablet.maps.showAreas',
};

export function loadPref(key, fallback) {
    try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : JSON.parse(v);
    } catch (_) {
        return fallback;
    }
}

export function savePref(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* private mode */ }
}

// "Aircraft already airborne" sends --no-takeoff, and the strike script aborts
// at once if the aircraft is not armed. Catch that here instead of launching a
// run that is certain to fail. Only decided once telemetry has arrived.
export const GROUNDED_MSG = 'Aircraft is not armed. Turn off "Aircraft already airborne" in Settings to arm + take off, or arm and get airborne first.';

export function groundedWithNoTakeoff(s) {
    const t = s.telemetry;
    return !!(s.settings && s.settings.noTakeoff && t && Number.isFinite(t.lat) && !t.armed);
}

// Id of the server run that served this page (a new value on every server
// start). A saved target belongs to one server run: after a restart there is no
// current mission, so a page from an older run never brings its target back.
export const BUILD = (() => {
    try {
        const m = document.querySelector('meta[name="tablet-build"]');
        return (m && m.content) || '';
    } catch (_) {
        return '';
    }
})();
