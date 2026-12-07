// Left sidebar — telemetry, target, strike setup, plan, strike, missions, history.

import { CFG, STORAGE, GROUNDED_MSG, groundedWithNoTakeoff, loadPref, savePref } from '../config.js';
import { bearing } from '../core/geo.js';
import { fmtAlt, fmtDist, fmtHdg, fmtNum, fmtTime, esc } from '../core/format.js';

import { bindHold } from './hold.js';

const $ = (id) => document.getElementById(id);

/** Why a strike cannot be started right now ('' = it can). Shared with the mission dock. */
export function startBlocker(s) {
    if (!s.target) return 'Place a target first.';
    if (!s.plan || (s.planState && s.planState.state !== 'ok')) return 'Waiting for the plan points.';
    if (s.analysis && s.analysis.status === 'conflict') return 'The path hits terrain or an obstacle — fix the conflict first.';
    if (!s.link || s.link.ws !== 'open') return 'Backend not connected.';
    if (groundedWithNoTakeoff(s)) return GROUNDED_MSG;
    return '';
}

export class Sidebar {
    constructor(store, actions) {
        this.store = store;
        this.actions = actions;
        this.app = $('app');
        this._applySidebar(loadPref(STORAGE.sidebar, true));
        $('sidebarHandle').addEventListener('click', () => this._applySidebar(!this.app.classList.contains('sidebar-open')));

        this._bindTarget();
        this._bindSteppers();
        this._bindHints();
        this._bindPlan();
        this._bindRun();
        this._bindSettings();
        this._bindMissions();
        this._bindHistory();

        store.subscribe(['telemetry', 'link'], s => this._renderTelemetry(s));
        store.subscribe(['target', 'home', 'targetGroundAmsl', 'pathInfo', 'telemetry', 'mapAvailable'], s => this._renderTarget(s));
        store.subscribe(['params', 'analysis', 'target', 'suggestion', 'suggestState'], s => this._renderParams(s));
        store.subscribe(['plan', 'planState', 'settings', 'editMode', 'selectedPoint', 'target', 'params'], s => this._renderPlan(s));
        store.subscribe(['run', 'plan', 'planState', 'analysis', 'target', 'link', 'settings', 'telemetry'], s => this._renderRun(s));
        const s = store.get();
        this._renderTelemetry(s); this._renderTarget(s); this._renderParams(s); this._renderPlan(s); this._renderRun(s);
        store.subscribe(['missions', 'aircraft', 'lastSavedMission'], st => this._renderMissions(st));
        store.subscribe(['runs'], st => this._renderHistory(st));
        store.subscribe(['target', 'plan'], st => { $('btnSaveMission').disabled = !st.target || !st.plan; });
        this._renderMissions(s); this._renderHistory(s);
    }

    _applySidebar(open) {
        this.app.classList.toggle('sidebar-open', open);
        $('sidebarHandle').setAttribute('aria-expanded', String(open));
        savePref(STORAGE.sidebar, open);
    }

    // ---------------------------------------------------------- telemetry

    _renderTelemetry(s) {
        const t = s.telemetry || {};
        $('tAlt').textContent = fmtNum(t.altRel, 1);
        $('tGs').textContent = fmtNum(t.groundspeed, 1);
        $('tHdg').textContent = fmtHdg(t.heading);
        $('tClimb').textContent = Number.isFinite(t.climb) ? `${t.climb > 0 ? '+' : ''}${t.climb.toFixed(1)}` : '—';
        $('tAs').textContent = fmtNum(t.airspeed, 1, ' m/s');
        $('tGps').textContent = t.sats !== null && t.sats !== undefined ? `${t.sats} sats` : (t.fix || '—');

        const link = s.link || {};
        const chip = $('chipLink');
        let cls = 'warn';
        let text = 'Connecting';
        if (link.ws === 'open') {
            if (!t.ts) { cls = 'warn'; text = 'Waiting for aircraft'; }
            else if (link.stale) { cls = 'bad'; text = `No telemetry${Number.isFinite(link.ageS) ? ` · ${Math.round(link.ageS)}s` : ''}`; }
            else { cls = 'ok'; text = 'Demo aircraft'; }
        } else if (link.ws === 'closed') { cls = 'bad'; text = 'Demo offline'; }
        chip.className = `pill ${cls}`;
        chip.lastElementChild.textContent = text;

        const mode = $('chipMode');
        mode.textContent = t.mode || '--';
        mode.className = `pill ${t.mode ? 'accent' : ''}`;
        const armed = $('chipArmed');
        armed.textContent = t.armed ? 'Armed' : 'Disarmed';
        armed.className = `pill ${t.armed ? 'armed' : ''}`;
        const bat = $('chipBattery');
        bat.hidden = !Number.isFinite(t.battery);
        if (Number.isFinite(t.battery)) {
            bat.textContent = `Battery ${Math.round(t.battery)}%`;
            bat.className = `pill ${t.battery < 25 ? 'bad' : t.battery < 45 ? 'warn' : ''}`;
        }
    }

