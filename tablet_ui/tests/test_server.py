# test_server.py — the tablet server's own routes (the strike backend's routes
# are covered by strike_backend/tests).
from strike_core.store import utcnow


def _run(srv, run_id, status):
    srv.backend.state.store.create_run({
        "id": run_id, "status": status, "created_at": utcnow(), "config": {"net": "1,2,3"},
        "argv": ["x"], "run_dir": "/tmp/x", "stdout_path": "/tmp/x/o", "csv_path": "/tmp/x/c",
    })


def test_health_reports_the_build_id_the_page_is_stamped_with(server):
    srv, client = server
    body = client.get("/tablet/health").json()
    assert body["tablet"] == "ok" and body["ready"] is True
    assert body["build"] == srv.BUILD
    page = client.get("/").text
    assert f'name="tablet-build" content="{srv.BUILD}"' in page   # pages remember which run served them
    assert '<base href="/assets/">' in page


def test_clear_runs_removes_finished_runs_only(server):
    srv, client = server
    for i, status in enumerate(["succeeded", "failed", "aborted", "running", "queued"]):
        _run(srv, f"r{i}", status)
    assert len(client.get("/runs").json()["runs"]) == 5

    res = client.delete("/tablet/runs")
    assert res.status_code == 200 and res.json() == {"deleted": 3}
    left = {r["id"]: r["status"] for r in client.get("/runs").json()["runs"]}
    assert left == {"r3": "running", "r4": "queued"}          # a strike in flight is never cleared


def test_clear_runs_when_empty(server):
    _, client = server
    assert client.delete("/tablet/runs").json() == {"deleted": 0}


def test_page_has_no_removed_panels(server):
    _, client = server
    page = client.get("/").text
    for gone in ("mockCard", "suggestBox", 'data-key="alignDist"'):
        assert gone not in page
    for there in ("btnClearRuns", "inManLat", "btnProfileRefresh", "altWheel", "wheelScroll", "btnWheelAuto"):
        assert there in page
