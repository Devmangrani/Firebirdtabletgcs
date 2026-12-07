// Aircraft agent mission panel. All requests go through the tablet server's
// /aircraft proxy; the tablet never connects directly to the aircraft agent.
import { toast } from './toast.js';

const $ = (id) => document.getElementById(id);

export class AircraftPanel {
    constructor(client = null, onStatus = null) {
        this.api = client;
        this.onStatus = onStatus; // told every new status (Missions gates Deploy on it)
        this.status = null;
        this.logTail = null;
        this._timer = 0;
        this._busy = false;
        this._showConfig = false;
        this._init();
        this._poll();
    }

    async _poll() {
        try {
            const result = await this.api.getAircraftStatus();
            this.status = result && typeof result.configured === 'boolean' ? result : null;
            const mission = this.status?.reachable && this.status.mission;
            if (mission?.run_id) {
                try {
                    const logs = await this.api.getAircraftLogTail(30);
                    this.logTail = logs && Array.isArray(logs.lines) ? logs : null;
                } catch (error) {
                    this.logTail = null;
                    console.warn('Aircraft mission log poll failed:', error);
                }
            } else this.logTail = null;
            this.render();
        } catch (error) {
            this.status = null;
            this.logTail = null;
            this.render();
            console.warn('Aircraft mission poll failed:', error);
        } finally {
            clearTimeout(this._timer);
            this._timer = setTimeout(() => this._poll(), this.status?.configured ? 3000 : 15000);
        }
    }

    refresh() { clearTimeout(this._timer); return this._poll(); }

    render() {
        const s = this.status;
        if (this.onStatus) this.onStatus(s);
        const configured = !!s?.configured;
        const cfg = $('acConfigRow');
        if (cfg) cfg.hidden = configured && !this._showConfig;
        const url = $('acUrlInput');
        if (url && document.activeElement !== url) url.value = s?.aircraft_url || '';
        const hint = $('acConfigHint');
        if (hint) hint.textContent = !s ? 'Tablet backend not reachable.' : !configured
            ? 'Set the Radxa aircraft agent address to enable this panel.'
            : `Connected via ${s.url_source === 'env' ? 'TABLET_AIRCRAFT_URL' : 'tablet setting'}.`;

        const mission = configured && s?.reachable ? s.mission : null;
        const state = !s ? 'OFFLINE' : !configured ? 'NOT_SET' : mission?.state || 'OFFLINE';
        const badge = $('acStateBadge');
        if (badge) {
            badge.textContent = state.replace(/_/g, ' ');
            badge.className = `ac-state ac-state-${state.toLowerCase()}`;
        }
        this._text('acPlanName', mission?.plan_name || '—');
        this._text('acRunId', mission?.run_id || '—');
        const recycle = $('acRecycleRow');
        if (recycle) {
            const n = mission?.recycle_count || 0;
            recycle.hidden = !(mission && mission.rc_recycle !== false && n > 0);
            this._text('acRecycle', `${n}× — flip RC low→high to re-execute; low to abort to LOITER`);
        }
        const version = s?.version;
        const sha = $('acSha');
        if (sha) {
            sha.textContent = version?.git_sha || '—';
            sha.classList.toggle('mismatch', s?.sha_match === false);
            sha.title = s ? `Aircraft checkout SHA (ground station: ${s.laptop_sha || 'unknown'})` : '';
        }
        const warn = $('acShaWarn');
        if (warn) warn.hidden = s?.sha_match !== false;
        const notReady = $('acNotReady');
        if (notReady) {
            notReady.hidden = !(version?.ready === false);
            notReady.textContent = version?.ready === false
                ? `NOT READY — ${(version.problems || []).join('; ')}. Fix STRIKE_AGENT_INTERPRETER on the aircraft and restart strike-agent.` : '';
        }
        this._renderLogs(state);
        const arm = $('acArmBtn'), start = $('acStartBtn'), abort = $('acAbortBtn');
        if (arm) {
            arm.textContent = state === 'ARMED' ? 'Disarm' : 'Arm';
            arm.disabled = this._busy || !((state === 'LOADED' && version?.ready !== false) || state === 'ARMED');
        }
        if (start) start.disabled = this._busy || state !== 'ARMED' || version?.ready === false;
        if (abort) abort.disabled = this._busy || state !== 'RUNNING';
    }

    _text(id, value) { const el = $(id); if (el) el.textContent = value; }

