// Offline maps — the panel, the area picker and the "Add maps from files"
// dialog. The server does the work (tablet_ui/offline_maps.py,
// tablet_ui/map_import.py); this only drives it.
//
//   Download an area   tap two opposite corners on the map (or type them),
//                      choose the detail, download. Needs internet once.
//   Add maps from files  a Terrain Route Planner map pack (checked, copied
//                      here), an elevation GeoTIFF (DEM), or a map folder
//                      read in place — the same as the Route Planner's panel.

import { api } from '../services/api.js';
import { terrain } from '../services/terrain.js';
import { STORAGE, loadPref, savePref } from '../config.js';
import { esc } from '../core/format.js';
import { htmlIcon } from '../map/map-view.js';
import { toast } from './toast.js';
import { DEMO_MODE } from '../config.js';

const $ = (id) => document.getElementById(id);
const localeCount = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString() : '0';
};

const fmtBytes = (b) => {
    if (!Number.isFinite(b)) return '--';
    if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
    if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(b / 1e3))} kB`;
};
const fmtBox = (b) => (b ? `${b.s.toFixed(3)}, ${b.w.toFixed(3)} → ${b.n.toFixed(3)}, ${b.e.toFixed(3)}` : '');
const kmSize = (b) => {
    const mid = (b.s + b.n) / 2;
    const w = (b.e - b.w) * 111.32 * Math.cos(mid * Math.PI / 180);
    const h = (b.n - b.s) * 110.574;
    return { w, h, text: `${w.toFixed(w < 10 ? 1 : 0)} × ${h.toFixed(h < 10 ? 1 : 0)} km` };
};
/** "23.21, 77.41" pasted into one box → both numbers. */
const parsePair = (txt) => {
    const m = String(txt).trim().match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    return m ? [Number(m[1]), Number(m[2])] : null;
};
const num = (v) => {
    const n = Number(String(v).trim());
    return String(v).trim() !== '' && Number.isFinite(n) ? n : null;
};

const COLORS = { area: '#34d399', partial: '#fbbf24', pack: '#22d3ee', dem: '#c084fc', pick: '#facc15' };
const JOB_WORD = { download: 'Downloading', dem: 'Adding elevation file', import: 'Importing map pack', rebuild: 'Updating terrain' };
const STEP = { elevation: 'terrain', imagery: 'satellite map', labels: 'place names', obstacles: 'obstacles' };

export class OfflineMapsPanel {
    constructor(store) {
        this.store = store;
        this.mv = null;
        this.status = null;
        this._pollTimer = null;
        this._estimateSeq = 0;
        this._showAreas = !!loadPref(STORAGE.showAreas, false);
        this._corners = [null, null];      // [{lat, lon}]
        this._pick = null;                 // map objects of the picker
        this._bindPanel();
        this._bindPicker();
        this._bindImport();
        this.refresh();
        setInterval(() => { if (!this._pollTimer) this.refresh(); }, 30000);
    }

    attachMap(mapView) {
        this.mv = mapView;
        this._render();
    }

    // ================================================================ data

    async refresh() {
        try { this.status = await api.maps.status(); } catch (_) { this.status = null; }
        this._render();
        if (this._anyRunning()) this._poll();
        return this.status;
    }

    _anyRunning() {
        const st = this.status;
        return !!st && ((st.job && st.job.state === 'running') || (st.file_job && st.file_job.state === 'running'));
    }

    /** Polls both background slots (downloads, files) while either runs, and
     *  reports each job once when it ends. */
    _poll() {
        clearTimeout(this._pollTimer);
        this._pollTimer = setTimeout(async () => {
            this._pollTimer = null;
            let j;
            try { j = await api.maps.jobs(); } catch (_) { j = null; }
            if (!j || !this.status) { this._poll(); return; }
            const before = [this.status.job, this.status.file_job];
            this.status.job = j.download;
            this.status.file_job = j.files;
            this.status.queue = j.queue;
            const ended = [j.download, j.files].filter((job, i) => {
                const was = before[i];
                return job && job.state !== 'running' && job.state !== 'idle'
                    && (!was || was.state === 'running' || was.name !== job.name || was.started !== job.started)
                    && this._reported !== `${job.kind}|${job.started}`;
            });
            // A download that finished and handed over to the next in the queue.
            const handover = before[0] && before[0].state === 'running' && j.download.state === 'running'
                && before[0].area_id !== j.download.area_id;
            this._renderJob();
            if (ended.length || handover) {
                await this.refresh();
                terrain.forgetMissing();
                if (this.mv) this.mv.refreshTiles();
                ended.forEach((job) => { this._reported = `${job.kind}|${job.started}`; this._jobFinished(job); });
                if (handover) toast(`Next download started: "${j.download.name}".`, 'info');
            }
            if (this._anyRunning()) this._poll();
        }, 1000);
    }

    _jobFinished(job) {
        const name = `"${job.name}"`;
        if (job.state === 'error') { toast(`${JOB_WORD[job.kind] || 'Map job'} failed: ${job.error}`, 'error'); return; }
        if (job.state === 'cancelled') { toast('Stopped. What already arrived is kept.', 'info'); return; }
        if (job.state !== 'done') return;
        if (job.kind === 'download') {
            const extra = job.obstacle_error ? ` ${job.obstacle_error}.` : '';
            toast(job.failed ? `Map ${name} downloaded, ${job.failed} tiles failed (download it again to fill the gaps).${extra}`
                : `Map ${name} is ready offline.${extra}`, job.failed || job.obstacle_error ? 'warn' : 'success');
        } else if (job.kind === 'dem') {
            toast(`Elevation file ${name} added. Terrain there now comes from it.`, 'success');
        } else if (job.kind === 'import') {
            toast(`Map pack ${name} imported. It works offline now.`, 'success');
            const p = job.packs && job.packs[0];
            if (p && p.bbox && this.mv) { this.mv.setFollow(false); this.mv.fitBounds(p.bbox); }
        } else if (job.kind === 'rebuild') {
            toast(`Elevation file ${name} removed.`, 'info');
        }
    }

    // ============================================================== panel

    _render() {
        const st = this.status;
        const chip = $('chipMaps');
        if (!st) {
            chip.className = 'pill bad';
            chip.lastElementChild.textContent = 'Maps ?';
            return;
        }
        const net = st.online;
        const areas = st.areas || [];
        const sources = st.sources || [];
        const dems = st.dems || [];
        const packs = sources.flatMap(s => (s.packs || []).map(p => ({ ...p, source: s })));
        const anyOffline = areas.length || sources.length || dems.length || (st.imagery_files || []).length;

        chip.className = `pill ${net === 'online' ? 'ok' : anyOffline ? 'accent' : 'warn'}`;
        chip.lastElementChild.textContent = net === 'online' ? 'Maps online' : 'Maps offline';
        $('mapsBadge').textContent = net === 'online' ? 'internet' : net === 'offline' ? 'offline only' : 'no internet';
        $('mapsBadge').className = `badge ${net === 'online' ? 'ok' : 'loading'}`;
        $('mapsOnline').checked = st.mode === 'auto';
        $('mapsModeNote').textContent = st.mode !== 'auto'
            ? 'Off: the ground station never uses the internet. Only maps already here are shown.'
            : net === 'unreachable' ? 'No internet right now: using the maps on this ground station.'
                : 'Missing map tiles are fetched once and kept on this ground station.';
        $('mapsShowAreas').checked = this._showAreas;

        // What is on the ground station, in three lines.
        const imgParts = [];
        if (areas.length) imgParts.push(`${areas.length} downloaded area${areas.length > 1 ? 's' : ''}`);
        if (packs.length) imgParts.push(`${packs.length} map pack${packs.length > 1 ? 's' : ''}`);
        const folders = sources.filter(s => !(s.packs || []).length);
        if (folders.length) imgParts.push(`${folders.length} map folder${folders.length > 1 ? 's' : ''}`);
        if ((st.imagery_files || []).length) imgParts.push(`${st.imagery_files.length} imagery file(s)`);
        this._have('haveImagery', imgParts.length > 0, imgParts.join(' · ') || (net === 'online' ? 'Shown from the internet, nothing stored yet' : 'Nothing stored yet'));
        const terParts = [];
        if (dems.length) terParts.push(`${dems.length} elevation file${dems.length > 1 ? 's' : ''} (DEM)`);
        if (areas.length || sources.some(s => s.elevation)) terParts.push('downloaded heights');
        this._have('haveTerrain', terParts.length > 0, terParts.join(' · ') || 'Nothing stored yet');
        const obs = areas.filter(a => a.obstacles).reduce((n, a) => n + (a.obstacle_count || 0), 0);
        this._have('haveObstacles', obs > 0, obs > 0 ? `${localeCount(obs)} buildings, towers and lines` : 'Downloaded with an area');

        const busy = st.job && st.job.state === 'running';
        $('btnMapsDownload').disabled = st.mode !== 'auto' || !this.mv;
        $('btnMapsDownload').title = st.mode !== 'auto' ? 'Turn on "Use internet when available" to download' : '';
        $('mapsNote').textContent = DEMO_MODE
            ? 'Preview only: map tiles are streamed from Esri. Area downloads and file imports are not stored in this browser demo.'
            : !anyOffline
            ? 'No maps on this ground station yet. Download an area while you have internet, or add a map pack or elevation file.'
            : st.mode !== 'auto' ? 'Downloading needs internet: turn on "Use internet when available".' : '';

        // Areas + packs + folders
        const rows = [];
        areas.slice().reverse().forEach((a) => {
            const running = busy && st.job.area_id === a.id;
            const waiting = (st.queue || []).some(q => q.area_id === a.id);
            const state = a.complete ? '' : running ? ' · downloading' : waiting ? ' · waiting to download' : ' · incomplete';
            const obsTxt = a.obstacles ? ` · ${a.obstacle_count || 0} obstacles` : '';
            rows.push(`<div class="item"><i class="sw" style="--c:${a.complete ? COLORS.area : COLORS.partial}"></i>
                <div class="item-main"><span class="item-title">${esc(a.name)}</span>
                <span class="item-sub">${kmSize(a.bbox).text} · ${fmtBytes(a.bytes)}${obsTxt}${state}</span></div>
                <button type="button" class="btn" data-act="show-area" data-id="${esc(a.id)}">Show</button>
                <button type="button" class="btn btn-danger" data-act="del-area" data-id="${esc(a.id)}">Delete</button></div>`);
        });
        sources.forEach((s) => {
            const pk = (s.packs || [])[0];
            const title = pk ? pk.name : (s.path.split(/[\\/]/).filter(Boolean).pop() || s.path);
            const what = pk ? `map pack · detail to zoom ${pk.max_zoom}${s.imported ? '' : ' · read in place'}`
                : `folder · ${[s.imagery && 'satellite', s.elevation && 'terrain'].filter(Boolean).join(' + ') || 'no tiles'}`;
            const warn = !s.available ? ' · folder missing' : (s.problems || []).length ? ' · damaged file' : '';
            rows.push(`<div class="item"><i class="sw" style="--c:${COLORS.pack}"></i>
                <div class="item-main"><span class="item-title" title="${esc(s.path)}">${esc(title)}</span>
                <span class="item-sub">${esc(what)}${warn}</span></div>
                ${pk && pk.bbox ? `<button type="button" class="btn" data-act="show-box" data-box="${esc(JSON.stringify(pk.bbox))}">Show</button>` : ''}
                ${s.fixed ? '' : `<button type="button" class="btn btn-danger" data-act="del-source" data-path="${esc(s.path)}" data-imported="${s.imported ? 1 : 0}">${s.imported ? 'Delete' : 'Remove'}</button>`}</div>`);
        });
        (st.imagery_files || []).forEach((f) => {
            rows.push(`<div class="item"><i class="sw" style="--c:${COLORS.pack}"></i><div class="item-main"><span class="item-title">${esc(f.file)}</span>
                <span class="item-sub">imagery file · zoom ${f.minzoom}–${f.maxzoom}</span></div></div>`);
        });
        $('mapsAreaList').innerHTML = rows.join('');
        $('mapsAreaTitle').hidden = !rows.length;

        $('mapsDemList').innerHTML = dems.map(d => `<div class="item"><i class="sw" style="--c:${COLORS.dem}"></i>
            <div class="item-main"><span class="item-title">${esc(d.file)}</span>
            <span class="item-sub">${kmSize(d.bbox).text} · ~${Math.round(d.res_m)} m${d.pack ? ` · from ${esc(d.pack)}` : ''}</span></div>
            <button type="button" class="btn" data-act="show-box" data-box="${esc(JSON.stringify(d.bbox))}">Show</button>
            <button type="button" class="btn btn-danger" data-act="del-dem" data-id="${esc(d.id)}">Delete</button></div>`).join('');
        $('mapsDemTitle').hidden = !dems.length;

        this._renderJob();
        this._renderCoverage();
    }

    _have(id, ok, text) {
        const el = $(id);
        el.classList.toggle('ok', !!ok);
        el.querySelector('small').textContent = text;
    }

    _renderJob() {
        const st = this.status || {};
        this._renderSlot($('mapsJob'), $('mapsJobText'), $('mapsJobBar'), st.job);
        const q = st.queue || [];
        const qEl = $('mapsQueue');
        qEl.hidden = !q.length || !(st.job && st.job.state === 'running');
        qEl.textContent = q.length ? `Waiting: ${q.map(x => `"${x.name}"`).join(', ')}` : '';
        $('btnMapsCancel').textContent = q.length ? 'Cancel all' : 'Cancel';
        this._renderSlot($('filesJob'), $('filesJobText'), $('filesJobBar'), st.file_job);
    }

    _renderSlot(box, textEl, barEl, job) {
        if (!job || job.state !== 'running') { box.hidden = true; return; }
        box.hidden = false;
        let pct = 0;
        let what;
        if (job.kind === 'download') {
            pct = job.total ? job.done / job.total : 0;
            what = job.step === 'obstacles' ? 'obstacles' : `${STEP[job.step] || job.step} · ${localeCount(job.done)} / ${localeCount(job.total)} tiles`;
            if (job.step === 'obstacles') pct = 1;
        } else if (job.total_mb && /^copying/.test(job.step || '')) {
            pct = (job.copied_mb || 0) / job.total_mb;
            what = `copying · ${localeCount(job.copied_mb)} of ${localeCount(job.total_mb)} MB`;
        } else {
            pct = job.total ? job.done / job.total : 0;
            what = job.step || 'working';
            if (job.total) what += ` · ${localeCount(job.done)} / ${localeCount(job.total)} tiles`;
        }
        textEl.textContent = `${JOB_WORD[job.kind] || 'Working'} "${job.name}" · ${what}${job.failed ? ` · ${job.failed} failed` : ''}`;
        barEl.style.width = `${Math.round(Math.min(1, pct) * 100)}%`;
    }

    _renderCoverage() {
        if (!this.mv) return;
        const st = this.status;
        if (!this._showAreas || !st) { this.mv.showAreas([]); return; }
        const items = [];
        (st.areas || []).forEach(a => items.push({ bbox: a.bbox, color: a.complete ? COLORS.area : COLORS.partial, label: a.name }));
        (st.sources || []).forEach(s => (s.packs || []).forEach(p => p.bbox && items.push({ bbox: p.bbox, color: COLORS.pack, label: p.name })));
        (st.dems || []).forEach(d => items.push({ bbox: d.bbox, color: COLORS.dem, label: `DEM ${d.file}` }));
        this.mv.showAreas(items);
    }

    _showBox(b) {
        if (!this.mv || !b) return;
        this.mv.setFollow(false);
        this.mv.fitBounds(b);
        if (!this._showAreas) { this._showAreas = true; savePref(STORAGE.showAreas, true); this._render(); }
    }

    _confirm(btn, label, fn) {
        if (!btn.dataset.confirm) {
            btn.dataset.confirm = '1';
            btn.textContent = 'Confirm';
            setTimeout(() => { delete btn.dataset.confirm; btn.textContent = label; }, 3000);
            return;
        }
        btn.disabled = true;
        fn();
    }

    _afterChange() {
        terrain.forgetMissing();
        if (this.mv) this.mv.refreshTiles();
        return this.refresh();
    }

    _bindPanel() {
        $('mapsOnline').addEventListener('change', async (e) => {
            try {
                await api.maps.setMode(e.target.checked ? 'auto' : 'offline');
                terrain.retryObstacles();
            } catch (err) { toast(err.message, 'error'); }
            this._afterChange();
        });
        $('mapsShowAreas').addEventListener('change', (e) => {
            this._showAreas = e.target.checked;
            savePref(STORAGE.showAreas, this._showAreas);
            this._renderCoverage();
        });
        $('btnMapsCancel').addEventListener('click', () => {
            const all = !!(this.status && (this.status.queue || []).length);
            api.maps.cancel(all).catch(() => {});
        });
        $('btnFilesCancel').addEventListener('click', () => api.maps.cancelFiles().catch(() => {}));
        $('btnMapsDownload').addEventListener('click', () => this.openPicker());
        $('btnMapsImport').addEventListener('click', () => this.openImport());

        const onList = (e) => {
            const b = e.target.closest('button[data-act]');
            if (!b) return;
            const st = this.status || {};
            const act = b.dataset.act;
            if (act === 'show-area') {
                const a = (st.areas || []).find(x => x.id === b.dataset.id);
                if (a) this._showBox(a.bbox);
            } else if (act === 'show-box') {
                try { this._showBox(JSON.parse(b.dataset.box)); } catch (_) { /* ignore */ }
            } else if (act === 'del-area') {
                const a = (st.areas || []).find(x => x.id === b.dataset.id);
                this._confirm(b, 'Delete', () => api.maps.deleteArea(b.dataset.id)
                    .then(r => toast(`Deleted "${a ? a.name : 'area'}" (${localeCount(r.tiles_removed)} tiles).`, 'info'))
                    .catch(err => toast(err.message, 'error'))
                    .finally(() => this._afterChange()));
            } else if (act === 'del-source') {
                const imported = b.dataset.imported === '1';
                this._confirm(b, imported ? 'Delete' : 'Remove', () => api.maps.removeSource(b.dataset.path)
                    .then(() => toast(imported ? 'Map pack deleted from the ground station.' : 'Map folder removed (its files are untouched).', 'info'))
                    .catch(err => toast(err.message, 'error'))
                    .finally(() => this._afterChange()));
            } else if (act === 'del-dem') {
                this._confirm(b, 'Delete', () => api.maps.deleteDem(b.dataset.id)
                    .then(() => this.refresh().then(() => this._poll()))
                    .catch((err) => { toast(err.message, 'error'); this.refresh(); }));
            }
        };
        $('mapsAreaList').addEventListener('click', onList);
        $('mapsDemList').addEventListener('click', onList);

        $('btnMapsClearCache').addEventListener('click', (e) => {
            const b = e.currentTarget;
            if (!b.dataset.confirm) {
                b.dataset.confirm = '1';
                b.textContent = 'Tap again to clear';
                setTimeout(() => { delete b.dataset.confirm; b.textContent = 'Clear browsing cache'; }, 3500);
                return;
            }
            delete b.dataset.confirm;
            b.textContent = 'Clear browsing cache';
            api.maps.clearCache()
                .then(r => toast(`Removed ${localeCount(r.tiles_removed)} cached tiles.`, 'info'))
                .catch(err => toast(err.message, 'error'))
                .finally(() => { this._refreshUsage(); if (this.mv) this.mv.refreshTiles(); });
        });
        document.querySelector('#mapsCard details').addEventListener('toggle', (e) => { if (e.target.open) this._refreshUsage(); });
    }

    async _refreshUsage() {
        try {
            const u = await api.maps.usage();
            $('mapsUsage').textContent = fmtBytes(u.bytes);
            $('mapsFree').textContent = fmtBytes(u.free);
        } catch (_) { /* shown as -- */ }
    }

    // ======================================================== area picker

    openPicker() {
        if (!this.mv) return;
        $('areaPicker').hidden = false;
        document.getElementById('app').classList.add('picking');
        this.mv.setFollow(false);
        this.mv.setTapOverride(p => this._tapCorner(p));
        if (!this._corners[0]) this._syncInputs();
        this._drawPick();
        this._estimate();
    }

    closePicker() {
        $('areaPicker').hidden = true;
        document.getElementById('app').classList.remove('picking');
        if (this.mv) {
            this.mv.setTapOverride(null);
            this.mv.layers.picker.clearLayers();
        }
        this._pick = null;
    }

    _tapCorner(p) {
        // First tap: corner 1. Second: corner 2. Later taps move the nearer corner.
        const [a, b] = this._corners;
        if (!a) this._corners[0] = p;
        else if (!b) this._corners[1] = p;
        else {
            const d = (c) => (c.lat - p.lat) ** 2 + (c.lon - p.lon) ** 2;
            this._corners[d(a) <= d(b) ? 0 : 1] = p;
        }
        this._changed();
    }

    _changed() {
        this._syncInputs();
        this._drawPick();
        this._estimate();
    }

    _bbox() {
        const [a, b] = this._corners;
        if (!a || !b) return null;
        const box = { s: Math.min(a.lat, b.lat), n: Math.max(a.lat, b.lat), w: Math.min(a.lon, b.lon), e: Math.max(a.lon, b.lon) };
        return box.n - box.s > 1e-5 && box.e - box.w > 1e-5 ? box : null;
    }

    _syncInputs() {
        [['c1', 0], ['c2', 1]].forEach(([k, i]) => {
            const c = this._corners[i];
            const lat = $(`${k}Lat`);
            const lon = $(`${k}Lon`);
            if (document.activeElement !== lat) lat.value = c ? c.lat.toFixed(5) : '';
            if (document.activeElement !== lon) lon.value = c ? c.lon.toFixed(5) : '';
        });
        const box = this._bbox();
        const [a, b] = this._corners;
        $('pickerHelp').textContent = !a ? 'Tap the map at the first corner of the area (or type its coordinates).'
            : !b ? 'Now tap the opposite corner.'
                : 'Drag a corner to adjust it, or tap the map to move the nearer corner.';
        $('pickerSize').textContent = box ? `${kmSize(box).text} · ${fmtBox(box)}` : 'No area yet';
    }

    _drawPick() {
        if (!this.mv) return;
        const L = window.L;
        const layer = this.mv.layers.picker;
        if (!this._pick) {
            layer.clearLayers();
            const mk = (n) => {
                const m = L.marker([0, 0], { draggable: true, autoPan: true, keyboard: false, icon: htmlIcon(`<b>${n}</b>`, `corner-mk c${n}`, [36, 36], [18, 18]) });
                m.on('drag', (e) => {
                    this._corners[n - 1] = { lat: e.latlng.lat, lon: e.latlng.lng };
                    this._syncInputs();
                    this._drawRect();
                });
                m.on('dragend', () => this._estimate());
                return m;
            };
            this._pick = {
                rect: L.rectangle([[0, 0], [0, 0]], { color: COLORS.pick, weight: 2, dashArray: '8 6', fillColor: COLORS.pick, fillOpacity: 0.12, interactive: false }),
                m: [mk(1), mk(2)],
            };
        }
        this._pick.m.forEach((m, i) => {
            const c = this._corners[i];
            if (c) { m.setLatLng([c.lat, c.lon]); if (!m._map) m.addTo(layer); } else if (m._map) layer.removeLayer(m);
        });
        this._drawRect();
    }

    _drawRect() {
        const box = this._bbox();
        const r = this._pick && this._pick.rect;
        if (!r) return;
        if (box) { r.setBounds([[box.s, box.w], [box.n, box.e]]); if (!r._map) r.addTo(this.mv.layers.picker); } else if (r._map) this.mv.layers.picker.removeLayer(r);
    }

    _bindPicker() {
        const readInputs = (k, i) => {
            const latEl = $(`${k}Lat`);
            const lonEl = $(`${k}Lon`);
            const pair = parsePair(latEl.value) || parsePair(lonEl.value);
            if (pair) { latEl.value = pair[0]; lonEl.value = pair[1]; }
            const lat = num(latEl.value);
            const lon = num(lonEl.value);
            if (lat !== null && lon !== null && Math.abs(lat) <= 85 && Math.abs(lon) <= 180) {
                this._corners[i] = { lat, lon };
                this._drawPick();
                this._syncInputs();
                this._estimate();
            }
        };
        [['c1', 0], ['c2', 1]].forEach(([k, i]) => {
            ['Lat', 'Lon'].forEach((f) => {
                const el = $(`${k}${f}`);
                el.addEventListener('change', () => readInputs(k, i));
                el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { readInputs(k, i); el.blur(); } });
            });
        });
        $('btnPickerView').addEventListener('click', () => {
            if (!this.mv) return;
            // The part of the map not covered by the side panel or this card,
            // a little inside its edges so the corners can be grabbed.
            const map = this.mv.view;
            const size = map.getSize();
            const cont = map.getContainer().getBoundingClientRect();
            let left = 0;
            let right = size.x;
            const side = document.querySelector('#app.sidebar-open .sidebar');
            if (side) { const r = side.getBoundingClientRect(); if (r.right - cont.left < size.x / 2) left = r.right - cont.left; }
            const card = $('areaPicker').getBoundingClientRect();
            if (card.width && card.left - cont.left > size.x / 2) right = card.left - cont.left;
            const pad = 28;
            const p1 = map.containerPointToLatLng([left + pad, pad]);
            const p2 = map.containerPointToLatLng([right - pad, size.y - pad]);
            this._corners = [{ lat: p1.lat, lon: p1.lng }, { lat: p2.lat, lon: p2.lng }];
            this._changed();
        });
        $('btnPickerReset').addEventListener('click', () => { this._corners = [null, null]; this._changed(); });
        $('btnPickerClose').addEventListener('click', () => this.closePicker());
        $('btnMapsModalCancel').addEventListener('click', () => this.closePicker());
        ['mapsZoom', 'mapsElev', 'mapsLabels', 'mapsObstacles'].forEach(id => $(id).addEventListener('change', () => this._estimate()));
        $('btnMapsStart').addEventListener('click', () => this._startDownload());
    }

    _request() {
        return {
            bbox: this._bbox(),
            name: $('mapsName').value.trim(),
            max_zoom: Number($('mapsZoom').value),
            elev_zoom: Number($('mapsElev').value),
            labels: $('mapsLabels').checked,
            obstacles: $('mapsObstacles').checked,
        };
    }

    async _estimate() {
        const seq = ++this._estimateSeq;
        const el = $('mapsEstimate');
        const start = $('btnMapsStart');
        start.disabled = true;
        el.className = 'note';
        if (!this._bbox()) { el.textContent = 'Choose the area first (step 1).'; return; }
        if (this.status && this.status.mode !== 'auto') {
            el.className = 'note warn';
            el.textContent = 'Downloading needs internet: turn on "Use internet when available" in the panel.';
            return;
        }
        el.textContent = 'Counting tiles…';
        try {
            const est = await api.maps.estimate(this._request());
            if (seq !== this._estimateSeq) return;
            if (est.too_big) {
                el.className = 'note bad';
                el.textContent = `Too big: ${localeCount(est.total)} tiles (limit ${localeCount(est.limit)}). Choose a smaller area or lower the map detail.`;
                return;
            }
            const size = est.approx_mb >= 1024 ? `${(est.approx_mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(est.approx_mb))} MB`;
            el.textContent = `About ${size} (${localeCount(est.total)} tiles). Tiles already here are skipped.`;
            start.disabled = false;
            if (this.status && this.status.job && this.status.job.state === 'running') {
                el.textContent += ' Another download is running: this one starts when it finishes.';
            }
        } catch (err) {
            if (seq !== this._estimateSeq) return;
            el.className = 'note bad';
            el.textContent = err.message;
        }
    }

    async _startDownload() {
        $('btnMapsStart').disabled = true;
        try {
            const job = await api.maps.download(this._request());
            if (DEMO_MODE) {
                toast('Map download previewed. This browser demo does not store offline map areas.', 'info', 6000);
                this.closePicker();
                return;
            }
            if (job.state === 'queued') {
                toast(`"${job.name}" will download after the current one (number ${job.position} in line).`, 'info');
            } else {
                if (this.status) this.status.job = job;
                toast(`Downloading "${job.name}" in the background. Keep using the map and the other buttons.`, 'info');
            }
            this._corners = [null, null];
            $('mapsName').value = '';
            this.closePicker();
            await this.refresh();
            this._poll();
        } catch (err) {
            toast(err.message, 'error');
            $('btnMapsStart').disabled = false;
        }
    }

    // ===================================================== add from files

    openImport() {
        $('importModal').hidden = false;
        $('packStatus').textContent = '';
        $('demStatus').textContent = '';
    }

    closeImport() {
        $('importModal').hidden = true;
    }

    _jobStarted(job) {
        if (this.status) this.status.file_job = job;
        this.closeImport();
        this.refresh().then(() => this._poll());
    }

    async _browse(kind, input, statusEl) {
        statusEl.className = 'note';
        statusEl.textContent = kind === 'folder' ? 'Choose the map pack folder in the window that opened on the ground station…'
            : 'Choose the elevation file in the window that opened on the ground station…';
        try {
            const r = await api.maps.choose(kind);
            if (r.path) { input.value = r.path; statusEl.textContent = 'Chosen. Now press the button below.'; } else statusEl.textContent = '';
        } catch (err) {
            statusEl.className = 'note warn';
            statusEl.textContent = err.message;
        }
    }

    _bindImport() {
        $('btnImportClose').addEventListener('click', () => this.closeImport());
        $('importModal').addEventListener('click', (e) => { if (e.target === $('importModal')) this.closeImport(); });

        // Map pack
        $('btnPackBrowse').addEventListener('click', () => this._browse('folder', $('packPath'), $('packStatus')));
        $('btnPackImport').addEventListener('click', async () => {
            const path = $('packPath').value.trim();
            const st = $('packStatus');
            st.className = 'note';
            if (!path) { st.className = 'note warn'; st.textContent = 'Type the map pack folder\'s location (or Browse… on the ground station).'; return; }
            $('btnPackImport').disabled = true;
            st.textContent = 'Checking the map pack…';
            try {
                const job = await api.maps.importPack(path);
                $('packPath').value = '';
                toast(`Importing "${job.name}". Progress is shown in the Offline maps panel.`, 'info');
                this._jobStarted(job);
            } catch (err) {
                st.className = 'note bad';
                st.textContent = err.message;
            } finally {
                $('btnPackImport').disabled = false;
            }
        });

        // DEM / imagery file
        const fileInput = $('demFile');
        fileInput.addEventListener('change', () => {
            const f = fileInput.files[0];
            $('demFileLabel').textContent = f ? `${f.name} (${fmtBytes(f.size)})` : 'Choose a file from this device…';
            if (f) $('demPath').value = '';
        });
        $('btnDemBrowse').addEventListener('click', () => this._browse('file', $('demPath'), $('demStatus')));
        $('btnDemAdd').addEventListener('click', async () => {
            const st = $('demStatus');
            const f = fileInput.files[0];
            const path = $('demPath').value.trim();
            st.className = 'note';
            if (!f && !path) { st.className = 'note warn'; st.textContent = 'Choose a .tif file, or type where it is on the ground station.'; return; }
            const name = f ? f.name : path;
            if (!/\.(tif|tiff|mbtiles)$/i.test(name)) { st.className = 'note bad'; st.textContent = 'Choose a GeoTIFF elevation file (.tif or .tiff).'; return; }
            $('btnDemAdd').disabled = true;
            const bar = $('demUploadBar');
            try {
                let res;
                if (f) {
                    bar.hidden = false;
                    res = await api.maps.upload(f, (p) => {
                        bar.firstElementChild.style.width = `${Math.round(p * 100)}%`;
                        st.textContent = `Uploading ${f.name}… ${Math.round(p * 100)}%`;
                    });
                } else {
                    st.textContent = 'Reading the file…';
                    res = await api.maps.addDem(path);
                }
                fileInput.value = '';
                $('demFileLabel').textContent = 'Choose a file from this device…';
                $('demPath').value = '';
                if (res && res.imagery_file) {
                    toast(`Imagery file ${res.imagery_file} added.`, 'success');
                    this.closeImport();
                    this._afterChange();
                } else {
                    toast(`Adding elevation file "${res.name}". Progress is shown in the Offline maps panel.`, 'info');
                    if (res.coverage) this._showBox(res.coverage);
                    this._jobStarted(res);
                }
            } catch (err) {
                st.className = 'note bad';
                st.textContent = err.message;
            } finally {
                bar.hidden = true;
                bar.firstElementChild.style.width = '0';
                $('btnDemAdd').disabled = false;
            }
        });

        // Folder read in place
        $('btnMapsAddFolder').addEventListener('click', async () => {
            const path = $('mapsFolder').value.trim();
            if (!path) { toast('Type the folder\'s location on the ground station.', 'info'); return; }
            try {
                const info = await api.maps.addSource(path);
                $('mapsFolder').value = '';
                toast(`Map folder added (${[info.imagery && 'satellite', info.elevation && 'terrain'].filter(Boolean).join(' + ')}).`, 'success');
                this.closeImport();
                this._afterChange();
            } catch (err) {
                toast(err.message, 'error');
            }
        });
    }
}
