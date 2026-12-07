// wheel.test.mjs — the entry-altitude wheel's range, snapping and layout rules.
// Run:  node --test tablet_ui/tests/wheel.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    WHEEL_MAX, WHEEL_STEP, wheelMin, wheelCount, valueAtIndex, indexOfValue, wheelLayout, rowLook,
} from '../static/js/core/wheel.js';

test('lowest height: 20 m above home, or 20 m above a higher target', () => {
    assert.equal(wheelMin(NaN), 20);
    assert.equal(wheelMin(-52), 20);          // a target below home never pushes it under 20
    assert.equal(wheelMin(0), 20);
    assert.equal(wheelMin(100), 120);
    assert.equal(wheelMin(101), 125);         // rounded up to the 5 m grid
});

test('the range always has rows and ends at the maximum', () => {
    for (const t of [-500, 0, 150, 1900, 5000]) {
        const min = wheelMin(t);
        assert.ok(wheelCount(min) >= 2, `target ${t}`);
        assert.ok(valueAtIndex(wheelCount(min) - 1, min) <= WHEEL_MAX);
    }
    assert.equal(valueAtIndex(wheelCount(20) - 1, 20), WHEEL_MAX);
});

test('value <-> row index round trip, and off-grid values snap to the nearest row', () => {
    const min = 20;
    for (const v of [20, 25, 140, 995, 2000]) assert.equal(valueAtIndex(indexOfValue(v, min), min), v);
    assert.equal(valueAtIndex(indexOfValue(98, min), min), 100);   // e.g. a default of 98 m
    assert.equal(valueAtIndex(indexOfValue(97, min), min), 95);
    assert.equal(indexOfValue(-40, min), 0);                       // clamped
    assert.equal(indexOfValue(99999, min), wheelCount(min) - 1);
});

test('layout: big screens get five rows and a title', () => {
    const l = wheelLayout({ viewH: 820, sheetSpace: 394 });           // tablet, profile open
    assert.deepEqual([l.show, l.rows, l.compact], [true, 5, false]);
    const big = wheelLayout({ viewH: 1080, sheetSpace: 420 });
    assert.equal(big.rows, 5);
    assert.ok(big.item >= 30 && big.item <= 40);
});

test('layout: with less room it drops to three rows, then loses the title, then hides', () => {
    const three = wheelLayout({ viewH: 820, sheetSpace: 600 });
    assert.deepEqual([three.show, three.rows], [true, 3]);
    const compact = wheelLayout({ viewH: 600, sheetSpace: 440 });
    assert.deepEqual([compact.show, compact.rows, compact.compact], [true, 3, true]);
    assert.equal(wheelLayout({ viewH: 390, sheetSpace: 350 }).show, false);   // phone landscape, profile open
});

test('layout: it always fits in the room it says it has', () => {
    for (const viewH of [320, 390, 480, 600, 700, 820, 1024, 1366, 1600]) {
        for (const sheetSpace of [56, 120, 250, 394, 520]) {
            const l = wheelLayout({ viewH, sheetSpace });
            if (!l.show) continue;
            const used = l.rows * l.item + (l.compact ? 0 : 30) + 40 + 16;
            assert.ok(used <= viewH - sheetSpace - 24, `${viewH}x${sheetSpace}: ${used}`);
        }
    }
});

test('rows tilt, shrink and fade away from the centre', () => {
    const mid = rowLook(0);
    assert.deepEqual([mid.angle + 0, mid.scale, mid.opacity], [0, 1, 1]);
    assert.ok(rowLook(2).opacity < rowLook(1).opacity && rowLook(1).opacity < 1);
    assert.ok(rowLook(-1).angle > 0 && rowLook(1).angle < 0);         // upper rows lean back
    assert.ok(rowLook(9).opacity >= 0.12 && Math.abs(rowLook(9).angle) <= 75);
    assert.equal(WHEEL_STEP, 5);
});