    // ------------------------------------------------------------- target

    _bindTarget() {
        const commit = () => {
            const lat = parseFloat($('inLat').value);
            const lon = parseFloat($('inLon').value);
            const alt = parseFloat($('inTAlt').value);
            if (![lat, lon, alt].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
                this._renderTarget(this.store.get());
                return;
            }
            this.actions.editTarget({ lat, lon, alt });
        };
        ['inLat', 'inLon', 'inTAlt'].forEach((id) => {
            $(id).addEventListener('change', commit);
            $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
        });
        // No target yet: type the coordinates (the only way when the map is offline).
        const setManual = () => {
            const lat = parseFloat($('inManLat').value);
            const lon = parseFloat($('inManLon').value);
            const alt = parseFloat($('inManAlt').value);
            if (![lat, lon].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
                $('targetEmptyText').textContent = 'Enter a valid latitude (−90 to 90) and longitude (−180 to 180).';
                $('targetEmptyText').classList.add('bad');
                return;
            }
            $('targetEmptyText').classList.remove('bad');
            this.actions.editTarget({ lat, lon, alt: Number.isFinite(alt) ? alt : 0 });
        };
        $('btnManualTarget').addEventListener('click', setManual);
        ['inManLat', 'inManLon', 'inManAlt'].forEach((id) => {
            $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') setManual(); });
        });
        $('btnSnapGround').addEventListener('click', () => this.actions.snapTargetToGround());
        $('btnClearTarget').addEventListener('click', () => this.actions.clearTarget());
    }

    _renderTarget(s) {
        const t = s.target;
        $('targetEmpty').hidden = !!t;
        if (!t && !$('targetEmptyText').classList.contains('bad')) {
            $('targetEmptyText').textContent = s.mapAvailable === false
                ? 'Map unavailable. Enter the target coordinates.'
                : 'Tap the map to place the target, or enter its coordinates.';
        }
        $('targetForm').hidden = !t;
        $('btnClearTarget').hidden = !t;
        $('setupCard').hidden = !t;
        $('planCard').hidden = !t;
        $('runCard').hidden = !t;
        if (!t) return;
        const active = document.activeElement;
        if (active !== $('inLat')) $('inLat').value = t.lat.toFixed(6);
        if (active !== $('inLon')) $('inLon').value = t.lon.toFixed(6);
        if (active !== $('inTAlt')) $('inTAlt').value = t.alt.toFixed(1);
        const g = s.home && Number.isFinite(s.home.ground) && Number.isFinite(s.targetGroundAmsl)
            ? s.targetGroundAmsl - s.home.ground : null;
        $('btnSnapGround').textContent = g !== null ? `${g.toFixed(1)} m` : '--';
        $('btnSnapGround').disabled = g === null;

        const tel = s.telemetry;
        const info = s.pathInfo;
        $('tgtAerial').textContent = info ? fmtDist(info.aerial) : '—';
        $('tgtPath').textContent = info ? fmtDist(info.toGo) : (s.analysis ? fmtDist(s.analysis.pathLength) : '—');
        $('tgtBearing').textContent = tel && Number.isFinite(tel.lat) ? fmtHdg(bearing(tel.lat, tel.lon, t.lat, t.lon)) : '—';
        $('tgtEta').textContent = info && info.gs > 2 ? fmtTime(info.toGo / info.gs) : '—';
    }

