// Elevation profile — bottom sheet.
//
// Terrain + obstacles under the planned flight path (run-in → A → align leg →
// G → dive → net) with the planned altitude over it. The path is ANCHORED to
// the plan, so as the aircraft flies, its icon glides along the profile: it is
// eased towards each new telemetry fix every animation frame and tilted to its
// real flight-path angle, so the dive is visible as it happens. A trail shows
// the altitude actually flown against the plan.
//
// Leak-safety: one Chart instance (updated in place), one rAF loop that only
// runs while the sheet is open, the page is visible and the icon is moving,
// AbortController on every fetch, bounded trail.

import { STORAGE, loadPref, savePref } from '../config.js';
import { terrain } from '../services/terrain.js';
import { buildPath, samplePath } from '../core/strike.js';
import { analyse } from '../core/analysis.js';
import { distance, projectOnPolyline, pointAlong } from '../core/geo.js';
import { esc, fmtAlt, fmtDist } from '../core/format.js';

const C = {
    ground: '#c8a66a', groundTop: 'rgba(176,141,87,0.55)', groundBottom: 'rgba(74,58,36,0.18)',
    runin: '#a5b4fc', align: '#38bdf8', dive: '#fb923c', margin: 'rgba(248,113,113,0.75)',
    flown: '#22d3ee', uav: '#22d3ee', net: '#f43f5e', tick: '#8a97a8', grid: 'rgba(255,255,255,0.06)',
    building: 'rgba(148,163,184,0.62)', tower: '#f87171', power: '#fbbf24',
};
const LEG = { runin: 'Run-in', align: 'Align leg', dive: 'Dive' };
const STATUS = {
    clear: ['PATH CLEAR', 'clear'],
    marginal: ['LOW CLEARANCE', 'marginal'],
    conflict: ['CONFLICT', 'conflict'],
};
const TRAIL_MAX = 1200;
const RAD = Math.PI / 180;

/** Distance from point p to the segment {x1,y1,x2,y2}, px. */
function distToSegment(p, g) {
    const dx = g.x2 - g.x1;
    const dy = g.y2 - g.y1;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - g.x1) * dx + (p.y - g.y1) * dy) / len2)) : 0;
    return Math.hypot(p.x - (g.x1 + t * dx), p.y - (g.y1 + t * dy));
}

export class ProfileSheet {
    constructor(store, mapView) {
        this.store = store;
        this.mv = mapView;
        const $refresh = document.getElementById('btnProfileRefresh');
        this.el = {
            sheet: document.getElementById('sheet'),
            head: document.getElementById('sheetHead'),
            summary: document.getElementById('sheetSummary'),
            canvas: document.getElementById('profileCanvas'),
            empty: document.getElementById('sheetEmpty'),
            legend: document.getElementById('legend'),
            source: document.getElementById('source'),
        };
        this.open = loadPref(STORAGE.sheet, true);
        this.path = null;       // anchored path { verts, length, ... }
        this.data = null;       // { key, samples, obstacles, obstacleStatus }
        this.a = null;          // analysis
        this.chart = null;
        this._abort = null;
        this._pathKey = '';
        this._trail = [];
        this._uav = { target: null, shown: null, angle: 0, off: 0 };
        this._raf = 0;
        this._lastFrame = 0;
        this._lastAnalyse = 0;
        this._trailDirty = false;
        this._drag = null;      // dive-line drag in progress

        this.el.head.addEventListener('click', () => this.setOpen(!this.open));
        $refresh.addEventListener('click', (e) => { e.stopPropagation(); this.refresh(); });
        this._bindDrag();
        document.addEventListener('visibilitychange', () => this._kick());
        this._applyOpen();
        // Publish the sheet's height so other panels (the sidebar in portrait)
        // stop above it instead of overlapping it.
        const publish = () => {
            const r = this.el.sheet.getBoundingClientRect();
            document.documentElement.style.setProperty('--sheet-space', `${Math.round(window.innerHeight - r.top)}px`);
        };
        if ('ResizeObserver' in window) new ResizeObserver(publish).observe(this.el.sheet);
        window.addEventListener('resize', publish);
        publish();

        store.subscribe(['target', 'params', 'plan', 'home', 'settings', 'dragging'], () => this._rebuildPath());
        store.subscribe(['telemetry'], (s) => this._onTelemetry(s.telemetry));
        this._rebuildPath();
    }

