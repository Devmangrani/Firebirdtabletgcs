// Map — Leaflet (local copy) over public OSM raster tiles in demo mode.
// The tiles come from disk; with internet in "auto" mode the server fetches a
// missing tile once and keeps it. The UAV icon + flown trail, follow-UAV, and
// drag handles shared by the strike ring and the plan points.
//
// Map objects are created once and mutated in place (setLatLng / setLatLngs),
// never re-created per telemetry tick, so memory stays flat in long flights.

import { DEMO_AIRCRAFT } from '../config.js';

const TRAIL_MAX = 1500;
const DEFAULT_CENTER = [DEMO_AIRCRAFT.lat, DEMO_AIRCRAFT.lon];

const UAV_COLOR = (armed) => (armed ? '#e74c3c' : '#3498db');

export const TILE_URL = (layer) => layer === 'labels'
    ? 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'
    : 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

/** A divIcon with HTML (labels, handles). */
export function htmlIcon(html, className, size, anchor) {
    return window.L.divIcon({ html, className: `mk ${className || ''}`, iconSize: size || null, iconAnchor: anchor || null });
}

export class MapView {
    constructor(container) {
        this.container = container;
        this.view = null;          // the Leaflet map
        this.follow = true;
        this._locked = false;
        this._draggables = new Map(); // marker -> handler {start, move, end}
        this._tapHandlers = [];
        this._uav = null;
        this._trail = [];
        this._centeredOnce = false;
    }

    async init(center) {
        const L = window.L;
        if (!L) throw new Error('Map library did not load');
        const map = L.map(this.container, {
            center: center || DEFAULT_CENTER,
            zoom: center ? 16 : 6,
            minZoom: 3,
            maxZoom: 21,
            zoomControl: false,
            attributionControl: true,
            worldCopyJump: true,
            zoomSnap: 0.5,
            tapTolerance: 12,
            inertia: true,
        });
        this.view = map;
        L.tileLayer(TILE_URL('imagery'), { maxZoom: 19, maxNativeZoom: 19, keepBuffer: 3, className: 'tiles-imagery', attribution: 'Tiles &copy; Esri' }).addTo(map);
        this.labels = L.tileLayer(TILE_URL('labels'), { maxZoom: 19, maxNativeZoom: 19, pane: 'overlayPane', className: 'tiles-labels', attribution: 'Labels &copy; Esri' }).addTo(map);

        // Stacking, bottom to top: offline coverage outlines and their names,
        // trail, plan, ring, handles (Leaflet's marker pane, 600), then the UAV,
        // which nothing may cover (it lets taps through to what is under it).
        [['areas', 402], ['areaLabels', 404], ['trail', 410], ['plan', 420], ['ring', 430], ['hover', 460], ['uav', 630]].forEach(([n, z]) => {
            map.createPane(n).style.zIndex = String(z);
        });
        map.getPane('uav').style.pointerEvents = 'none';
        map.getPane('areaLabels').style.pointerEvents = 'none';
        this.layers = {
            areas: L.layerGroup().addTo(map),
            trail: L.layerGroup().addTo(map),
            plan: L.layerGroup().addTo(map),
            ring: L.layerGroup().addTo(map),
            picker: L.layerGroup().addTo(map),
        };

        this._trailLine = L.polyline([], { pane: 'trail', color: 'rgba(34,211,238,0.75)', weight: 2.5, interactive: false }).addTo(this.layers.trail);
        this._uavEl = null;
        this._uavMarker = L.marker(DEFAULT_CENTER, {
            pane: 'uav', interactive: false, keyboard: false,
            // The desktop GCS's UAV: the "➤" glyph, blue disarmed / red armed,
            // white halo, rotated to the heading (the glyph points east).
            icon: htmlIcon(`<span class="uav-glyph" style="color:${UAV_COLOR(false)}">\u27A4</span>`, 'uav-mk', [40, 40], [20, 20]),
        });
        this._hover = L.circleMarker(DEFAULT_CENTER, { pane: 'hover', radius: 7, color: '#fff', weight: 2, fillColor: '#fff', fillOpacity: 0.25, interactive: false });

        this._bindInteraction();
        // The container may change size (sidebar, sheet): keep the map filled.
        if (window.ResizeObserver) {
            this._ro = new ResizeObserver(() => map.invalidateSize({ pan: false }));
            this._ro.observe(this.container);
        }
        return this;
    }

    // ------------------------------------------------------------ helpers

    ll(p) { return [p.lat, p.lon]; }

    lls(coords) { return coords.map(c => [c.lat, c.lon]); }

