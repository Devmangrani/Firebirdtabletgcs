// Plan points on the map: the run-in route, editable ingress points (green,
// draggable, tap to select) and the locked alignment (red). Each editable
// point shows its altitude, so a climb-along-route plan reads at a glance.

import { htmlIcon } from './map-view.js';

export class PlanLayer {
    constructor(mapView, store, planner) {
        this.mv = mapView;
        this.store = store;
        this.planner = planner;
        this.layer = mapView.layers.plan;
        this._points = [];   // [{graphic, editableIndex}]
        store.subscribe(['plan', 'selectedPoint'], (s) => this.render(s));
        store.subscribe(['telemetry'], () => this._updateRouteStart());
    }

    pointIndexFor(graphic) {
        const p = this._points.find(x => x.graphic === graphic);
        return p ? p.editableIndex : null;
    }

    render(s) {
        const L = window.L;
        // A point being dragged keeps its marker until the drop re-plans.
        if (this._points.some(p => this.mv.isDragging(p.graphic))) return;
        this._points.forEach(p => this.mv.unregisterDraggable(p.graphic));
        this._points = [];
        this.layer.clearLayers();
        this._routeLine = null;
        const plan = s.plan;
        if (!plan) return;

        const nose = this.mv.uavNoseLatLng();
        const runIn = plan.route || plan.waypoints;
        const route = [...(nose ? [nose] : []), ...runIn, plan.gothrough];
        this._routeLine = L.polyline(this.mv.lls(route), { pane: 'plan', color: 'rgba(165,180,252,0.95)', weight: 3, interactive: false }).addTo(this.layer);

        let ei = 0;
        plan.waypoints.forEach((w) => {
            const editable = !!w.editable;
            const idx = editable ? ei++ : null;
            if (!editable) {
                L.circleMarker([w.lat, w.lon], { pane: 'plan', radius: 4.5, color: '#fff', weight: 1, fillColor: '#f87171', fillOpacity: 0.95, interactive: false }).addTo(this.layer);
                return;
            }
            const selected = s.selectedPoint === idx;
            const size = selected ? 34 : 30; // touch target; the dot inside is drawn smaller
            const m = L.marker([w.lat, w.lon], {
                draggable: true, keyboard: false, autoPan: false,
                icon: htmlIcon(`<i></i><span class="pt-alt">${Math.round(w.alt)} m</span>`, `pt-mk${selected ? ' sel' : ''}`, [size, size], [size / 2, size / 2]),
            }).addTo(this.layer);
            this._points.push({ graphic: m, editableIndex: idx });
            this.mv.registerTappable(m);
            this.mv.registerDraggable(m, {
                start: () => this.store.set({ selectedPoint: idx }),
                move: () => {},
                end: (lat, lon) => this.planner.movePoint(idx, lat, lon),
            });
        });
    }

    _updateRouteStart() {
        if (!this._routeLine) return;
        const plan = this.store.get().plan;
        if (!plan) return;
        const nose = this.mv.uavNoseLatLng();
        if (!nose) return;
        this._routeLine.setLatLngs(this.mv.lls([nose, ...(plan.route || plan.waypoints), plan.gothrough]));
    }
}