    setOpen(open) {
        this.open = !!open;
        savePref(STORAGE.sheet, this.open);
        this._applyOpen();
        if (this.open) {
            setTimeout(() => { if (this.chart) this.chart.resize(); this._kick(); }, 340);
            if (this.path && !this.data) this._fetch();
        }
    }

    _applyOpen() {
        this.el.sheet.classList.toggle('open', this.open);
    }

    // ------------------------------------------------------------ path

    _rebuildPath() {
        const s = this.store.get();
        // While a handle is being dragged (this chart's dive line, or G on the
        // map) only the overlay moves; the route is re-planned on release.
        if (s.dragging && this.path && this.a) {
            if (this.chart) this.chart.draw();
            return;
        }
        const path = s.target ? buildPath({ target: s.target, params: s.params, plan: s.plan, uav: s.telemetry }) : null;
        if (!path) {
            this.path = null;
            this.data = null;
            this.a = null;
            this._pathKey = '';
            this._render();
            return;
        }
        const key = path.verts.map(v => `${v.role}${v.lat.toFixed(5)},${v.lon.toFixed(5)},${Math.round(v.alt)}`).join('|');
        if (key === this._pathKey) {
            this._analyse(true);
            return;
        }
        this._pathKey = key;
        this.path = path;
        this._trail = [];
        // The previous profile stays on screen (dimmed) until the new terrain
        // arrives, so a small change does not blank the chart.
        this._render();
        this._fetch();
    }

    /** Reload terrain and obstacles (also the retry after "terrain unavailable"). */
    refresh() {
        if (!this.path) return;
        terrain.retryObstacles();
        this.data = null;
        this.a = null;
        this._pathKey = '';
        this._rebuildPath();
    }

    async _fetch() {
        if (!this.path) return;
        if (this._abort) this._abort.abort();
        const ctrl = new AbortController();
        this._abort = ctrl;
        const key = this._pathKey;
        const samples = samplePath(this.path.verts);
        let ground;
        try {
            ground = await terrain.elevations(samples);
        } catch (err) {
            if (ctrl.signal.aborted) return;
            this.data = { key, error: 'terrain', errorCode: err && err.code };
            this.a = null;
            this._render();
            return;
        }
        if (ctrl.signal.aborted || key !== this._pathKey) return;
        this.data = { key, samples: samples.map((p, i) => ({ ...p, ground: ground[i] })), obstacles: [], obstacleStatus: 'loading' };
        this.store.set({ targetGroundAmsl: ground[ground.length - 1] });
        this._analyse(true);
        try {
            const res = await terrain.obstacles(this.path.verts, { signal: ctrl.signal });
            if (ctrl.signal.aborted || key !== this._pathKey || !this.data) return;
            this.data.obstacles = res.obstacles;
            this.data.obstacleStatus = res.status;
            this.data.obstacleSource = res.source || null;
        } catch (_) {
            return; // aborted
        }
        this._analyse(true);
    }

    _homeGround() {
        const s = this.store.get();
        if (s.home && Number.isFinite(s.home.ground)) return { ground: s.home.ground, source: s.home.source };
        const last = this.data && this.data.samples ? this.data.samples[this.data.samples.length - 1].ground : 0;
        return { ground: last - (s.target ? s.target.alt : 0), source: 'target' };
    }

    _analyse(force) {
        const s = this.store.get();
        if (!this.path || !this.data || !this.data.samples || !s.target) return;
        if (this.data.key !== this._pathKey) return; // samples belong to an older path
        const now = performance.now();
        if (!force && now - this._lastAnalyse < 500) return;
        this._lastAnalyse = now;
        const home = this._homeGround();
        const t = s.telemetry;
        this.a = analyse({
            samples: this.data.samples,
            verts: this.path.verts,
            obstacles: this.data.obstacles,
            homeGround: home.ground,
            margin: s.settings.margin,
            target: s.target,
            params: s.params,
            uavAlt: t && Number.isFinite(t.altRel) ? t.altRel : null,
        });
        this.a.home = home;
        this.store.set({ analysis: this._publicAnalysis() });
        this._render();
    }

