// Entry-altitude wheel — the pure parts (no DOM), so they can be tested.
//
// The wheel is a list of heights, lowest at the top like an iPad picker (swipe
// up = higher). Every WHEEL_STEP metres from the lowest sensible entry altitude
// up to WHEEL_MAX.

export const WHEEL_STEP = 5;        // m between two rows
export const WHEEL_MAX = 2000;      // m above home
export const WHEEL_MIN_ABS = 20;    // m above home, whatever the target
export const ABOVE_TARGET = 20;     // entry must stay at least this far above the target

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Lowest height on the wheel for a target at `targetAlt` m above home. */
export function wheelMin(targetAlt) {
    const floor = Number.isFinite(targetAlt) ? targetAlt + ABOVE_TARGET : WHEEL_MIN_ABS;
    return Math.min(WHEEL_MAX - WHEEL_STEP, Math.max(WHEEL_MIN_ABS, Math.ceil(floor / WHEEL_STEP) * WHEEL_STEP));
}

export const wheelCount = (min) => Math.floor((WHEEL_MAX - min) / WHEEL_STEP) + 1;
export const valueAtIndex = (i, min) => min + clamp(Math.round(i), 0, wheelCount(min) - 1) * WHEEL_STEP;

/** Row index closest to `value` (a value off the grid snaps to the nearest row). */
export function indexOfValue(value, min) {
    return clamp(Math.round((value - min) / WHEEL_STEP), 0, wheelCount(min) - 1);
}

/**
 * How big the wheel can be: it sits at the right edge, above the elevation
 * profile, so the room is what is left over between the top of the screen and
 * the profile. Returns { show, rows, item, compact }:
 *   rows    visible rows (5, or 3 when short on room)
 *   item    row height in px
 *   compact true when even the title no longer fits (the Auto button stays)
 *   show    false when not even a 3-row wheel fits; the Entry altitude stepper in
 *           the side panel still works then
 */
export function wheelLayout({ viewH, sheetSpace, gap = 12 }) {
    const avail = viewH - sheetSpace - 2 * gap;
    const HEAD = 30;     // title row
    const FOOT = 40;     // Auto button
    const PAD = 16;      // panel padding
    const item = clamp(Math.round(viewH * 0.05), 30, 40);
    const need = (rows, h, head) => rows * h + (head ? HEAD : 0) + FOOT + PAD;
    if (avail >= need(5, item, true)) return { show: true, rows: 5, item, compact: false };
    if (avail >= need(3, item, true)) return { show: true, rows: 3, item, compact: false };
    if (avail >= need(3, 26, true)) return { show: true, rows: 3, item: 26, compact: false };
    if (avail >= need(3, 26, false)) return { show: true, rows: 3, item: 26, compact: true };
    return { show: false, rows: 3, item: 26, compact: true };
}

/** Per-row look while the wheel turns: rows farther from the centre tilt away and fade. */
export function rowLook(delta) {
    const a = Math.abs(delta);
    return {
        angle: clamp(-delta * 24, -75, 75),    // deg, tilts the top of upper rows away
        scale: Math.max(0.7, 1 - a * 0.08),
        opacity: Math.max(0.12, 1 - a * 0.34),
    };
}
