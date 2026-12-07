// Display formatting.

export const fmtDist = (m) => {
    if (!Number.isFinite(m)) return '—';
    const a = Math.abs(m);
    return a < 1000 ? `${Math.round(a)} m` : `${(a / 1000).toFixed(a < 10000 ? 2 : 1)} km`;
};

export const fmtAlt = (m) => (Number.isFinite(m) ? `${Math.round(m)} m` : '—');

export const fmtNum = (v, digits = 0, unit = '') =>
    (Number.isFinite(v) ? `${v.toFixed(digits)}${unit}` : '—');

export const fmtHdg = (d) => (Number.isFinite(d) ? `${String(Math.round(d) % 360).padStart(3, '0')}°` : '—');

export const fmtTime = (sec) => {
    if (!Number.isFinite(sec) || sec < 0) return '—';
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export const esc = (s) => String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