    _publicAnalysis() {
        const a = this.a;
        return {
            status: a.status, minAngle: a.minAngle, minEntryAlt: a.minEntryAlt,
            minClearance: a.minClearance, pathLength: a.L, targetGround: a.targetGround,
        };
    }

    // ------------------------------------------------------- telemetry

    _onTelemetry(t) {
        if (!t || !Number.isFinite(t.lat) || !this.path) return;
        const proj = projectOnPolyline(this.path.verts, t.lat, t.lon);
        if (!proj) return;
        const alt = Number.isFinite(t.altRel) ? t.altRel : 0;
        const gs = Number.isFinite(t.groundspeed) ? t.groundspeed : 0;
        const climb = Number.isFinite(t.climb) ? t.climb : 0;
        this._uav.target = { d: proj.along, alt, gs, climb };
        this._uav.off = proj.cross;
        if (!this._uav.shown) this._uav.shown = { d: proj.along, alt };

        // Path distance still to fly + aerial distance, for the sidebar.
        const s = this.store.get();
        const toGo = Math.max(0, this.path.length - proj.along) + (proj.cross > 50 ? proj.cross : 0);
        const aerial = s.target ? distance(t.lat, t.lon, s.target.lat, s.target.lon) : null;
        this.store.set({ pathInfo: { length: this.path.length, toGo, aerial, gs } });

        // Flown trail (only on the path, while flying).
        const flying = t.armed || alt > 5;
        if (flying && proj.cross < 400) {
            const last = this._trail[this._trail.length - 1];
            if (!last || Math.abs(last.x - proj.along) > 3) {
                this._trail.push({ x: proj.along, y: alt });
                if (this._trail.length > TRAIL_MAX) this._trail.splice(0, this._trail.length - TRAIL_MAX);
                this._trailDirty = true;
            }
        }
        // Wandered far off an estimated (no-plan) path? Re-anchor it.
        if (this.path.kind === 'estimated' && proj.cross > 600 && !t.armed) {
            this._pathKey = '';
            this._rebuildPath();
            return;
        }
        this._analyse(false);
        this._kick();
    }

    // ------------------------------------------------------- animation

    _kick() {
        if (this._raf || !this.open || document.visibilityState !== 'visible' || !this.chart) return;
        this._lastFrame = performance.now();
        this._raf = requestAnimationFrame(this._frame);
    }

    _frame = (now) => {
        this._raf = 0;
        if (!this.open || document.visibilityState !== 'visible' || !this.chart) return;
        const dt = Math.min(0.1, (now - this._lastFrame) / 1000);
        this._lastFrame = now;
        const u = this._uav;
        let moving = false;
        if (u.target && u.shown) {
            const k = 1 - Math.exp(-dt / 0.35);
            const dd = u.target.d - u.shown.d;
            const da = u.target.alt - u.shown.alt;
            u.shown.d += dd * k;
            u.shown.alt += da * k;
            moving = Math.abs(dd) > 0.3 || Math.abs(da) > 0.05;
        }
        if (this._trailDirty) {
            this._trailDirty = false;
            const ds = this.chart.data.datasets.find(d => d.id === 'flown');
            if (ds) ds.data = this._trail.slice();
            this.chart.update('none');
        } else {
            this.chart.draw();
        }
        if (moving) this._raf = requestAnimationFrame(this._frame);
    };

    // ---------------------------------------------------------- render

    _render() {
        this._renderSummary();
        const s = this.store.get();
        let msg = '';
        if (!s.target) msg = 'Tap the map to place a target — the terrain under the flight path appears here.';
        else if (!this.path) msg = 'Set the strike heading to see the approach.';
        else if (this.data && this.data.error) {
            msg = this.data.errorCode === 'no_terrain'
                ? 'No terrain data for this area on the ground station. Download the area in Offline maps (needs internet once) or add a map folder, then press refresh.'
                : 'Terrain data unavailable. The ground station could not be reached. Check the connection to it, then press refresh.';
        }
        else if (!this.a) msg = 'Sampling terrain…';
        this.el.empty.textContent = msg;
        this.el.canvas.style.visibility = this.a ? 'visible' : 'hidden';
        this.el.canvas.style.opacity = this.a && this.data && this.data.key !== this._pathKey ? '0.45' : '1';
        this._renderSource();
        if (this.a) this._renderChart();
    }

