(() => {
    const $ = (id) => document.getElementById(id);
    const start = $('deskStart'), stop = $('deskStop');
    if (!start || !stop) return;
    let timer = null;
    const categories = {
        A: 'Vehicles & Armored Units',
        B: 'Buildings & Fortifications',
        C: 'Critical Infrastructure',
        D: 'Aerial Targets',
        E: 'Radar & Air Defense Systems'
    };
    function chooseCategory(choice) {
        localStorage.setItem('tabletDeskTrackerCategory', choice);
        document.querySelectorAll('[data-category-choice]').forEach((button) => button.setAttribute('aria-checked', String(button.dataset.categoryChoice === choice)));
        $('deskLayoutDescription').textContent = `Selected: ${categories[choice]}`;
    }
    async function call(path, method = 'GET') {
        const response = await fetch(path, { method, cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
        return data;
    }
    async function refresh() {
        try {
            const data = await call('/desk-tracker/api/status');
            $('deskState').textContent = data.state;
            $('deskTime').textContent = data.time_s == null ? '—' : `${Number(data.time_s).toFixed(2)} s`;
            $('deskX').textContent = data.error_x_px == null ? '—' : `${Number(data.error_x_px).toFixed(1)} px`;
            $('deskY').textContent = data.error_y_px == null ? '—' : `${Number(data.error_y_px).toFixed(1)} px`;
            start.disabled = ['RUNNING', 'PAUSED'].includes(data.state);
            stop.disabled = !['RUNNING', 'PAUSED', 'FINISHED'].includes(data.state);
            $('deskError').textContent = data.error || '';
            if (data.state === 'RUNNING' && !timer) timer = setInterval(refresh, 300);
            if (data.state !== 'RUNNING' && timer) { clearInterval(timer); timer = null; }
        } catch (error) { $('deskError').textContent = error.message; }
    }
    start.addEventListener('click', async () => {
        start.disabled = true; $('deskError').textContent = '';
        try { await call('/desk-tracker/api/start', 'POST'); await refresh(); }
        catch (error) { $('deskError').textContent = error.message; start.disabled = false; }
    });
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        try { await call('/desk-tracker/api/stop', 'POST'); await refresh(); }
        catch (error) { $('deskError').textContent = error.message; }
    });
    $('deskTrackerOpen').addEventListener('click', () => $('deskTrackerPanel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
    document.querySelectorAll('[data-category-choice]').forEach((button) => button.addEventListener('click', () => chooseCategory(button.dataset.categoryChoice)));
    const savedCategory = localStorage.getItem('tabletDeskTrackerCategory');
    chooseCategory(categories[savedCategory] ? savedCategory : 'A');
    refresh();
})();
