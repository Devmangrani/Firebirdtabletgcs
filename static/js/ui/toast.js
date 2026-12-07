// Non-blocking toasts (top centre). At most 3 on screen.

const host = () => document.getElementById('toasts');

export function toast(message, variant = 'info', ms) {
    const h = host();
    if (!h) return;
    const el = document.createElement('div');
    el.className = `toast ${variant}`;
    el.textContent = String(message);
    const dismiss = () => {
        if (el.classList.contains('leaving')) return;
        el.classList.add('leaving');
        setTimeout(() => el.remove(), 220);
    };
    el.addEventListener('click', dismiss);
    h.appendChild(el);
    while (h.children.length > 3) h.firstElementChild.remove();
    setTimeout(dismiss, ms || Math.min(9000, Math.max(3200, String(message).length * 55)));
}