    _renderSummary() {
        const a = this.a;
        const s = this.store.get();
        if (!a) {
            this.el.summary.innerHTML = !s.target ? '<span>No target</span>'
                : this.data && this.data.error ? '<span>Terrain data unavailable</span>' : '<span>Sampling terrain…</span>';
            return;
        }
        const [label, cls] = STATUS[a.status];
        const info = s.pathInfo;
        const parts = [`<span class="badge ${cls}">${label}</span>`];
        if (info && Number.isFinite(info.aerial)) parts.push(`<span>Aerial <b>${fmtDist(info.aerial)}</b></span>`);
        parts.push(`<span>Path <b>${fmtDist(a.L)}</b></span>`);
        if (Number.isFinite(a.minClearance)) parts.push(`<span>Min clearance <b>${fmtAlt(a.minClearance)}</b></span>`);
        this.el.summary.innerHTML = parts.join('');
    }

    _renderSource() {
        const el = this.el.source;
        if (!this.a || !this.data) { el.textContent = ''; return; }
        const home = this.a.home;
        const homeTxt = {
            terrain: `home ground ${Math.round(home.ground)} m AMSL`,
            gps: 'home from GPS altitude',
            'uav-ground': 'home ≈ ground under the UAV (GPS altitude implausible)',
        }[home.source] || 'home assumed at target ground';
        const obs = {
            loading: 'checking obstacles…',
            ok: `${this.data.obstacles.length} obstacles (OpenStreetMap${this.data.obstacleSource === 'offline' ? ', downloaded' : ''})`,
            cooldown: 'obstacle data paused — terrain only',
            unavailable: 'obstacle data unavailable — terrain only',
            too_long: 'path > 30 km — terrain only',
        }[this.data.obstacleStatus] || '';
        el.textContent = `Heights above home · ${homeTxt} · ${obs}`;
        el.classList.toggle('warn', this.data.obstacleStatus !== 'ok' && this.data.obstacleStatus !== 'loading');
    }

    _datasets() {
        const a = this.a;
        const sets = [{
            id: 'terrain', label: 'Terrain',
            data: a.pts.map(p => ({ x: p.d, y: p.groundRel })),
            borderColor: C.ground, borderWidth: 1.5, fill: 'start', pointRadius: 0, tension: 0.15, order: 4,
            backgroundColor: (ctx) => {
                const area = ctx.chart.chartArea;
                if (!area) return C.groundTop;
                const g = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
                g.addColorStop(0, C.groundTop);
                g.addColorStop(1, C.groundBottom);
                return g;
            },
        }, {
            id: 'margin', label: 'Safety margin',
            data: a.pts.map(p => ({ x: p.d, y: a.topAt(p.d) + a.margin })),
            borderColor: C.margin, borderWidth: 1, borderDash: [5, 4], fill: false, pointRadius: 0, tension: 0.15, order: 3,
        }];
        ['runin', 'align', 'dive'].forEach((role) => {
            const ls = a.legs.filter(l => l.role === role);
            if (!ls.length) return;
            const data = [];
            ls.forEach((l, i) => {
                if (i === 0) data.push({ x: l.a.d, y: l.a.alt });
                data.push({ x: l.b.d, y: l.b.alt });
            });
            const dim = role === 'dive' && this._drag;
            sets.push({ id: role, label: LEG[role], data, borderColor: dim ? 'rgba(251,146,60,0.3)' : C[role], borderWidth: role === 'runin' ? 2.5 : 3.5, fill: false, pointRadius: 0, order: 2 });
        });
        sets.push({ id: 'flown', label: 'Flown', data: this._trail.slice(), borderColor: C.flown, borderWidth: 2.5, fill: false, pointRadius: 0, order: 1, tension: 0.2 });
        return sets;
    }

