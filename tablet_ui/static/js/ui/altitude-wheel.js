// Entry-altitude wheel — an iPad-style vertical picker, shown on the right of the
// screen, above the elevation profile, once a target exists.
//
// It shows the current entry altitude (params.entryAlt). While the altitude is
// "auto" that is the value the terrain suggests for the chosen heading, and the
// wheel turns to the new suggestion whenever it changes. Turning the wheel sets
// the altitude by hand (like the stepper); "Auto" hands it back to the terrain.
// Rows below the minimum the profile needs to clear the ground are red.
//
// Scrolling is the browser's own (momentum + scroll-snap on touch, the mouse
// wheel, drag with a mouse); the value is committed when the wheel settles, so
// a flick does not re-plan on every row it passes.

import { wheelMin, wheelCount, valueAtIndex, indexOfValue, wheelLayout, rowLook, WHEEL_STEP, WHEEL_MAX } from '../core/wheel.js';

const $ = (id) => document.getElementById(id);
const SETTLE_MS = 130;       // quiet time after the last scroll event = "settled"
const ACTIVE_MS = 250;       // after this long without scrolling, external updates may move the wheel
const GAP = 12;              // px, same as --gap in app.css
const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

export class AltitudeWheel {
    constructor(store, actions) {
        this.store = store;
        this.actions = actions;
        this.el = {
            root: $('altWheel'), scroll: $('wheelScroll'), value: $('wheelValue'), auto: $('btnWheelAuto'),
        };
        this.min = null;          // lowest height currently built
        this.item = 36;           // row height, px
        this.items = [];
        this.layout = { show: false, rows: 5, item: 36, compact: false };
        this._touching = false;   // a finger or the mouse is on the wheel
        this._lastScroll = 0;
        this._settleTimer = 0;
        this._prog = false;       // the scroll in progress was started by us
        this._progTimer = 0;
        this._raf = 0;
        this._sel = -1;
        this._low = -1;
        this._drag = null;
        this._wasDrag = false;
        this._aim = null;         // row a tap / key / mouse-wheel notch is heading for
        this._fling = 0;          // rAF id of a mouse-drag fling
        this._userActive = false; // the operator is turning the wheel (the label follows the middle row)

        this._bind();
        store.subscribe(['target', 'params', 'analysis', 'suggestState', 'locked'], () => this._render());
        this._relayout();
        this._render();
    }

    // ---------------------------------------------------------- events

