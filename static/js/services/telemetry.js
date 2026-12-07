// Live telemetry over the proxied WebSocket (/ws/telemetry).
import { DEMO_MODE } from '../config.js';
//
// One socket for the life of the page. Reconnects with back-off (1 s → 10 s),
// pings every 15 s so dead links are noticed, and merges every MAVLink message
// into a single telemetry object pushed to the store at most 10×/s.

export class TelemetryClient {
    constructor(store) {
        this.store = store;
        this.ws = null;
        this.backoff = 1000;
        this._reconnectTimer = null;
        this._pingTimer = null;
        this._flushTimer = null;
        this._closed = false;
        this.t = {
            lat: null, lon: null, altRel: null, altAmsl: null, heading: null,
            airspeed: null, groundspeed: null, climb: null, vz: null,
            mode: null, armed: false, battery: null, voltage: null,
            sats: null, fix: null, pitch: null, roll: null, ts: 0,
        };
        this.link = { ws: 'connecting', stale: true, ageS: null };
        this._onVisible = () => {
            if (document.visibilityState === 'visible' && (!this.ws || this.ws.readyState > 1)) this._connectNow();
        };
        document.addEventListener('visibilitychange', this._onVisible);
    }

    start() {
        this._closed = false;
        if (DEMO_MODE) {
            this.link = { ws: 'open', stale: false, ageS: 0 };
            this.store.set({ link: this.link });
            let phase = 0;
            const update = () => {
                if (this._closed) return;
                phase += 0.025;
                this.t = { ...this.t, lat: 23.2599 + Math.sin(phase) * 0.0015, lon: 77.4126 + Math.cos(phase) * 0.0015,
                    altRel: 260, altAmsl: 520, heading: (65 + phase * 8) % 360, airspeed: 31, groundspeed: 28,
                    climb: Math.sin(phase) * 1.4, mode: 'AUTO', armed: false, battery: 87, voltage: 11.8, sats: 12, fix: '3D', ts: Date.now() };
                this.store.set({ telemetry: { ...this.t }, link: this.link });
            };
            update();
            this._demoTimer = setInterval(update, 500);
            return;
        }
        this._connectNow();
    }

    stop() {
        this._closed = true;
        clearInterval(this._demoTimer);
        clearTimeout(this._reconnectTimer);
        clearInterval(this._pingTimer);
        clearTimeout(this._flushTimer);
        document.removeEventListener('visibilitychange', this._onVisible);
        if (this.ws) {
            this.ws.onclose = null;
            this.ws.close();
        }
        this.ws = null;
    }

    _connectNow() {
        clearTimeout(this._reconnectTimer);
        if (this.ws && this.ws.readyState <= 1) return;
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        let ws;
        try {
            ws = new WebSocket(`${proto}//${location.host}/ws/telemetry`);
        } catch (_) {
            this._scheduleReconnect();
            return;
        }
        this.ws = ws;
        this._setLink({ ws: 'connecting' });
        ws.onopen = () => {
            this.backoff = 1000;
            this._setLink({ ws: 'open' });
            clearInterval(this._pingTimer);
            this._pingTimer = setInterval(() => {
                if (ws.readyState === 1) ws.send('ping');
            }, 15000);
        };
        ws.onmessage = (ev) => {
            if (ev.data === 'pong') return;
            let msg;
            try { msg = JSON.parse(ev.data); } catch (_) { return; }
            this._ingest(msg);
        };
        ws.onclose = () => {
            clearInterval(this._pingTimer);
            this._setLink({ ws: 'closed' });
            if (!this._closed) this._scheduleReconnect();
        };
        ws.onerror = () => { /* onclose follows */ };
    }

    _scheduleReconnect() {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(() => this._connectNow(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 10000);
    }

    _setLink(patch) {
        this.link = { ...this.link, ...patch };
        this.store.set({ link: this.link });
    }

    _ingest(msg) {
        const t = this.t;
        if (msg && msg.type && msg.data) {
            const d = msg.data;
            switch (msg.type) {
                case 'GLOBAL_POSITION_INT':
                    // 0,0 = no GPS fix yet (seen on SITL restart): not a position.
                    if (d.lat === 0 && d.lon === 0) return;
                    t.lat = d.lat;
                    t.lon = d.lon;
                    if (Number.isFinite(d.alt_relative)) t.altRel = d.alt_relative;
                    if (Number.isFinite(d.alt_amsl)) t.altAmsl = d.alt_amsl;
                    if (Number.isFinite(d.heading)) t.heading = d.heading;
                    if (Number.isFinite(d.vx) && Number.isFinite(d.vy)) t.groundspeed = Math.hypot(d.vx, d.vy);
                    if (Number.isFinite(d.vz)) { t.vz = d.vz; t.climb = -d.vz; }
                    break;
                case 'VFR_HUD':
                    if (Number.isFinite(d.airspeed)) t.airspeed = d.airspeed;
                    if (Number.isFinite(d.groundspeed)) t.groundspeed = d.groundspeed;
                    if (Number.isFinite(d.climb)) t.climb = d.climb;
                    if (t.heading === null && Number.isFinite(d.heading)) t.heading = d.heading;
                    break;
                case 'ATTITUDE':
                    t.pitch = d.pitch;
                    t.roll = d.roll;
                    break;
                case 'HEARTBEAT':
                    if (d.mode !== undefined) t.mode = d.mode;
                    if (d.armed !== undefined) t.armed = !!d.armed;
                    break;
                case 'SYS_STATUS':
                    if (Number.isFinite(d.battery_remaining) && d.battery_remaining >= 0) t.battery = d.battery_remaining;
                    if (Number.isFinite(d.voltage)) t.voltage = d.voltage;
                    break;
                case 'GPS_RAW_INT':
                    t.sats = d.satellites;
                    t.fix = d.fix_description;
                    break;
                case 'LINK':
                    this._setLink({ stale: !!d.stale, ageS: d.age_s });
                    return;
                default:
                    return;
            }
        } else if (msg && (msg.latitude !== undefined || msg.longitude !== undefined)) {
            // Flat snapshot (POST /api/telemetry — simulators).
            if (msg.latitude === 0 && msg.longitude === 0) return;
            const num = (v) => (Number.isFinite(v) ? v : null);
            t.lat = num(msg.latitude) ?? t.lat;
            t.lon = num(msg.longitude) ?? t.lon;
            t.altRel = num(msg.altitude) ?? t.altRel;
            t.heading = num(msg.heading) ?? t.heading;
            t.airspeed = num(msg.airspeed) ?? t.airspeed;
            t.groundspeed = num(msg.groundspeed) ?? t.groundspeed;
            t.climb = num(msg.climb) ?? t.climb;
            t.pitch = num(msg.pitch) ?? t.pitch;
            t.roll = num(msg.roll) ?? t.roll;
            t.battery = num(msg.battery_remaining) ?? t.battery;
            t.voltage = num(msg.voltage) ?? t.voltage;
            if (msg.mode !== undefined) t.mode = msg.mode;
            if (msg.armed !== undefined) t.armed = !!msg.armed;
            // A simulator feed counts as a live aircraft link.
            if (this.link.stale) this._setLink({ stale: false, ageS: 0 });
        } else {
            return;
        }
        t.ts = Date.now();
        if (!this._flushTimer) {
            this._flushTimer = setTimeout(() => {
                this._flushTimer = null;
                this.store.set({ telemetry: { ...this.t } });
            }, 100);
        }
    }
}

