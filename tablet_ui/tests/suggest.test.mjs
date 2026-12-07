// suggest.test.mjs — entry altitude + dive angle for the heading the operator chose.
// Run:  node --test tablet_ui/tests/        (Node 22.7+, no packages needed)
import test from 'node:test';
import assert from 'node:assert/strict';

import { suggestStrike } from '../static/js/core/suggest.js';
import { destination, distance } from '../static/js/core/geo.js';

const HOME = 1000;                                   // home ground, m AMSL
const target = { lat: 33.36, lon: 74.32, alt: 0 };   // 0 m above home
const uav = { lat: 33.375, lon: 74.315, altRel: 0 };  // ~1.7 km north-west, on the ground
const STRAIGHT = 163;                                // roughly uav -> target

// A fake terrain service: height above home as a function of position.
const terrainOf = (fn) => ({ elevations: async (pts) => pts.map(p => HOME + fn(p)) });
const run = (fn, extra = {}) => suggestStrike({
    terrain: terrainOf(fn), target, uav, heading: STRAIGHT, homeGround: HOME,
    margin: 30, alignDist: 300, turnRadius: 200, ...extra,
});
const hill = (lat, lon, radius, height) => (p) => (distance(p.lat, p.lon, lat, lon) < radius ? height : 0);

test('flat ground: 100 m above the target, 35 degree dive', async () => {
    const sg = await run(() => 0);
    assert.equal(sg.entryAlt, 100);
    assert.equal(sg.diveAngle, 35);
    assert.equal(sg.warning, null);
    assert.equal(sg.entryBasis, 'target');
});

test('the heading is the caller\'s: it is never changed', async () => {
    for (const h of [0, 90, 163, 270, 301.5]) {
        const sg = await run(() => 0, { heading: h });
        assert.equal(sg.heading, h);
    }
});

test('entry altitude = highest ground on the run-in + 100 m', async () => {
    const mid = destination(target.lat, target.lon, 343, 900);            // between the aircraft and A
    const sg = await run(hill(mid.lat, mid.lon, 120, 200));
    assert.equal(sg.entryAlt, 300);
    assert.equal(sg.entryBasis, 'peak');
    assert.equal(sg.peakWhere, 'run-in');
    assert.ok(Math.abs(sg.peak - 200) < 1);
});

test('entry altitude also clears a peak under the align leg', async () => {
    const back = destination(target.lat, target.lon, (STRAIGHT + 180) % 360, 300);
    const sg = await run(hill(back.lat, back.lon, 60, 150));
    assert.ok(sg.entryAlt >= 250, `entry ${sg.entryAlt}`);
    assert.equal(sg.peakWhere, 'target');
});

test('the same terrain gives a different answer for a different heading', async () => {
    // A ridge just beyond the target (south side) only matters for the approach from the south.
    const ridge = destination(target.lat, target.lon, 163, 300);
    const fn = hill(ridge.lat, ridge.lon, 60, 150);
    const fromNorth = await run(fn, { heading: 163 });   // flying south: A is north of the target
    const fromSouth = await run(fn, { heading: 343 });   // flying north: A is south, over the ridge
    assert.equal(fromNorth.entryAlt, 100);
    assert.ok(fromSouth.entryAlt >= 250, `${fromSouth.entryAlt}`);
});

test('a dive angle set by hand is kept; entry is solved around it', async () => {
    const sg = await run(() => 0, { fixedDive: 55 });
    assert.equal(sg.diveAngle, 55);
    assert.equal(sg.entryAlt, 100);
});

test('an entry altitude set by hand is kept; the dive angle is solved for it', async () => {
    const sg = await run(() => 0, { fixedEntry: 400 });
    assert.equal(sg.entryAlt, 400);
    assert.equal(sg.diveAngle, 35);
});

test('a ring of high ground around the target needs a steeper dive, never "no approach"', async () => {
    const ring = (p) => { const d = distance(p.lat, p.lon, target.lat, target.lon); return d > 100 && d < 220 ? 150 : 0; };
    const sg = await run(ring);
    assert.ok(sg, 'always an approach when terrain is available');
    assert.ok(sg.diveAngle > 35 && sg.entryAlt >= 250, `${sg.diveAngle} deg, entry ${sg.entryAlt}`);
});

test('without an aircraft position only the strike axis is considered', async () => {
    const sg = await run(() => 0, { uav: null });
    assert.equal(sg.entryAlt, 100);
});

test('no target: nothing to suggest', async () => {
    assert.equal(await run(() => 0, { target: null }), null);
});
