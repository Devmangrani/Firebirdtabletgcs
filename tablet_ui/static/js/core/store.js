// Minimal reactive store. State is replaced key-by-key; subscribers are told
// which keys changed. Notifications are batched (next animation frame, or a
// short timer when the tab is hidden) so a burst of telemetry never re-renders
// the UI more than ~60×/s.

export function createStore(initial) {
    let state = { ...initial };
    const subs = new Set();
    let pending = null;
    let scheduled = false;

    const flush = () => {
        if (!scheduled) return;
        scheduled = false;
        const changed = pending;
        pending = null;
        if (!changed) return;
        subs.forEach(({ keys, fn }) => {
            if (keys && !keys.some(k => changed.has(k))) return;
            try { fn(state, changed); } catch (err) { console.error('[store] subscriber failed', err); }
        });
    };

    return {
        get: () => state,
        set(partial) {
            let any = false;
            for (const [k, v] of Object.entries(partial)) {
                if (state[k] === v) continue;
                state = { ...state, [k]: v };
                (pending || (pending = new Set())).add(k);
                any = true;
            }
            if (any && !scheduled) {
                scheduled = true;
                // rAF batches to the display rate; browsers PAUSE rAF in hidden
                // tabs, so a timer fallback keeps state flowing there too
                // (whichever fires first flushes; the other is a no-op).
                requestAnimationFrame(flush);
                setTimeout(flush, 120);
            }
        },
        /** Subscribe to some keys (or all with null). Returns the unsubscribe fn. */
        subscribe(keys, fn) {
            const entry = { keys, fn };
            subs.add(entry);
            return () => subs.delete(entry);
        },
    };
}
