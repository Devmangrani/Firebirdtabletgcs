// Press-and-hold button: fires `onFire` after the button is held for `ms`.
// Releasing early (or the pointer leaving / being cancelled) aborts it. The
// sidebar's strike button and the mission dock's strike button both use this,
// so they behave identically.

export function bindHold(btn, onFire, ms = 1500) {
    let timer = null;
    const cancel = () => {
        clearTimeout(timer);
        timer = null;
        btn.classList.remove('holding');
    };
    btn.addEventListener('pointerdown', (e) => {
        if (btn.disabled) return;
        e.preventDefault();
        try { btn.setPointerCapture(e.pointerId); } catch (_) { /* not capturable: still works */ }
        btn.classList.add('holding');
        timer = setTimeout(() => {
            cancel();
            onFire();
        }, ms);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev => btn.addEventListener(ev, cancel));
    btn.addEventListener('contextmenu', e => e.preventDefault());
}