    // ------------------------------------------------------------ steppers

    _bindSteppers() {
        this.steppers = [...document.querySelectorAll('.stepper')];
        this.steppers.forEach((el) => {
            const key = el.dataset.key;
            const input = el.querySelector('input');
            const clamp = (v) => {
                const min = parseFloat(el.dataset.min);
                const max = parseFloat(el.dataset.max);
                if (el.dataset.wrap) return ((Math.round(v) % 360) + 360) % 360;
                return Math.min(max, Math.max(min, v));
            };
            const set = (v) => {
                const p = this.store.get().params;
                if (!Number.isFinite(v)) { input.value = p[key]; return; }
                const next = { ...p, [key]: clamp(v) };
                // A new heading is a new scenario: the terrain decides entry altitude
                // and dive angle again. Typing either one makes it the operator's.
                if (key === 'heading') { next.straight = false; next.entryAuto = true; next.diveAuto = true; }
                if (key === 'entryAlt') next.entryAuto = false;
                if (key === 'diveAngle') next.diveAuto = false;
                this.store.set({ params: next });
            };
            el.querySelectorAll('.stepper-row button').forEach((b) => {
                let timer = null;
                const stepOnce = () => set(this.store.get().params[key] + parseFloat(el.dataset.step) * parseFloat(b.dataset.d));
                // Tap = one step; press and hold = repeat.
                b.addEventListener('pointerdown', (e) => {
                    e.preventDefault();
                    stepOnce();
                    timer = setTimeout(function rep() { stepOnce(); timer = setTimeout(rep, 90); }, 420);
                });
                const stop = () => { clearTimeout(timer); timer = null; };
                b.addEventListener('pointerup', stop);
                b.addEventListener('pointerleave', stop);
                b.addEventListener('pointercancel', stop);
            });
            input.addEventListener('change', () => set(parseFloat(input.value)));
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
        });
    }

    _renderParams(s) {
        const p = s.params;
        this.steppers.forEach((el) => {
            const input = el.querySelector('input');
            if (document.activeElement !== input) input.value = String(Math.round(p[el.dataset.key] * 10) / 10);
        });
        const a = s.analysis;
        const sg = s.suggestion;
        const hint = (el, text, cls, isLink) => {
            el.textContent = text;
            el.className = `stepper-unit${cls ? ` ${cls}` : ''}${isLink ? ' is-link' : ''}`;
            el.disabled = !isLink;
        };

        // Dive angle
        if (!p.diveAuto) {
            const low = a && a.minAngle > 0.5 && p.diveAngle < a.minAngle;
            hint($('diveHint'), low ? `needs ${Math.ceil(a.minAngle)}° or more · tap for auto` : 'set by you · tap for auto', low ? 'bad' : '', true);
        } else if (s.suggestState === 'error') {
            hint($('diveHint'), 'auto · no terrain data, default', 'warn', false);
        } else if (sg && sg.warning) {
            hint($('diveHint'), `auto · ${sg.warning}`, 'warn', false);
        } else if (sg) {
            hint($('diveHint'), sg.minAngle > 0.5 ? `auto · terrain needs ${Math.ceil(sg.minAngle)}° or more` : 'auto · nothing on the dive line limits it', '', false);
        } else {
            hint($('diveHint'), s.suggestState === 'loading' ? 'auto · analysing terrain' : 'auto', '', false);
        }

        // Entry altitude
        if (!p.entryAuto) {
            const low = a && Number.isFinite(a.minEntryAlt) && p.entryAlt < a.minEntryAlt;
            hint($('entryHint'), low ? `needs ${Math.round(a.minEntryAlt)} m or more · tap for auto` : 'set by you · tap for auto', low ? 'bad' : '', true);
        } else if (s.suggestState === 'error') {
            hint($('entryHint'), 'auto · no terrain data, default', 'warn', false);
        } else if (sg) {
            hint($('entryHint'), sg.entryBasis === 'peak' && sg.peak !== null
                ? `auto · highest ground ${Math.round(sg.peak)} m (${sg.peakWhere === 'run-in' ? 'on the run-in' : 'near the target'}) + ${CFG.peakClearance} m`
                : `auto · ${CFG.minDiveHeight} m above the target`, '', false);
        } else {
            hint($('entryHint'), s.suggestState === 'loading' ? 'auto · analysing terrain' : 'auto', '', false);
        }

        if (a) {
            const st = $('setupStatus');
            st.textContent = { clear: 'Clear', marginal: 'Low clearance', conflict: 'Conflict' }[a.status] || '';
            st.className = `badge ${a.status}`;
        }
    }