    _scales() {
        const a = this.a;
        let lo = Infinity;
        let hi = -Infinity;
        a.pts.forEach((p) => { lo = Math.min(lo, p.groundRel); hi = Math.max(hi, p.groundRel); });
        a.blocks.forEach((b) => { hi = Math.max(hi, b.top); });
        a.live.forEach((v) => { hi = Math.max(hi, v.alt); });
        hi += a.margin;
        const pad = Math.max(10, (hi - lo) * 0.1);
        const span = a.L;
        return {
            x: {
                type: 'linear', min: 0, max: a.L,
                ticks: { color: C.tick, maxTicksLimit: 9, font: { size: 11 }, callback: v => (span >= 2000 ? `${(v / 1000).toFixed(1)} km` : `${Math.round(v)} m`) },
                grid: { color: C.grid }, border: { color: 'rgba(255,255,255,0.12)' },
            },
            y: {
                min: Math.floor((lo - pad) / 10) * 10, max: Math.ceil((hi + pad) / 10) * 10,
                title: { display: true, text: 'm above home', color: C.tick, font: { size: 11 } },
                ticks: { color: C.tick, maxTicksLimit: 6, font: { size: 11 } },
                grid: { color: C.grid }, border: { color: 'rgba(255,255,255,0.12)' },
            },
        };
    }

