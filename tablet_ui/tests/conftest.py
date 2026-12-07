# conftest.py — repo root + strike_backend on sys.path, and a private data dir,
# claim file and telemetry port for every test, so no test touches the real
# tablet database or the aircraft.
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
for p in (str(ROOT), str(ROOT / "strike_backend")):
    if p not in sys.path:
        sys.path.insert(0, p)


@pytest.fixture()
def server(tmp_path, monkeypatch):
    """The tablet server app, started with its own temp database."""
    import importlib

    monkeypatch.setenv("TABLET_DATA_DIR", str(tmp_path / "tablet"))
    monkeypatch.setenv("TABLET_MAVLINK_CONN", "udpin:127.0.0.1:14596")
    monkeypatch.setenv("STRIKE_FC_CLAIM_FILE", str(tmp_path / "claim.json"))
    import tablet_ui.server as srv

    srv = importlib.reload(srv)   # settings are read at import time
    from fastapi.testclient import TestClient

    with TestClient(srv.app) as client:
        yield srv, client