    flashParams(keys) {
        this.steppers.forEach((el) => {
            if (!keys.includes(el.dataset.key)) return;
            el.classList.remove('flash');
            void el.offsetWidth;
            el.classList.add('flash');
        });
    }

    _bindHints() {
        $('diveHint').addEventListener('click', () => { if (!this.store.get().params.diveAuto) this.actions.setAuto('dive'); });
        $('entryHint').addEventListener('click', () => { if (!this.store.get().params.entryAuto) this.actions.setAuto('entry'); });
    }

    // ---------------------------------------------------------------- plan

    _bindPlan() {
        $('btnStraight').addEventListener('click', () => {
            const p = this.store.get().params;
            if (!p.straight) this.store.set({ params: { ...p, straight: true } });
        });
        $('btnAddPoint').addEventListener('click', () => {
            const s = this.store.get();
            this.store.set({ editMode: s.editMode === 'addPoint' ? 'target' : 'addPoint' });
        });
        $('btnResetPlan').addEventListener('click', () => this.actions.resetPlan());
        $('btnDeletePoint').addEventListener('click', () => this.actions.deletePoint());
    }

    _renderPlan(s) {
        const ps = s.planState || {};
        const st = $('planStatus');
        const plan = s.plan;
        st.textContent = ps.state === 'loading' ? 'Updating' : ps.state === 'error' ? 'Error' : plan ? `${plan.waypoints.filter(w => w.editable).length} pts` : '';
        st.className = `badge ${ps.state === 'loading' ? 'loading' : ps.state === 'error' ? 'error' : 'ok'}`;
        const note = $('planNote');
        note.className = 'note';
        if (ps.state === 'error') {
            note.textContent = ps.message;
            note.className = 'note bad';
        } else if (plan) {
            const parts = [];
            if (ps.edited) {
                parts.push('Edited run-in: these points are flown as shown.');
            } else if (ps.straight) {
                parts.push('Straight in from the aircraft (straight planner): the heading follows the aircraft. The script re-plans from where it is after take-off.');
            } else {
                parts.push('Run-in for the chosen heading. The script re-plans it from where the aircraft is after take-off; edit a point to fly this exact route.');
            }
            if (ps.straightNote) {
                parts.push(`Straight in not possible: ${ps.straightNote}.`);
                note.className = 'note warn';
            }
            if (ps.source === 'stand_in') parts.push('No aircraft position yet: the run-in starts from a stand-in point.');
            parts.push(s.editMode === 'addPoint' ? 'Tap the map to add a point on the run-in.' : 'Drag a green point to edit the run-in.');
            note.textContent = parts.join(' ');
        } else {
            note.textContent = '';
        }
        const straight = $('btnStraight');
        straight.setAttribute('aria-pressed', String(!!s.params.straight && !ps.edited));
        straight.disabled = !s.target;
        const add = $('btnAddPoint');
        add.setAttribute('aria-pressed', String(s.editMode === 'addPoint'));
        add.disabled = !plan;
        $('btnResetPlan').disabled = !s.target;
        $('btnDeletePoint').hidden = s.selectedPoint === null || s.selectedPoint === undefined || !plan;
    }

    // ----------------------------------------------------------------- run

    _bindRun() {
        bindHold($('btnStart'), () => this.actions.startRun());
        $('btnAbort').addEventListener('click', () => this.actions.abortRun());
    }