    /** Lat/lon at the visible UAV glyph's nose, offset along its heading. */
    uavNoseLatLng() {
        const t = this._uav;
        if (!t || !this.view || !Number.isFinite(t.lat) || !Number.isFinite(t.lon)) return null;
        const center = this.view.latLngToContainerPoint([t.lat, t.lon]);
        const heading = (Number.isFinite(t.heading) ? t.heading : 0) * Math.PI / 180;
        const nose = this.view.containerPointToLatLng([
            center.x + Math.sin(heading) * 17,
            center.y - Math.cos(heading) * 17,
        ]);
        return { lat: nose.lat, lon: nose.lng };
    }

    // ------------------------------------------------------- interactions

    get locked() { return this._locked; }

    set locked(on) {
        this._locked = !!on;
        this._draggables.forEach((_h, m) => this._applyDrag(m));
    }

    _applyDrag(marker) {
        if (!marker.dragging) return;
        if (this._locked) marker.dragging.disable();
        else marker.dragging.enable();
    }

    /** Make a Leaflet marker draggable. handler: {start?(), move(lat, lon), end?(lat, lon)} */
    registerDraggable(marker, handler) {
        this._draggables.set(marker, handler);
        marker.off('dragstart drag dragend');
        marker.on('dragstart', () => {
            this._dragging = marker;
            if (handler.start) handler.start();
        });
        marker.on('drag', (e) => handler.move(e.latlng.lat, e.latlng.lng));
        marker.on('dragend', () => {
            const p = marker.getLatLng();
            this._dragging = null;
            if (handler.end) handler.end(p.lat, p.lng);
        });
        // Leaflet only creates marker.dragging once the marker is on the map.
        if (marker._map) this._applyDrag(marker);
        else marker.once('add', () => this._applyDrag(marker));
    }

    unregisterDraggable(marker) {
        this._draggables.delete(marker);
    }

    /** Is this marker being dragged right now? (its owner must not move it) */
    isDragging(marker) {
        return this._dragging === marker;
    }

    /** While set, every map tap goes to fn({lat, lon}) only (the area picker). */
    setTapOverride(fn) {
        this._tapOverride = fn || null;
        this.container.classList.toggle('picking', !!fn);
    }

    /** A tap on this marker reaches the tap handlers with hitGraphic = marker. */
    registerTappable(marker) {
        marker.on('click', (e) => {
            if (e.originalEvent) window.L.DomEvent.stopPropagation(e.originalEvent);
            if (this._tapOverride) { this._tapOverride({ lat: e.latlng.lat, lon: e.latlng.lng }); return; }
            const pt = this.view.latLngToContainerPoint(e.latlng);
            this._tapHandlers.forEach(fn => fn({ lat: e.latlng.lat, lon: e.latlng.lng, screen: { x: pt.x, y: pt.y }, hitGraphic: marker }));
        });
    }

    /** fn({lat, lon, screen, hitGraphic}) for taps on the map. */
    onTap(fn) {
        this._tapHandlers.push(fn);
    }

    _bindInteraction() {
        const map = this.view;
        map.on('dragstart', () => this.setFollow(false, true)); // the user is panning
        map.on('click', (e) => {
            if (this._tapOverride) { this._tapOverride({ lat: e.latlng.lat, lon: e.latlng.lng }); return; }
            this._tapHandlers.forEach(fn => fn({
                lat: e.latlng.lat, lon: e.latlng.lng,
                screen: { x: e.containerPoint.x, y: e.containerPoint.y }, hitGraphic: null,
            }));
        });
    }

    // --------------------------------------------------------------- UAV

    setFollow(on, fromUser = false) {
        this.follow = !!on;
        if (this.onFollowChange) this.onFollowChange(this.follow, fromUser);
        if (this.follow && this._uav) this._goToUav(true);
    }

    updateUav(t) {
        if (!this.view || !t || !Number.isFinite(t.lat)) return;
        const m = this._uavMarker;
        m.setLatLng([t.lat, t.lon]);
        if (!m._map) m.addTo(this.view);
        const el = m.getElement();
        const glyph = el && el.firstElementChild;
        if (glyph) {
            const hdg = Number.isFinite(t.heading) ? t.heading : 0;
            glyph.style.transform = `rotate(${hdg - 90}deg)`; // the glyph points east
            glyph.style.color = UAV_COLOR(t.armed);
        }

        // Trail: only while armed or airborne, bounded length.
        const flying = t.armed || (Number.isFinite(t.altRel) && t.altRel > 5);
        if (flying) {
            const last = this._trail[this._trail.length - 1];
            if (!last || Math.abs(last[1] - t.lon) > 1e-6 || Math.abs(last[0] - t.lat) > 1e-6) {
                this._trail.push([t.lat, t.lon]);
                if (this._trail.length > TRAIL_MAX) this._trail.splice(0, this._trail.length - TRAIL_MAX);
                this._trailLine.setLatLngs(this._trail);
            }
        }
        this._uav = t;
        if (!this._centeredOnce) {
            this._centeredOnce = true;
            this.view.setView([t.lat, t.lon], Math.max(this.view.getZoom(), 16), { animate: false });
        } else if (this.follow) {
            this._goToUav(false);
        }
    }

