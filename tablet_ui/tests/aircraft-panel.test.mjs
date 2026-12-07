// Aircraft mission panel: direct tablet API payloads and guarded mission controls.
import test from 'node:test';
import assert from 'node:assert/strict';

import { AircraftPanel } from '../static/js/ui/aircraft-panel.js';

class Element {
    constructor(id = '') {
        this.id = id;
        this.hidden = false;
        this.disabled = false;
        this.value = '';
        this.textContent = '';
        this.className = '';
        this.title = '';
        this.attributes = {};
        this.listeners = new Map();
        this.children = [];
        this.scrollTop = 0;
        this.clientHeight = 100;
        this.scrollHeight = 100;
        this.classList = {
            add: (name) => this._classes(new Set([...this._classes(), name])),
            remove: (name) => { const classes = this._classes(); classes.delete(name); this._classes(classes); },
            contains: (name) => this._classes().has(name),
            toggle: (name, force) => {
                const classes = this._classes();
                const enabled = force === undefined ? !classes.has(name) : force;
                if (enabled) classes.add(name); else classes.delete(name);
                this._classes(classes);
                return enabled;
            },
        };
    }

    _classes(value) {
        if (value) this.className = [...value].join(' ');
        return new Set(this.className.split(/\s+/).filter(Boolean));
    }

    addEventListener(type, handler) {
        const listeners = this.listeners.get(type) || [];
        listeners.push(handler);
        this.listeners.set(type, listeners);
    }

    async click() {
        const event = { target: this, stopPropagation() {} };
        await Promise.all((this.listeners.get('click') || []).map((listener) => listener(event)));
    }

    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
    replaceChildren() { this.children = []; }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    get firstElementChild() { return this.children[0] || null; }
    remove() {
        if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    }
}

function installDom() {
    const ids = [
        'aircraftToggle', 'aircraftBody', 'aircraftPanel', 'acGearBtn', 'acUrlSaveBtn',
        'acUrlInput', 'acArmBtn', 'acStartBtn', 'acAbortBtn', 'acConfigRow',
        'acConfigHint', 'acStateBadge', 'acPlanName', 'acRunId', 'acRecycleRow',
        'acRecycle', 'acSha', 'acShaWarn', 'acNotReady', 'acLogBox', 'acGateBanner',
        'toasts',
    ];
    const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
    elements.aircraftBody.hidden = true;
    const previous = {
        document: globalThis.document,
        window: globalThis.window,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
    };
    globalThis.document = {
        activeElement: null,
        getElementById: (id) => elements[id] || null,
        createElement: () => new Element(),
    };
    globalThis.window = { confirm: () => true };
    globalThis.setTimeout = () => 1;
    globalThis.clearTimeout = () => {};
    return {
        elements,
        restore() {
            for (const [name, value] of Object.entries(previous)) {
                if (value === undefined) delete globalThis[name];
                else globalThis[name] = value;
            }
        },
    };
}

const readyStatus = (mission) => ({
    configured: true,
    reachable: true,
    aircraft_url: 'http://192.168.1.42:8100',
    url_source: 'ui',
    laptop_sha: 'ground',
    sha_match: false,
    mission,
    version: { git_sha: 'aircraft', ready: true, problems: [] },
});

test('polls raw tablet API payloads and keeps URL settings reachable when configured', async () => {
    const dom = installDom();
    try {
        const mission = { state: 'LOADED', plan_name: 'Demo', run_id: null };
        const api = {
            getAircraftStatus: async () => readyStatus(mission),
            getAircraftLogTail: async () => ({ run_id: null, lines: [] }),
        };
        const panel = new AircraftPanel(api);
        await panel.refresh();

        assert.equal(dom.elements.acStateBadge.textContent, 'LOADED');
        assert.equal(dom.elements.acPlanName.textContent, 'Demo');
        assert.equal(dom.elements.acArmBtn.disabled, false);
        assert.equal(dom.elements.acStartBtn.disabled, true);
        assert.equal(dom.elements.acShaWarn.hidden, false);
        assert.equal(dom.elements.acConfigRow.hidden, true);

        await dom.elements.acGearBtn.click();
        assert.equal(dom.elements.acConfigRow.hidden, false);
        await dom.elements.aircraftToggle.click();
        assert.equal(dom.elements.aircraftBody.hidden, false);
        assert.equal(dom.elements.aircraftToggle.getAttribute('aria-expanded'), 'true');
    } finally {
        dom.restore();
    }
});

test('arm, disarm, start, and abort follow the aircraft state; abort needs no confirmation', async () => {
    const dom = installDom();
    try {
        let mission = { state: 'LOADED', plan_name: 'Demo', run_id: null };
        let logs = [];
        let confirmations = 0;
        globalThis.window.confirm = () => { confirmations += 1; return true; };
        const api = {
            getAircraftStatus: async () => readyStatus(mission),
            getAircraftLogTail: async () => ({ run_id: mission.run_id, lines: logs }),
            setAircraftArmed: async (armed) => {
                mission = { ...mission, state: armed ? 'ARMED' : 'LOADED' };
                return mission;
            },
            startAircraftMission: async () => {
                mission = { ...mission, state: 'RUNNING', run_id: 'run-1' };
                logs = ['RC ARM GATE: waiting for pilot consent'];
                return mission;
            },
            abortAircraftMission: async () => {
                mission = { ...mission, state: 'LOADED' };
                return mission;
            },
        };
        const panel = new AircraftPanel(api);
        await panel.refresh();

        await dom.elements.acArmBtn.click();
        assert.equal(mission.state, 'ARMED');
        assert.equal(dom.elements.acArmBtn.textContent, 'Disarm');
        await dom.elements.acArmBtn.click();
        assert.equal(mission.state, 'LOADED');
        await dom.elements.acArmBtn.click();
        await dom.elements.acStartBtn.click();
        assert.equal(mission.state, 'RUNNING');
        assert.equal(dom.elements.acAbortBtn.disabled, false);
        assert.match(dom.elements.acGateBanner.textContent, /Waiting for RC consent/);
        assert.equal(dom.elements.acLogBox.hidden, false);

        await dom.elements.acAbortBtn.click();
        assert.equal(mission.state, 'LOADED');
        assert.equal(dom.elements.acAbortBtn.disabled, true);
        assert.equal(confirmations, 3); // Arm, re-arm, and Start; Disarm and Abort are immediate.
    } finally {
        dom.restore();
    }
});

test('rejects malformed agent URLs and disables controls after the backend goes offline', async () => {
    const dom = installDom();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        let saved = 0;
        const api = {
            getAircraftStatus: async () => readyStatus({ state: 'LOADED', plan_name: 'Demo' }),
            setAircraftUrl: async () => { saved += 1; },
        };
        const panel = new AircraftPanel(api);
        await panel.refresh();

        dom.elements.acUrlInput.value = 'radxa:8100';
        await dom.elements.acUrlSaveBtn.click();
        assert.equal(saved, 0);

        api.getAircraftStatus = async () => { throw new Error('backend unavailable'); };
        await panel.refresh();
        assert.equal(dom.elements.acStateBadge.textContent, 'OFFLINE');
        assert.equal(dom.elements.acArmBtn.disabled, true);
        assert.equal(dom.elements.acStartBtn.disabled, true);
        assert.equal(dom.elements.acAbortBtn.disabled, true);
    } finally {
        console.warn = originalWarn;
        dom.restore();
    }
});