    _renderRun(s) {
        const run = s.run;
        const active = run && (run.status === 'running' || run.status === 'queued');
        const st = $('runStatus');
        st.textContent = run ? run.status : '';
        st.className = `badge ${active ? 'running' : run && run.status === 'succeeded' ? 'ok' : run ? 'error' : ''}`;
        $('btnAbort').hidden = !active;
        $('btnStart').hidden = !!active;
        const btn = $('btnStart');
        const why = startBlocker(s);
        btn.disabled = !!why;
        $('runHint').textContent = active
            ? `Strike running (${run.id.slice(0, 8)}). ABORT recovers the aircraft to LOITER.`
            : why || 'Hold the button for 1.5 s to start the strike script with this plan.';
    }

    // ------------------------------------------------------------ missions

    _bindMissions() {
        const save = () => {
            const raw = $('missionName').value.trim();
            if (!raw) { $('missionName').focus(); return; }
            this.actions.saveMission(raw).then((ok) => { if (ok) $('missionName').value = ''; });
        };
        $('btnSaveMission').addEventListener('click', save);
        $('missionName').addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
        $('missionList').addEventListener('click', (e) => {
            const b = e.target.closest('button[data-act]');
            if (!b) return;
            const name = b.dataset.name;
            if (b.dataset.act === 'load') this.actions.loadMission(name);
            else if (b.dataset.act === 'deploy') this.actions.deployMission(name);
            else if (b.dataset.act === 'delete') {
                if (b.dataset.confirm) this.actions.deleteMission(name);
                else { b.dataset.confirm = '1'; b.textContent = 'Confirm'; setTimeout(() => { delete b.dataset.confirm; b.textContent = 'Delete'; }, 3000); }
            }
        });
    }

    _renderMissions(s) {
        const list = s.missions || [];
        $('missionCount').textContent = list.length ? String(list.length) : '';
        // Deploy needs the aircraft Radxa's agent connected (Aircraft mission panel).
        const ac = s.aircraft;
        const canDeploy = !!(ac && ac.configured && ac.reachable);
        const deployTitle = canDeploy ? 'Send this mission to the aircraft Radxa (it arrives disarmed)'
            : !ac || !ac.configured ? 'Set the aircraft Radxa address in Aircraft mission first'
            : 'The aircraft Radxa is not connected';
        $('missionList').innerHTML = list.length ? list.map((m) => {
            const c = m.config || {};
            const net = String(c.net || '').split(',').map(Number);
            const where = net.length >= 2 && net.every(Number.isFinite) ? `${net[0].toFixed(5)}, ${net[1].toFixed(5)}` : '';
            const hdg = Number.isFinite(c.heading) ? `${String(Math.round(c.heading)).padStart(3, '0')}°` : '--';
            const fresh = m.name === s.lastSavedMission;
            return `<div class="item mission-item${fresh ? ' item-fresh' : ''}">
                <div class="item-main"><span class="item-title">${esc(m.name)}${fresh ? ' <span class="tag-new">Saved</span>' : ''}</span>
                <span class="item-sub">${esc(where)} · ${hdg} · ${Math.round(c.dive_angle || 0)}° · ${Math.round(c.entry_alt || 0)} m</span></div>
                <button type="button" class="btn" data-act="load" data-name="${esc(m.name)}">Load</button>
                <button type="button" class="btn btn-primary" data-act="deploy" data-name="${esc(m.name)}"${canDeploy ? '' : ' aria-disabled="true"'} title="${esc(deployTitle)}">Deploy</button>
                <button type="button" class="btn btn-danger" data-act="delete" data-name="${esc(m.name)}">Delete</button>
            </div>`;
        }).join('') : '<p class="empty">No missions yet. Confirm a mission to save it here.</p>';
    }

    // ------------------------------------------------------------- history