    /** Has the map been centred on the aircraft yet? */
    get centeredOnUav() { return this._centeredOnce; }

    clearTrail() {
        this._trail = [];
        if (this._trailLine) this._trailLine.setLatLngs([]);
    }

    _goToUav(animate) {
        if (!this._uav || this._dragging) return;
        this.view.panTo([this._uav.lat, this._uav.lon], { animate: true, duration: animate ? 0.4 : 0.25, easeLinearity: 0.5 });
    }

    setHover(p) {
        if (!this._hover) return;
        if (p) {
            this._hover.setLatLng([p.lat, p.lon]);
            if (!this._hover._map) this._hover.addTo(this.view);
        } else if (this._hover._map) {
            this._hover.remove();
        }
    }

    goTo(lat, lon, zoom) {
        if (!this.view) return;
        this.view.flyTo([lat, lon], zoom || this.view.getZoom(), { duration: 0.4 });
    }

    fitBounds(b) {
        if (!this.view) return;
        this.view.fitBounds([[b.s, b.w], [b.n, b.e]], { padding: [24, 24] });
    }

    /** The visible map as {s, w, n, e} degrees. */
    bounds() {
        const b = this.view.getBounds();
        return { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() };
    }

    zoom() { return this.view ? this.view.getZoom() : null; }

    toScreen(lat, lon) {
        return this.view ? this.view.latLngToContainerPoint([lat, lon]) : null;
    }

    /** Outline offline map coverage: [{bbox, color, label}] (or hide with []). */
showAreas(items) {
        if (!this.layers) return;
        this.layers.areas.clearLayers();
        this._areaLabels = [];
        const atCorner = new Map(); // labels that share a corner stack downwards
        (items || []).forEach((a) => {
            if (!a.bbox || !Number.isFinite(a.bbox.s)) return;
            const corner = `${a.bbox.n.toFixed(4)},${a.bbox.w.toFixed(4)}`;
            const row = atCorner.get(corner) || 0;
            atCorner.set(corner, row + 1);
            window.L.rectangle([[a.bbox.s, a.bbox.w], [a.bbox.n, a.bbox.e]], {
                pane: 'areas', color: a.color || '#34d399', weight: 1.5, dashArray: '6 6', fill: true, fillOpacity: 0.04, interactive: false,
            }).addTo(this.layers.areas);
            // The name sits inside the top-left corner, under the UAV and the
            // mission graphics, never over the middle of the map.
            if (a.label) {
                const m = window.L.marker([a.bbox.n, a.bbox.w], {
                    pane: 'areaLabels', interactive: false, keyboard: false,
                    icon: htmlIcon(`<span style="--c:${a.color || '#34d399'}">${String(a.label).replace(/[<>&"]/g, '')}</span>`, 'cov-label', null, [-6, -6 - row * 22]),
                }).addTo(this.layers.areas);
                this._areaLabels.push({ m, bbox: a.bbox });
            }
        });
        if (!this._areaZoomBound) {
            this._areaZoomBound = true;
            this.view.on('zoomend', () => this._fitAreaLabels());
        }
        this._fitAreaLabels();
    }

    /** A name is shown only while its area is wide enough on screen to hold it. */
    _fitAreaLabels() {
        (this._areaLabels || []).forEach(({ m, bbox }) => {
            const el = m.getElement();
            if (!el) return;
            const a = this.view.latLngToContainerPoint([bbox.n, bbox.w]);
            const b = this.view.latLngToContainerPoint([bbox.n, bbox.e]);
            el.style.display = Math.abs(b.x - a.x) >= 160 ? '' : 'none';
        });
    }

    /** Reload the map tiles (after a download or a new map folder). */
    refreshTiles() {
        if (!this.view) return;
        this.view.eachLayer((l) => { if (l.redraw && l instanceof window.L.TileLayer) l.redraw(); });
    }
}