    _renderLogs(state) {
        const box = $('acLogBox'), banner = $('acGateBanner');
        if (!box || !banner) return;
        const lines = this.logTail?.lines || [];
        const stickToBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
        box.replaceChildren();
        box.hidden = !lines.length;
        for (const line of lines) {
            const row = document.createElement('div');
            row.textContent = line || ' ';
            if (line.includes('RC ABORT')) row.className = 'ac-log-abort';
            else if (line.includes('RC ARM GATE')) row.className = 'ac-log-gate';
            box.appendChild(row);
        }
        if (lines.length && stickToBottom) box.scrollTop = box.scrollHeight;
        const lastAbort = [...lines].reverse().find((l) => l.includes('RC ABORT') && l.includes('LOITER'));
        const lastGate = [...lines].reverse().find((l) => l.includes('RC ARM GATE'));
        const currentAbort = lastAbort && (!lastGate || lines.lastIndexOf(lastAbort) > lines.lastIndexOf(lastGate));
        if (currentAbort && state === 'RUNNING') {
            banner.textContent = 'RC abort — aircraft is in LOITER; flip RC low→high to re-execute the plan.';
            banner.className = 'ac-gate-banner abort'; banner.hidden = false;
        } else if (lastGate?.includes('PILOT CONSENT RECEIVED')) {
            banner.textContent = 'RC gate opened — pilot consent received; plan is executing.';
            banner.className = 'ac-gate-banner open'; banner.hidden = false;
        } else if (lastGate && state === 'RUNNING') {
            banner.textContent = `Waiting for RC consent — ${lastGate.trim()}`;
            banner.className = 'ac-gate-banner waiting'; banner.hidden = false;
        } else banner.hidden = true;
    }

    _init() {
        $('aircraftToggle')?.addEventListener('click', () => {
            const body = $('aircraftBody'), open = body.hidden;
            body.hidden = !open;
            $('aircraftPanel').classList.toggle('open', open);
            $('aircraftToggle').setAttribute('aria-expanded', String(open));
        });
        $('acGearBtn')?.addEventListener('click', (e) => {
            e.stopPropagation(); this._showConfig = !this._showConfig; this.render();
        });
        $('acUrlSaveBtn')?.addEventListener('click', () => this._saveUrl());
        $('acUrlInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._saveUrl(); });
        $('acArmBtn')?.addEventListener('click', () => this._toggleArm());
        $('acStartBtn')?.addEventListener('click', () => this._start());
        $('acAbortBtn')?.addEventListener('click', () => this._abort());
    }

    async _saveUrl() {
        const input = $('acUrlInput');
        const value = input?.value.trim() || '';
        if (value && !/^https?:\/\//i.test(value)) return toast('Use a full URL, such as http://192.168.1.42:8100', 'error');
        await this._do(() => this.api.setAircraftUrl(value), value ? 'Aircraft agent URL saved.' : 'Aircraft URL override cleared.', true);
    }
    async _toggleArm() {
        const m = this.status?.reachable ? this.status.mission : null;
        if (!m) return;
        const arming = m.state !== 'ARMED';
        if (arming && !window.confirm(`ARM plan "${m.plan_name}" on the aircraft?\nAn armed mission can be started.`)) return;
        await this._do(() => this.api.setAircraftArmed(arming), arming ? 'Aircraft mission armed.' : 'Aircraft mission disarmed.');
    }
    async _start() {
        const m = this.status?.reachable ? this.status.mission : null;
        if (!m || !window.confirm(`START the dive with plan "${m.plan_name}"?\nThe aircraft will fly the run-in now.`)) return;
        await this._do(() => this.api.startAircraftMission(), 'Dive started.');
    }
    async _abort() {
        if (!this.status?.reachable || this.status.mission?.state !== 'RUNNING') return;
        await this._do(() => this.api.abortAircraftMission(), 'Abort sent — the aircraft is recovering to LOITER.');
    }
    async _do(action, success, closeConfig = false) {
        this._busy = true; this.render();
        try {
            const result = await action();
            if (!result || typeof result !== 'object' || Array.isArray(result)) {
                throw new Error('The server returned an invalid response.');
            }
            if (result.state && this.status) this.status = { ...this.status, mission: result };
            toast(success, 'success');
            if (closeConfig) this._showConfig = false;
        } catch (error) { toast(error.message || 'Request failed.', 'error'); }
        finally { this._busy = false; this.render(); this.refresh(); }
    }
}
