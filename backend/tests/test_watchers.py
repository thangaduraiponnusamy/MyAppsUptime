import asyncio
from types import SimpleNamespace

import httpx
import pytest

from conftest import MAIN

from app import checks, scheduler, tenancy
from app.checks import CheckResult
from app.models import Monitor

REALM = 'Bearer realm="https://auth.example.com/token",service="registry.example.com"'


def image(target, keyword=None, user=None, secret=None):
    return SimpleNamespace(type="image", target=target, keyword=keyword, watch_user=user, watch_secret=secret,
                           timeout_sec=5, retries=0, latency_threshold_ms=None, port=None)


@pytest.fixture
def registry(monkeypatch):
    """Fake registry with token sign-in; returns the requests it got."""
    state = {"tags": [], "digest": "sha256:" + "a" * 64, "password": None, "seen": []}

    def handler(request: httpx.Request) -> httpx.Response:
        state["seen"].append(request)
        if request.url.host == "auth.example.com":
            if state["password"] and request.headers.get("authorization") != checks._basic(
                    httpx.BasicAuth("bot", state["password"])):
                return httpx.Response(401)
            return httpx.Response(200, json={"token": "t1"})
        if request.headers.get("authorization") != "Bearer t1":
            return httpx.Response(401, headers={"www-authenticate": REALM})
        if request.url.path.endswith("/tags/list"):
            if request.url.params.get("last"):
                return httpx.Response(200, json={"tags": state["tags"][2:]})
            return httpx.Response(200, json={"tags": state["tags"][:2]},
                                  headers={"link": '</v2/team/app/tags/list?last=x&n=1000>; rel="next"'})
        if "/manifests/" in request.url.path:
            return httpx.Response(200, headers={"docker-content-digest": state["digest"]})
        return httpx.Response(404)

    real = httpx.AsyncClient
    monkeypatch.setattr(checks.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    return state


def test_image_ref():
    assert checks.image_ref("nginx") == ("registry-1.docker.io", "library/nginx", "")
    assert checks.image_ref("nginx:1.27.0-alpine") == ("registry-1.docker.io", "library/nginx", "1.27.0-alpine")
    assert checks.image_ref("grafana/grafana:11.0") == ("registry-1.docker.io", "grafana/grafana", "11.0")
    assert checks.image_ref("ghcr.io/org/app") == ("ghcr.io", "org/app", "")
    assert checks.image_ref("registry.example.com:5000/team/app:2") == ("registry.example.com:5000", "team/app", "2")
    assert checks.target_host(image("registry.example.com:5000/team/app")) == ("registry.example.com", 5000)


def test_newest_version_and_update_available(registry):
    registry["tags"] = ["1.9.0", "latest", "1.10.0", "1.10.0-alpine", "2.0.0-rc1", "1.2"]
    r = asyncio.run(checks.check_image(image("registry.example.com/team/app")))
    assert (r.status, r.value, r.message) == ("up", "1.10.0", "Newest version 1.10.0")
    r = asyncio.run(checks.check_image(image("registry.example.com/team/app:1.9.0")))
    assert r.value == "1.10.0" and r.message == "Update available: 1.9.0 -> 1.10.0"
    # the pinned tag's shape (-alpine) picks which tags count
    r = asyncio.run(checks.check_image(image("registry.example.com/team/app:1.9.0-alpine")))
    assert r.value == "1.10.0-alpine"
    r = asyncio.run(checks.check_image(image("registry.example.com/team/app", keyword=r"\d+\.\d+\.\d+-rc\d+")))
    assert r.value == "2.0.0-rc1"
    assert checks.image_behind(SimpleNamespace(type="image", target="x/app:1.9.0", keyword=None, watch_value="1.10.0"))
    assert not checks.image_behind(SimpleNamespace(type="image", target="x/app:1.10.0", keyword=None, watch_value="1.10.0"))


def test_digest_for_latest_and_sign_in(registry):
    registry["password"] = "pw"
    r = asyncio.run(checks.run_check(image("registry.example.com/team/app:latest")))
    assert r.status == "down" and "needs a user and password" in r.message
    r = asyncio.run(checks.run_check(image("registry.example.com/team/app:latest", user="bot", secret="nope")))
    assert r.status == "down" and "sign-in failed" in r.message
    r = asyncio.run(checks.check_image(image("registry.example.com/team/app:latest", user="bot", secret="pw")))
    assert r.value == registry["digest"] and r.message.startswith("latest is sha256:")
    assert all(q.url.host in ("registry.example.com", "auth.example.com") for q in registry["seen"])


def test_image_monitor_change_alerts_and_seen(client, su, monkeypatch):
    sent = []

    async def fake_deliver(tenant, monitor_id, channels, alert, emails, smtp):
        sent.append(alert)
    monkeypatch.setattr(scheduler, "deliver", fake_deliver)
    body = {"name": "app image", "type": "image", "target": "registry.example.com/team/app:1.0.0",
            "watch_user": "bot", "watch_password": "S3cret-reg"}
    r = client.post("/api/monitors", json=body, headers=su)
    assert r.status_code == 201, r.text
    m = r.json()
    assert m["watch_secret_set"] and "S3cret-reg" not in r.text and "watch_password" not in m
    for bad in ({"target": "bad image!"}, {"probe_id": 1}, {"keyword": "("}):
        assert client.post("/api/monitors", json={**body, **bad}, headers=su).status_code == 422

    def record(value):
        asyncio.run(scheduler.record_result(MAIN, m["id"], CheckResult("up", 5.0, "ok", value=value)))
        return client.get(f"/api/monitors/{m['id']}", headers=su).json()

    got = record("1.0.0")
    assert got["watch_value"] == got["watch_seen"] == "1.0.0" and not sent  # first value is the baseline
    got = record("1.1.0")
    assert got["watch_value"] == "1.1.0" and got["watch_seen"] == "1.0.0" and got["watch_behind"]
    assert [(a.status, a.headline) for a in sent] == [("update", "New version 1.1.0")]
    record("1.1.0")
    assert len(sent) == 1
    got = client.post(f"/api/monitors/{m['id']}/seen", headers=su).json()
    assert got["watch_seen"] == "1.1.0"

    # saving without a password keeps it; a new target starts a new baseline
    r = client.put(f"/api/monitors/{m['id']}", json={**body, "watch_password": "", "notify_changes": False,
                                                       "target": "registry.example.com/team/app:1.1.0"}, headers=su)
    got = r.json()
    assert got["watch_secret_set"] and got["watch_value"] is None
    with tenancy.session_for(MAIN) as db:
        assert db.get(Monitor, m["id"]).watch_secret == "S3cret-reg"
    record("1.1.0")
    record("1.2.0")
    assert len(sent) == 1  # change alerts turned off
    r = client.put(f"/api/monitors/{m['id']}", json={**body, "watch_user": ""}, headers=su)
    assert not r.json()["watch_secret_set"]
    client.delete(f"/api/monitors/{m['id']}", headers=su)


def test_file_monitor_needs_a_server(client, su, monkeypatch, tmp_path):
    body = {"name": "conf", "type": "file", "target": str(tmp_path / "app.conf")}
    assert client.post("/api/monitors", json=body, headers=su).status_code == 422
    monkeypatch.setenv("LOCAL_COMMANDS", "true")
    server = client.post("/api/machines", json={"name": "here", "local": True}, headers=su).json()
    m = client.post("/api/monitors", json={**body, "machine_id": server["id"]}, headers=su).json()
    from app import vms
    r = vms.check_file(MAIN, server["id"], m["target"])
    assert r.status == "down" and "not found" in r.message
    (tmp_path / "app.conf").write_text("a=1")
    r = vms.check_file(MAIN, server["id"], m["target"])
    assert r.status == "up" and r.value.startswith("3:") and "3 bytes" in r.message
    r = client.delete(f"/api/machines/{server['id']}", headers=su)
    assert r.status_code == 409 and "conf" in r.json()["detail"]
    client.delete(f"/api/monitors/{m['id']}", headers=su)
    client.delete(f"/api/machines/{server['id']}", headers=su)
