from __future__ import annotations

import time

from fastapi.testclient import TestClient


def poll(api: TestClient, session_id: str, state: str, timeout: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = api.get(f"/api/v1/setup/{session_id}").json()
        if current["state"] == state:
            return current
        time.sleep(0.02)
    raise AssertionError(f"setup never reached {state}: {current}")


def test_setup_from_the_gui(api: TestClient) -> None:
    services = {s["name"]: s for s in api.get("/api/v1/services").json()}
    assert services["link"]["setup"] is True
    assert services["link"]["state"] == "needs_config"
    assert services["fake"]["setup"] is False

    started = api.post("/api/v1/services/link/setup")
    assert started.status_code == 201
    session = started.json()["session_id"]
    assert api.post("/api/v1/services/link/setup").status_code == 409  # one at a time

    ask = poll(api, session, "ask")
    assert ask["fields"][0] == {
        "name": "phone",
        "label": "Numéro",
        "kind": "tel",
        "hint": "",
        "optional": False,
    }
    assert (
        api.post(
            f"/api/v1/setup/{session}/input", json={"values": {"phone": "+33611111111"}}
        ).status_code
        == 204
    )
    ask = poll(api, session, "ask")
    assert ask["fields"][0]["kind"] == "secret"
    api.post(f"/api/v1/setup/{session}/input", json={"values": {"pin": "0000"}})
    done = poll(api, session, "done")
    assert done["message"] == "Associé à +33611111111"
    assert "0000" not in str(done)
    # No answer is taken once the service is not asking.
    late = api.post(f"/api/v1/setup/{session}/input", json={"values": {"pin": "1"}})
    assert late.status_code == 409

    services = {s["name"]: s for s in api.get("/api/v1/services").json()}
    assert services["link"]["state"] == "ready"


def test_setup_errors_and_cancel(api: TestClient) -> None:
    assert api.post("/api/v1/services/nope/setup").status_code == 404
    assert api.post("/api/v1/services/fake/setup").status_code == 409
    assert api.get("/api/v1/setup/missing").status_code == 404

    session = api.post("/api/v1/services/link/setup").json()["session_id"]
    poll(api, session, "ask")
    too_long = {"values": {"phone": "9" * 600}}
    assert api.post(f"/api/v1/setup/{session}/input", json=too_long).status_code == 422
    assert api.delete(f"/api/v1/setup/{session}").status_code == 204
    assert api.get(f"/api/v1/setup/{session}").status_code == 404
    # The service can be set up again once the first session is gone.
    assert api.post("/api/v1/services/link/setup").status_code == 201


def test_setup_needs_auth(client: TestClient) -> None:
    assert client.post("/api/v1/services/link/setup").status_code == 401