    _plugins() {
        const self = this;
        const clip = (ctx, ar) => { ctx.beginPath(); ctx.rect(ar.left, ar.top, ar.right - ar.left, ar.bottom - ar.top); ctx.clip(); };
        return [{
            id: 'spans',
            beforeDatasetsDraw(chart) {
                const a = self.a;
                if (!a) return;
                const { ctx, chartArea: ar, scales: { x } } = chart;
                ctx.save(); clip(ctx, ar);
                a.spans.forEach((sp) => {
                    const x0 = x.getPixelForValue(sp.from);
                    const x1 = x.getPixelForValue(sp.to);
                    ctx.fillStyle = sp.level === 'conflict' ? 'rgba(239,68,68,0.2)' : 'rgba(245,158,11,0.13)';
                    ctx.fillRect(x0, ar.top, Math.max(2, x1 - x0), ar.bottom - ar.top);
                });
                ctx.restore();
            },
        }, {
            id: 'obstacles',
            afterDatasetDraw(chart, args) {
                if (chart.data.datasets[args.index].id !== 'terrain') return;
                const a = self.a;
                if (!a || !a.blocks.length) return;
                const { ctx, chartArea: ar, scales: { x, y } } = chart;
                ctx.save(); clip(ctx, ar);
                a.blocks.forEach((b) => {
                    const x0 = x.getPixelForValue(b.from);
                    const x1 = x.getPixelForValue(b.to);
                    const yb = y.getPixelForValue(b.base);
                    const yt = y.getPixelForValue(b.top);
                    if (b.kind === 'building') {
                        ctx.fillStyle = C.building;
                        ctx.fillRect(x0, yt, Math.max(2, x1 - x0), yb - yt);
                    } else {
                        const cx = (x0 + x1) / 2;
                        ctx.strokeStyle = b.kind === 'tower' ? C.tower : C.power;
                        ctx.lineWidth = 2;
                        ctx.beginPath(); ctx.moveTo(cx, yb); ctx.lineTo(cx, yt); ctx.stroke();
                    }
                });
                ctx.restore();
            },
        }, {
            id: 'markers',
            afterDatasetsDraw(chart) {
                const a = self.a;
                if (!a) return;
                const { ctx, chartArea: ar, scales: { x, y } } = chart;
                ctx.save();
                ctx.font = '700 11px Inter, system-ui, sans-serif';
                const tags = [];
                a.live.forEach((v) => {
                    if (v.role === 'A') tags.push([v.d, 'A', C.align]);
                    if (v.role === 'G') tags.push([v.d, 'G', C.dive]);
                    if (v.role === 'net') tags.push([v.d, 'TARGET', C.net]);
                });
                tags.forEach(([d, text, color]) => {
                    const px = x.getPixelForValue(d);
                    ctx.strokeStyle = color; ctx.globalAlpha = 0.5; ctx.setLineDash([3, 3]);
                    ctx.beginPath(); ctx.moveTo(px, ar.top + 16); ctx.lineTo(px, ar.bottom); ctx.stroke();
                    ctx.setLineDash([]); ctx.globalAlpha = 1;
                    const w = ctx.measureText(text).width + 12;
                    const lx = Math.max(ar.left, Math.min(ar.right - w, px - w / 2));
                    ctx.fillStyle = color;
                    ctx.beginPath();
                    if (ctx.roundRect) ctx.roundRect(lx, ar.top, w, 16, 4); else ctx.rect(lx, ar.top, w, 16);
                    ctx.fill();
                    ctx.fillStyle = '#0a0e17'; ctx.textBaseline = 'middle';
                    ctx.fillText(text, lx + 6, ar.top + 8.5);
                });
                // Target.
                const tx = x.getPixelForValue(a.L);
                const ty = y.getPixelForValue(a.live[a.live.length - 1].alt);
                ctx.fillStyle = C.net; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.arc(tx, ty, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

                // The aircraft, at its eased position, tilted to its real flight-path angle.
                const u = self._uav;
                if (u.shown && u.target) {
                    const px = x.getPixelForValue(Math.max(0, Math.min(a.L, u.shown.d)));
                    const py = Math.max(ar.top + 8, Math.min(ar.bottom - 8, y.getPixelForValue(u.shown.alt)));
                    // Screen-space angle of (gs, climb) over one second.
                    const dxp = x.getPixelForValue(u.shown.d + Math.max(1, u.target.gs)) - x.getPixelForValue(u.shown.d);
                    const dyp = y.getPixelForValue(u.shown.alt + u.target.climb) - y.getPixelForValue(u.shown.alt);
                    const ang = Math.atan2(dyp, Math.max(1e-3, dxp));
                    u.angle += (ang - u.angle) * 0.25;
                    const off = u.off > 300;
                    const diving = u.target.climb < -3;
                    ctx.globalAlpha = off ? 0.45 : 1;
                    if (diving) {
                        ctx.fillStyle = 'rgba(251,146,60,0.25)';
                        ctx.beginPath(); ctx.arc(px, py, 18, 0, Math.PI * 2); ctx.fill();
                    }
                    ctx.translate(px, py);
                    ctx.rotate(u.angle);
                    ctx.fillStyle = diving ? C.dive : C.uav;
                    ctx.strokeStyle = '#0a0e17'; ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(13, 0); ctx.lineTo(-9, -8); ctx.lineTo(-4, 0); ctx.lineTo(-9, 8); ctx.closePath();
                    ctx.fill(); ctx.stroke();
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.scale(chart.currentDevicePixelRatio, chart.currentDevicePixelRatio);
                    if (off) {
                        ctx.fillStyle = '#fbbf24'; ctx.font = '700 11px Inter, system-ui';
                        ctx.fillText(`off path ${fmtDist(u.off)}`, Math.min(px + 14, ar.right - 90), py - 12);
                    } else if (diving) {
                        ctx.fillStyle = C.dive; ctx.font = '800 11px Inter, system-ui';
                        ctx.fillText('DIVE', Math.min(px + 16, ar.right - 34), py - 14);
                    }
                    ctx.globalAlpha = 1;
                }
                ctx.restore();
            },
        }, {
            // The dive line's grab handle; while dragging, the live line + angle.
            id: 'diveHandle',
            afterDatasetsDraw(chart) {
                const a = self.a;
                if (!a) return;
                const G = a.live.find(v => v.role === 'G');
                const T = a.live[a.live.length - 1];
                if (!G || !T) return;
                const { ctx, chartArea: ar, scales: { x, y } } = chart;
                const prm = self.store.get().params;
                const drag = !!self._drag;
                let gd = G.d;
                let ga = G.alt;
                if (drag) {
                    gd = a.L - (prm.entryAlt - T.alt) / Math.tan(prm.diveAngle * RAD);
                    ga = prm.entryAlt;
                }
                const gx = x.getPixelForValue(gd);
                const gy = y.getPixelForValue(ga);
                const tx = x.getPixelForValue(T.d);
                const ty = y.getPixelForValue(T.alt);
                ctx.save(); clip(ctx, ar);
                if (drag) {
                    ctx.strokeStyle = '#fdba74'; ctx.lineWidth = 5; ctx.lineCap = 'round';
                    ctx.beginPath(); ctx.moveTo(gx, gy); ctx.lineTo(tx, ty); ctx.stroke();
                    ctx.fillStyle = '#fdba74'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
                    ctx.beginPath(); ctx.arc(gx, gy, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
                }
                const mx = (gx + tx) / 2;
                const my = (gy + ty) / 2;
                ctx.fillStyle = C.dive; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.arc(mx, my, drag ? 10 : 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
                ctx.fillStyle = '#0a0e17';
                ctx.beginPath(); ctx.arc(mx, my, 2.5, 0, Math.PI * 2); ctx.fill();
                ctx.font = '800 12px Inter, system-ui, sans-serif';
                ctx.textBaseline = 'middle';
                const text = `${Math.round(prm.diveAngle)}°`;
                const w = ctx.measureText(text).width;
                ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(10,14,23,0.9)';
                ctx.strokeText(text, Math.max(ar.left + 2, mx - 16 - w), my);
                ctx.fillStyle = drag ? '#fdba74' : '#fff';
                ctx.fillText(text, Math.max(ar.left + 2, mx - 16 - w), my);
                ctx.restore();
            },
        }, {
            id: 'crosshair',
            afterDraw(chart) {
                const act = chart.tooltip && chart.tooltip.getActiveElements();
                if (!act || !act.length) return;
                const { ctx, chartArea: ar } = chart;
                ctx.save();
                ctx.strokeStyle = 'rgba(255,255,255,0.45)';
                ctx.beginPath(); ctx.moveTo(act[0].element.x, ar.top); ctx.lineTo(act[0].element.x, ar.bottom); ctx.stroke();
                ctx.restore();
            },
        }];
    }

    _tooltip(index) {
        const a = this.a;
        const p = a && a.pts[index];
        if (!p) return [];
        const lines = [`Ground ${fmtAlt(p.groundRel)} (${Math.round(p.ground)} m AMSL)`];
        a.blocks.forEach((b) => { if (p.d >= b.from - 3 && p.d <= b.to + 3) lines.push(`${b.label}: ${Math.round(b.height)} m${b.estimated ? ' est.' : ''}`); });
        const plan = a.planAt(p.d);
        lines.push(`Planned ${fmtAlt(plan)} · clearance ${fmtAlt(plan - a.topAt(p.d))}`);
        return lines;
    }

    _renderChart() {
        if (typeof window.Chart === 'undefined') return;
        const datasets = this._datasets();
        const scales = this._scales();
        if (this.chart) {
            this.chart.data.datasets = datasets;
            this.chart.options.scales = scales;
            this.chart.update('none');
        } else {
            this.chart = new window.Chart(this.el.canvas.getContext('2d'), {
                type: 'line',
                data: { datasets },
                plugins: this._plugins(),
                options: {
                    responsive: true, maintainAspectRatio: false, animation: false, parsing: false, normalized: true,
                    layout: { padding: { top: 4, right: 12 } },
                    interaction: { mode: 'index', intersect: false, axis: 'x' },
                    scales,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            filter: item => item.dataset.id === 'terrain',
                            displayColors: false,
                            backgroundColor: 'rgba(12,17,28,0.96)', borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1,
                            padding: 10, titleFont: { size: 12, weight: '700' }, bodyFont: { size: 12 },
                            callbacks: {
                                title: items => (items.length && this.a ? `${fmtDist(items[0].parsed.x)} along · ${fmtDist(this.a.L - items[0].parsed.x)} to target` : ''),
                                label: item => this._tooltip(item.dataIndex),
                            },
                        },
                    },
                    onHover: (_e, els) => {
                        const el = els && els.find(e => e.datasetIndex === 0);
                        const p = el && this.a ? this.a.pts[el.index] : null;
                        this.mv.setHover(p);
                    },
                },
            });
            this.el.canvas.addEventListener('pointerleave', () => this.mv.setHover(null));
        }
        this.el.legend.innerHTML = datasets.filter(d => d.id !== 'flown' || this._trail.length)
            .map(d => `<span><i class="${d.borderDash ? 'dash' : ''}" style="--c:${d.borderColor}"></i>${esc(d.label)}</span>`)
            .join('') + '<span class="legend-hint">Drag the orange dive line to change the dive angle</span>';
        this._kick();
    }

    // ------------------------------------------------- dive-line drag
    // Grab the orange line between G and the target and move it: the angle of
    // the line through the target is the dive angle. Entry altitude stays; G
    // slides along the strike axis. The map ring follows live; the route is
    // re-planned when the finger lifts.

    _diveSegment() {
        if (!this.chart || !this.a) return null;
        const G = this.a.live.find(v => v.role === 'G');
        const T = this.a.live[this.a.live.length - 1];
        if (!G || !T) return null;
        const { x, y } = this.chart.scales;
        return { x1: x.getPixelForValue(G.d), y1: y.getPixelForValue(G.alt), x2: x.getPixelForValue(T.d), y2: y.getPixelForValue(T.alt) };
    }

    _canvasPoint(e) {
        const cv = this.el.canvas;
        const r = cv.getBoundingClientRect();
        return { x: (e.clientX - r.left) * (this.chart.width / r.width), y: (e.clientY - r.top) * (this.chart.height / r.height) };
    }

    _bindDrag() {
        const cv = this.el.canvas;
        const tolerance = (e) => (e.pointerType === 'mouse' ? 12 : 26);
        cv.addEventListener('pointerdown', (e) => {
            if (!this.chart || !this.a || e.button > 0 || this.store.get().locked) return;
            const seg = this._diveSegment();
            if (!seg || distToSegment(this._canvasPoint(e), seg) > tolerance(e)) return;
            e.preventDefault();
            try { cv.setPointerCapture(e.pointerId); } catch (_) { /* still works */ }
            this._drag = { id: e.pointerId };
            this.chart.options.plugins.tooltip.enabled = false;
            this.chart.tooltip.setActiveElements([], { x: 0, y: 0 });
            this.mv.setHover(null);
            this.store.set({ dragging: true });
            this._renderChart();          // dims the plan's dive line
            this._dragTo(this._canvasPoint(e));
        });
        cv.addEventListener('pointermove', (e) => {
            if (this._drag) {
                this._dragTo(this._canvasPoint(e));
            } else if (e.pointerType === 'mouse' && this.chart && this.a) {
                const seg = this._diveSegment();
                cv.style.cursor = seg && distToSegment(this._canvasPoint(e), seg) <= tolerance(e) ? 'ns-resize' : '';
            }
        });
        const end = (e) => {
            if (!this._drag) return;
            this._drag = null;
            try { cv.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
            if (this.chart) this.chart.options.plugins.tooltip.enabled = true;
            this.store.set({ dragging: false });   // → re-plan, suggestion, redraw
        };
        cv.addEventListener('pointerup', end);
        cv.addEventListener('pointercancel', end);
        cv.addEventListener('lostpointercapture', end);
    }

    _dragTo(p) {
        const a = this.a;
        if (!a || !this.chart) return;
        const { x, y } = this.chart.scales;
        const T = a.live[a.live.length - 1];
        const run = a.L - x.getValueForPixel(p.x);        // metres before the target
        const rise = y.getValueForPixel(p.y) - T.alt;      // metres above the target
        const raw = run <= 1 ? 90 : Math.atan2(rise, run) / RAD;
        const theta = Math.min(80, Math.max(10, Math.round(raw)));
        const prm = this.store.get().params;
        if (theta !== prm.diveAngle || prm.diveAuto) {
            this.store.set({ params: { ...prm, diveAngle: theta, diveAuto: false } });
        }
        this.chart.draw();
    }

    /** Distance along the anchored path to a point (for the sidebar ETA etc.). */
    pointAt(d) {
        return this.path ? pointAlong(this.path.verts, d) : null;
    }
}
