// Mission dock — the three things done once the plan looks right, always in
// reach on the map: Confirm (locks the mission so nothing changes), Clear all,
// and Hold to strike. Clear and strike do exactly what the side panel's Clear
// and "Hold to start strike" do (same actions, same 1.5 s hold).

import { bindHold } from './hold.js';
import { startBlocker } from './sidebar.js';

const $ = (id) => document.getElementById(id);

export class MissionDock {
    constructor(store, actions) {
        this.store = store;
        this.actions = actions;
        this.el = {
            root: $('missionDock'), confirm: $('btnConfirm'), confirmText: $('btnConfirmText'), clear: $('btnClearAll'),
            start: $('btnDockStart'), abort: $('btnDockAbort'), hint: $('dockHint'),
        };
        this.el.confirm.addEventListener('click', () => this.actions.toggleLock());
        this.el.clear.addEventListener('click', () => this.actions.clearMission());
        this.el.abort.addEventListener('click', () => this.actions.abortRun());
        bindHold(this.el.start, () => this.actions.startRun());
        store.subscribe(['target', 'plan', 'planState', 'analysis', 'suggestState', 'dragging', 'locked', 'run', 'link', 'settings', 'telemetry'], (s) => this.render(s));
        this.render(store.get());
    }

    render(s) {
        const e = this.el;
        const on = !!s.target;
        e.root.classList.toggle('is-on', on);
        e.root.inert = !on;
        e.root.classList.toggle('locked', !!s.locked);

        const ready = !!s.plan && s.planState && s.planState.state === 'ok' && s.suggestState !== 'loading' && !s.dragging;
        e.confirm.setAttribute('aria-pressed', String(!!s.locked));
        e.confirm.disabled = !s.locked && !ready;
        e.confirmText.textContent = s.locked ? 'Confirmed' : 'Confirm mission';
        e.confirm.title = s.locked ? 'Mission is locked. Tap to unlock and edit.' : 'Lock the target, heading, entry altitude, dive angle and route.';

        const run = s.run;
        const active = !!run && (run.status === 'running' || run.status === 'queued');
        e.abort.hidden = !active;
        e.start.hidden = active;
        e.clear.disabled = false;

        const why = startBlocker(s);
        e.start.disabled = !!why;
        e.hint.textContent = active ? 'Strike running. Abort recovers the aircraft to LOITER.'
            : s.locked ? (why || 'Mission locked. Hold the green button to strike.')
            : !ready ? 'Waiting for the plan and terrain analysis…'
            : (why || 'Confirm to lock the mission, then hold to strike.');
        e.hint.classList.toggle('warn', !active && !!why && !!s.locked);
    }
}