    _bindHistory() {
        $('btnRefreshRuns').addEventListener('click', () => this.actions.refreshRuns());
        // Clearing is not undoable from here: the first tap asks, the second does it.
        const clear = $('btnClearRuns');
        let armed = null;
        const disarm = () => { clearTimeout(armed); armed = null; clear.textContent = 'Clear'; };
        clear.addEventListener('click', () => {
            if (armed) { disarm(); this.actions.clearRuns(); return; }
            clear.textContent = 'Tap again to clear';
            armed = setTimeout(disarm, 3500);
        });
        $('runList').addEventListener('click', (e) => {
            const b = e.target.closest('button[data-run]');
            if (b) this.actions.showRunLog(b.dataset.run);
        });
        $('btnLogClose').addEventListener('click', () => this.actions.closeRunLog());
        $('logModal').addEventListener('click', (e) => { if (e.target === $('logModal')) this.actions.closeRunLog(); });
        $('btnLogRefresh').addEventListener('click', () => this.actions.refreshRunLog());
    }

    _renderHistory(s) {
        const runs = s.runs || [];
        $('btnClearRuns').hidden = !runs.length;
        if (!runs.length) { $('runList').innerHTML = '<p class="empty">No runs yet.</p>'; return; }
        $('runList').innerHTML = runs.map((r) => {
            const when = r.created_at ? new Date(r.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
            const c = r.config || {};
            const hdg = Number.isFinite(c.heading) ? `${String(Math.round(c.heading)).padStart(3, '0')}°` : '';
            return `<button type="button" class="item" data-run="${esc(r.id)}">
                <span class="item-main"><span class="item-title">${esc(when)}</span>
                <span class="item-sub">${esc(r.id.slice(0, 8))} · ${hdg} · ${Math.round(c.dive_angle || 0)}° · ${Math.round(c.entry_alt || 0)} m</span></span>
                <span class="badge ${esc(r.status)}">${esc(r.status)}</span>
            </button>`;
        }).join('');
    }

    /** Fill the log modal: status, parsed result lines, log tail. */
    renderRunLog(run, text) {
        $('logModal').hidden = false;
        $('logTitle').textContent = `Run ${run.id.slice(0, 8)}`;
        $('logStatus').textContent = run.status;
        $('logStatus').className = `badge ${run.status}`;
        const lines = (text || '').split('\n');
        const find = (re) => { const l = lines.find(x => re.test(x)); return l ? l.replace(re, '').trim() : null; };
        const rows = [];
        const result = find(/^RESULT:\s*/);
        if (result) rows.push(['Result', result]);
        const miss = find(/^Miss \(horiz\)\s*:\s*/);
        if (miss) rows.push(['Miss', miss]);
        const abort = lines.find(x => /^ABORT/.test(x));
        if (abort) rows.push(['Abort', abort.replace(/^ABORT\s*/, '')]);
        if (run.exit_code !== null && run.exit_code !== undefined) rows.push(['Exit code', String(run.exit_code)]);
        $('logSummary').innerHTML = rows.map(([k, v]) => `<div class="row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
        const pre = $('logText');
        pre.textContent = text || 'No output yet.';
        pre.scrollTop = pre.scrollHeight;
    }

    hideRunLog() { $('logModal').hidden = true; }

    // ------------------------------------------------------------ settings

    _bindSettings() {
        const modal = $('settingsModal');
        const open = () => {
            const st = this.store.get().settings;
            $('setConn').value = st.conn;
            $('setTurn').value = st.turnRadius;
            $('setMargin').value = st.margin;
            $('setNoTakeoff').checked = !!st.noTakeoff;
            modal.hidden = false;
        };
        $('btnSettings').addEventListener('click', open);
        $('btnSettingsCancel').addEventListener('click', () => { modal.hidden = true; });
        modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
        $('btnSettingsSave').addEventListener('click', () => {
            const turn = parseFloat($('setTurn').value);
            const margin = parseFloat($('setMargin').value);
            this.actions.updateSettings({
                conn: $('setConn').value.trim() || CFG.run.conn,
                turnRadius: Number.isFinite(turn) && turn >= 50 ? turn : CFG.turnRadius,
                margin: Number.isFinite(margin) && margin >= 0 ? margin : CFG.margin,
                noTakeoff: $('setNoTakeoff').checked,
            });
            modal.hidden = true;
        });
    }
}