    _bind() {
        const sc = this.el.scroll;
        sc.addEventListener('scroll', () => {
            this._lastScroll = performance.now();
            this._queueVisuals();
            this._armSettle();
        }, { passive: true });

        // The operator takes over: forget any scroll we started ourselves.
        sc.addEventListener('wheel', (e) => {
            this._prog = false;
            this._userActive = true;
            this._stopFling();
            // A notched mouse wheel jumps 100 px per click: glide two rows per
            // click instead. Trackpads (small, continuous deltas) scroll natively.
            if (e.deltaMode === 1 || Math.abs(e.deltaY) >= 50) {
                e.preventDefault();
                const cur = this._aim !== null ? this._aim : Math.round(sc.scrollTop / this.item);
                const rows = Math.max(1, Math.round(Math.abs(e.deltaY) / (e.deltaMode === 1 ? 1.5 : 50))) ;
                this._goto(cur + Math.sign(e.deltaY) * rows);
            }
        }, { passive: false });
        sc.addEventListener('touchstart', () => { this._aim = null; this._prog = false; this._touching = true; this._userActive = true; }, { passive: true });
        const touchEnd = () => { this._touching = false; this._armSettle(); };
        sc.addEventListener('touchend', touchEnd, { passive: true });
        sc.addEventListener('touchcancel', touchEnd, { passive: true });

        // Mouse: drag the wheel (touch and the mouse wheel scroll natively).
        sc.addEventListener('pointerdown', (e) => {
            this._prog = false;
            this._userActive = true;
            if (e.pointerType !== 'mouse' || e.button !== 0) return;
            this._stopFling();
            this._drag = { y: e.clientY, top: sc.scrollTop, moved: 0, v: 0, lastY: e.clientY, lastT: performance.now() };
            this._touching = true;
            sc.style.scrollSnapType = 'none';
            sc.classList.add('grabbing');
            try { sc.setPointerCapture(e.pointerId); } catch (_) { /* still works */ }
        });
        sc.addEventListener('pointermove', (e) => {
            if (!this._drag) return;
            const dy = e.clientY - this._drag.y;
            this._drag.moved = Math.max(this._drag.moved, Math.abs(dy));
            sc.scrollTop = this._drag.top - dy;
            const now = performance.now();
            const dt = now - this._drag.lastT;
            if (dt > 0) {
                const inst = (this._drag.lastY - e.clientY) / dt;            // px per ms, positive = towards higher rows
                this._drag.v = this._drag.v * 0.6 + inst * 0.4;              // smoothed
                this._drag.lastY = e.clientY;
                this._drag.lastT = now;
            }
        });
        const endDrag = (e) => {
            if (!this._drag) return;
            const d = this._drag;
            this._wasDrag = d.moved > 4;
            this._drag = null;
            this._touching = false;
            sc.classList.remove('grabbing');
            try { sc.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
            const idle = performance.now() - d.lastT;
            if (Math.abs(d.v) > 0.25 && idle < 80 && !reducedMotion()) this._coast(d.v);   // let go while moving: coast
            else { sc.style.scrollSnapType = ''; this._goto(Math.round(sc.scrollTop / this.item)); }
        };
        sc.addEventListener('pointerup', endDrag);
        sc.addEventListener('pointercancel', endDrag);

        // Tap a row to bring it to the middle.
        sc.addEventListener('click', (e) => {
            if (this._wasDrag) { this._wasDrag = false; return; }
            // The mouse is captured by the wheel, so e.target is the wheel itself:
            // find the row under the pointer instead.
            const hit = document.elementFromPoint(e.clientX, e.clientY);
            const row = hit && hit.closest ? hit.closest('.wheel-item') : null;
            if (row) this._goto(Number(row.dataset.i));
        });

        sc.addEventListener('keydown', (e) => {
            const i = Math.round(sc.scrollTop / this.item);
            const last = this.items.length - 1;
            const to = { ArrowUp: i - 1, ArrowDown: i + 1, PageUp: i - 10, PageDown: i + 10, Home: 0, End: last }[e.key];
            if (to === undefined) return;
            e.preventDefault();
            this._goto(Math.max(0, Math.min(last, to)));
        });

        this.el.auto.addEventListener('click', () => {
            if (!this.store.get().params.entryAuto) this.actions.setAuto('entry');
        });

        // Room for the wheel = what is left above the elevation profile.
        const sheet = $('sheet');
        if (sheet && 'ResizeObserver' in window) new ResizeObserver(() => this._relayout()).observe(sheet);
        window.addEventListener('resize', () => this._relayout());
        window.addEventListener('orientationchange', () => this._relayout());
    }

    /** Mouse drag released at speed `v` (px/ms): coast and slow down, then land on a row. */
    _coast(v) {
        const sc = this.el.scroll;
        let last = performance.now();
        const step = (now) => {
            const dt = Math.min(32, now - last);
            last = now;
            sc.scrollTop += v * 0.8 * dt;
            v *= Math.pow(0.9, dt / 16.7);
            const edge = sc.scrollTop <= 0 || sc.scrollTop >= sc.scrollHeight - sc.clientHeight - 1;
            if (Math.abs(v) < 0.04 || edge) {
                this._fling = 0;
                sc.style.scrollSnapType = '';
                this._goto(Math.round(sc.scrollTop / this.item));
                return;
            }
            this._fling = requestAnimationFrame(step);
        };
        this._userActive = true;
        this._fling = requestAnimationFrame(step);
    }

    _stopFling() {
        if (!this._fling) return;
        cancelAnimationFrame(this._fling);
        this._fling = 0;
        this.el.scroll.style.scrollSnapType = '';
    }

    _armSettle() {
        clearTimeout(this._settleTimer);
        this._settleTimer = setTimeout(() => this._settle(), SETTLE_MS);
    }

    /** The wheel stopped: take the row in the middle as the new entry altitude. */
    _settle() {
        if (this._prog) {                       // our own scroll, not the operator's
            this._prog = false;
            clearTimeout(this._progTimer);
            this._queueVisuals();
            return;
        }
        if (this._touching || this.min === null) return;
        this._aim = null;
        const idx = Math.round(this.el.scroll.scrollTop / this.item);
        this.actions.setEntryAlt(valueAtIndex(idx, this.min));
        this._userActive = false;
    }

    _active() {
        return this._touching || performance.now() - this._lastScroll < ACTIVE_MS;
    }

    // ---------------------------------------------------------- layout

    _relayout() {
        const sheet = $('sheet');
        const space = sheet ? Math.max(0, window.innerHeight - sheet.getBoundingClientRect().top) : 64;
        const l = wheelLayout({ viewH: window.innerHeight, sheetSpace: space, gap: GAP });
        this.layout = l;
        const r = this.el.root;
        r.style.setProperty('--wheel-rows', String(l.rows));
        r.style.setProperty('--wheel-item', `${l.item}px`);
        r.classList.toggle('compact', l.compact);
        if (l.item !== this.item) {
            this.item = l.item;
            if (this.min !== null) this._applyScroll(this.store.get().params.entryAlt, true);
        }
        this._setShown();
    }

    _setShown() {
        const on = !!this.store.get().target && this.layout.show;
        this.el.root.classList.toggle('is-on', on);
        this.el.root.inert = !on;
        this.el.root.setAttribute('aria-hidden', String(!on));
    }

    // ---------------------------------------------------------- render

    _render() {
        const s = this.store.get();
        const t = s.target;
        this._setShown();
        if (!t) return;

        const min = wheelMin(t.alt);
        if (min !== this.min) this._build(min);

        const p = s.params;
        const busy = p.entryAuto && s.suggestState !== 'ok' && s.suggestState !== 'error';
        this.el.root.classList.toggle('busy', busy);
        const auto = this.el.auto;
        auto.setAttribute('aria-pressed', String(!!p.entryAuto));
        auto.textContent = !p.entryAuto ? 'Reset' : busy ? 'Analysing' : s.suggestState === 'error' ? 'Default' : 'Auto';
        auto.title = !p.entryAuto ? 'Set by you. Tap to hand the entry altitude back to the terrain.' : 'Entry altitude follows the terrain.';
        auto.disabled = !!p.entryAuto;
        this.el.root.classList.toggle('locked', !!s.locked);
        this.el.scroll.inert = !!s.locked;

        if (!this._active()) {
            this._applyScroll(p.entryAlt, false);
            this.el.value.textContent = String(Math.round(p.entryAlt));
        }
        const sc = this.el.scroll;
        sc.setAttribute('aria-valuenow', String(Math.round(p.entryAlt)));
        sc.setAttribute('aria-valuetext', `${Math.round(p.entryAlt)} metres`);

        const minE = s.analysis && Number.isFinite(s.analysis.minEntryAlt) ? s.analysis.minEntryAlt : null;
        this._markLow(minE);
    }

    _build(min) {
        const n = wheelCount(min);
        const frag = document.createDocumentFragment();
        for (let i = 0; i < n; i++) {
            // The row is the snap target and never moves; the label inside it is
            // what tilts and fades (transforming the row itself would move its
            // snap position and make the browser cancel smooth scrolls).
            const row = document.createElement('div');
            row.className = 'wheel-item';
            row.dataset.i = String(i);
            const label = document.createElement('span');
            label.textContent = String(min + i * WHEEL_STEP);
            row.appendChild(label);
            frag.appendChild(row);
        }
        this.min = min;
        this.el.scroll.replaceChildren(frag);
        this.items = [...this.el.scroll.children];
        this._lo = undefined;
        this._sel = -1;
        this._low = -1;
        const sc = this.el.scroll;
        sc.setAttribute('aria-valuemin', String(min));
        sc.setAttribute('aria-valuemax', String(WHEEL_MAX));
        this._applyScroll(this.store.get().params.entryAlt, true);
    }

    /** Turn the wheel to `value` (not the operator's doing, so it is not committed). */
    _applyScroll(value, instant) {
        if (this.min === null) return;
        const top = indexOfValue(value, this.min) * this.item;
        const sc = this.el.scroll;
        if (Math.abs(sc.scrollTop - top) < 1) { this._queueVisuals(); return; }
        this._prog = true;
        clearTimeout(this._progTimer);
        this._progTimer = setTimeout(() => { this._prog = false; }, 800);
        sc.scrollTo({ top, behavior: instant || reducedMotion() ? 'auto' : 'smooth' });
        if (instant) this._queueVisuals();
    }

    /** Operator-driven move to row `i` (a tap, a key, the end of a mouse drag). */
    _goto(i) {
        this._userActive = true;
        i = Math.max(0, Math.min(this.items.length - 1, i));
        this._aim = i;
        this.el.scroll.scrollTo({ top: i * this.item, behavior: reducedMotion() ? 'auto' : 'smooth' });
        this._armSettle();
    }

    /** Red rows: below the lowest entry the profile says clears the ground. */
    _markLow(minEntry) {
        if (!this.items.length) return;
        // -1 = no red rows (also when the minimum is below the wheel's lowest row).
        const idx = minEntry === null ? -1 : Math.max(-1, Math.min(this.items.length - 1, Math.ceil((minEntry - this.min) / WHEEL_STEP) - 1));
        if (idx === this._low) return;
        const a = Math.min(this._low, idx) + 1;
        const b = Math.max(this._low, idx);
        for (let i = a; i <= b; i++) this.items[i].classList.toggle('low', i <= idx);
        this._low = idx;
    }

    // ---------------------------------------------------------- visuals

    _queueVisuals() {
        if (this._raf) return;
        this._raf = requestAnimationFrame(() => { this._raf = 0; this._visuals(); });
    }

    /** Tilt / shrink / fade the rows around the middle; only that window is touched. */
    _visuals() {
        if (!this.items.length) return;
        const pos = this.el.scroll.scrollTop / this.item;
        const lo = Math.max(0, Math.floor(pos) - 3);
        const hi = Math.min(this.items.length - 1, Math.ceil(pos) + 3);
        for (let i = lo; i <= hi; i++) {
            const look = rowLook(i - pos);
            const st = this.items[i].firstElementChild.style;
            st.transform = `perspective(420px) rotateX(${look.angle.toFixed(1)}deg) scale(${look.scale.toFixed(3)})`;
            st.opacity = look.opacity.toFixed(2);
        }
        // Rows that were styled last frame and left the window go back to rest.
        if (this._lo !== undefined) {
            for (let i = this._lo; i <= this._hi; i++) {
                if (i >= lo && i <= hi) continue;
                const st = this.items[i] && this.items[i].firstElementChild.style;
                if (st) { st.transform = ''; st.opacity = ''; }
            }
        }
        this._lo = lo;
        this._hi = hi;

        const sel = Math.max(0, Math.min(this.items.length - 1, Math.round(pos)));
        if (sel !== this._sel) {
            if (this._sel >= 0 && this.items[this._sel]) this.items[this._sel].classList.remove('sel');
            this.items[sel].classList.add('sel');
            this._sel = sel;
        }
        // While the operator turns the wheel, the readout follows the middle row.
        if (this._userActive && !this._prog) this.el.value.textContent = String(valueAtIndex(sel, this.min));
    }
}
