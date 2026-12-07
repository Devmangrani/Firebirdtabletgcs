// Strike ring — the target, a ring through G, and the strike axis on the map.
//
// The G handle sits ON the ring (ring radius = G's distance from the target):
//   drag it AROUND the ring  → strike heading (you fly from G towards the net)
//   drag it IN / OUT         → dive angle (G = (entry − net) / tan(dive))
// So one handle sets both, and what you see is exactly where the dive starts.

import { bearing, destination, distance, wrap360 } from '../core/geo.js';
import { strikePoints, diveAngleForG } from '../core/strike.js';
import { htmlIcon } from './map-view.js';

const COMPASS = [['N', 0], ['E', 90], ['S', 180], ['W', 270]];

export class StrikeRing {
    constructor(mapView, store) {
        this.mv = mapView;
        this.store = store;
        this.layer = mapView.layers.ring;
        this.g = null;
        this._build();
        store.subscribe(['target', 'params'], (s) => this.render(s));
    }

    _build() {
        const L = window.L;
        const at = [0, 0];
        const path = (opts) => ({ pane: 'ring', interactive: false, ...opts });
        const label = (cls) => L.marker(at, { interactive: false, keyboard: false, icon: htmlIcon('', `lbl ${cls}`, null, null) });
        this.g = {
            ring: L.polygon([], path({ color: 'rgba(34,211,238,0.75)', weight: 1.5, dashArray: '6 5', fillColor: '#22d3ee', fillOpacity: 0.06 })),
            align: L.polyline([], path({ color: '#38bdf8', weight: 4 })),
            dive: L.polyline([], path({ color: '#fb923c', weight: 4 })),
            target: L.circleMarker(at, path({ radius: 11, color: '#fff', weight: 2.5, fillColor: '#f43f5e', fillOpacity: 0.35 })),
            targetDot: L.circleMarker(at, path({ radius: 4, color: '#fff', weight: 1, fillColor: '#f43f5e', fillOpacity: 1 })),
            A: L.marker(at, { interactive: false, keyboard: false, icon: htmlIcon('<i></i><b>A</b>', 'a-mk', [14, 14], [7, 7]) }),
            G: L.marker(at, { draggable: true, keyboard: false, autoPan: false, icon: htmlIcon('<b>G</b>', 'g-mk', [44, 44], [22, 22]) }),
            readout: label('readout'),
            compass: COMPASS.map(([t]) => L.marker(at, { interactive: false, keyboard: false, icon: htmlIcon(t, 'lbl compass', [16, 16], [8, 8]) })),
        };
        this.mv.registerDraggable(this.g.G, {
            start: () => this.store.set({ dragging: true }),
            move: (lat, lon) => this._dragTo(lat, lon),
            end: (lat, lon) => {
                this._dragTo(lat, lon);
                this.store.set({ dragging: false });
                this.render(this.store.get()); // snap G onto the chosen heading / dive
            },
        });
        this.mv.registerTappable(this.g.G);
    }

    _dragTo(lat, lon) {
        const s = this.store.get();
        if (!s.target) return;
        const t = s.target;
        const r = distance(t.lat, t.lon, lat, lon);
        const heading = Math.round(wrap360(bearing(t.lat, t.lon, lat, lon) + 180));
        let dive = diveAngleForG(t, s.params.entryAlt, r);
        dive = Math.min(80, Math.max(10, Math.round(dive * 2) / 2));
        const headingChanged = heading !== Math.round(s.params.heading);
        const diveChanged = dive !== s.params.diveAngle;
        if (headingChanged || diveChanged) {
            const p = s.params;
            this.store.set({
                params: {
                    ...p,
                    heading: headingChanged ? heading : p.heading,
                    diveAngle: dive,
                    // The operator chose the heading: not straight-in any more, and
                    // the terrain decides entry altitude again for it. Pulling G in
                    // or out sets the dive angle by hand.
                    straight: headingChanged ? false : p.straight,
                    entryAuto: headingChanged ? true : p.entryAuto,
                    diveAuto: diveChanged ? false : p.diveAuto,
                },
            });
        }
    }

    _show(layer, on) {
        if (on && !layer._map) layer.addTo(this.layer);
        else if (!on && layer._map) this.layer.removeLayer(layer);
    }

    render(s) {
        const g = this.g;
        const t = s.target;
        const sp = t ? strikePoints(t, s.params) : null;
        const all = [g.ring, g.align, g.dive, g.target, g.targetDot, g.A, g.G, g.readout, ...g.compass];
        if (!t) {
            all.forEach(x => this._show(x, false));
            return;
        }
        g.target.setLatLng([t.lat, t.lon]);
        g.targetDot.setLatLng([t.lat, t.lon]);
        this._show(g.target, true);
        this._show(g.targetDot, true);
        const strikeParts = [g.ring, g.align, g.dive, g.A, g.G, g.readout, ...g.compass];
        if (!sp) {
            strikeParts.forEach(x => this._show(x, false));
            return;
        }
        const r = sp.gDist;
        const ringPts = [];
        for (let a = 0; a <= 360; a += 6) ringPts.push(destination(t.lat, t.lon, a, r));
        g.ring.setLatLngs(this.mv.lls(ringPts));
        g.align.setLatLngs(this.mv.lls([sp.A, sp.G]));
        g.dive.setLatLngs(this.mv.lls([sp.G, t]));
        g.A.setLatLng([sp.A.lat, sp.A.lon]);
        // The handle under the operator's finger follows the finger, not the
        // snapped value (it snaps when the finger lifts).
        if (!this.mv.isDragging(g.G)) g.G.setLatLng([sp.G.lat, sp.G.lon]);
        g.readout.setLatLng([sp.G.lat, sp.G.lon]);
        COMPASS.forEach(([, deg], i) => {
            const p = destination(t.lat, t.lon, deg, r * 1.16 + 12);
            g.compass[i].setLatLng([p.lat, p.lon]);
        });
        strikeParts.forEach(x => this._show(x, true));
        const el = g.readout.getElement();
        if (el) el.innerHTML = `<span>${String(Math.round(s.params.heading)).padStart(3, '0')}°  ·  ${s.params.diveAngle}° dive</span>`;
    }
}
