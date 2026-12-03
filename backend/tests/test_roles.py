"""Roles (reader, contributor, admin, super admin), contributors per project, and features shared by role or user."""
import time

from sqlalchemy import text
from sqlalchemy.orm import Session

from conftest import auth

from app import database, vms
from app.models import User

M, J, F = "/api/machines", "/api/vm-jobs", "/api/settings/features"
OFF = {"maintenance": {"roles": [], "users": []}, "status_pages": {"roles": [], "users": []},
       "automation": {"roles": [], "users": []}}


def user(client, su, name, role="reader"):
    name = name.replace("-", "")  # user names: small letters and digits only
    body = {"username": name, "password": "Role12345", "role": role}
    r = client.post("/api/users", json=body, headers=su)
    assert r.status_code == 201, r.text
    token = client.post("/api/auth/login", json={"username": name, "password": "Role12345"}).json()["token"]
    client.post("/api/auth/password", json={"current": "Role12345", "new": "Role123456"}, headers=auth(token))
    return r.json()["id"], auth(token)


def project(client, su, name, members, contributors=()):
    r = client.post("/api/projects", json={"name": name, "member_ids": members, "contributor_ids": list(contributors)},
                    headers=su)
    assert r.status_code == 201, r.text
    return r.json()["id"]


def monitor(name, project_id):
    return {"name": name, "type": "http", "target": "https://example.com", "project_id": project_id}


def test_member_is_now_reader(client, su, tmp_path):
    uid, _ = user(client, su, "old-member", role="member")
    assert next(u for u in client.get("/api/users", headers=su).json() if u["id"] == uid)["role"] == "reader"

    eng = database.make_engine(f"sqlite:///{(tmp_path / 'old.db').as_posix()}")
    database.upgrade_schema(eng)
    with Session(eng) as db:
        db.add(User(username="m", role="member", password_hash="x"))
        db.commit()
    with eng.begin() as conn:
        conn.execute(text("DELETE FROM schema_migrations WHERE version = 6"))
    database.upgrade_schema(eng)
    with eng.connect() as conn:
        assert conn.scalar(text("SELECT role FROM users WHERE username = 'm'")) == "reader"
    eng.dispose()


def test_contributor_changes_only_own_projects(client, su):
    rid, reader = user(client, su, "r-reader")
    cid, contrib = user(client, su, "r-contrib", role="contributor")
    pid, picked = user(client, su, "r-picked")  # reader made contributor in one project
    p1 = project(client, su, "Role P1", [rid, cid, pid], contributors=[pid, 999])
    p2 = project(client, su, "Role P2", [rid, pid])
    assert next(p for p in client.get("/api/projects", headers=su).json() if p["id"] == p1)["contributor_ids"] == [pid]

    assert client.post("/api/monitors", json=monitor("r-a", p1), headers=reader).status_code == 403
    assert client.post("/api/monitors", json=monitor("r-b", p2), headers=picked).status_code == 403
    mine = client.post("/api/monitors", json=monitor("r-c", p1), headers=picked)
    assert mine.status_code == 201, mine.text
    m = mine.json()
    assert client.post("/api/monitors", json=monitor("r-d", p1), headers=contrib).status_code == 201
    assert client.post("/api/monitors", json=monitor("r-e", p2), headers=contrib).status_code == 403

    assert client.post(f"/api/monitors/{m['id']}/pause", headers=picked).json()["status"] == "paused"
    assert client.post(f"/api/monitors/{m['id']}/resume", headers=reader).status_code == 403
    assert client.put(f"/api/monitors/{m['id']}", json=monitor("r-c2", p1), headers=picked).json()["name"] == "r-c2"
    assert client.put(f"/api/monitors/{m['id']}", json=monitor("r-c2", p2), headers=picked).status_code == 403
    assert client.delete(f"/api/monitors/{m['id']}", headers=picked).status_code == 403
    assert client.post("/api/monitors/bulk", json={"ids": [m["id"]], "action": "delete"}, headers=contrib).status_code == 403
    assert client.post("/api/projects", json={"name": "x"}, headers=contrib).status_code == 403

    me = client.get("/api/auth/me", headers=picked).json()
    assert me["role"] == "reader" and me["edit_project_ids"] == [p1] and me["features"] == []
    assert client.get("/api/auth/me", headers=reader).json()["edit_project_ids"] == []
    assert client.get("/api/auth/me", headers=su).json()["edit_project_ids"] is None


def test_features_by_role_and_by_user(client, su):
    rid, reader = user(client, su, "f-reader")
    cid, contrib = user(client, su, "f-contrib", role="contributor")
    p1 = project(client, su, "Feat P1", [rid, cid])
    p2 = project(client, su, "Feat P2", [])
    own = client.post("/api/monitors", json=monitor("f-own", p1), headers=su).json()
    other = client.post("/api/monitors", json=monitor("f-other", p2), headers=su).json()
    window = {"title": "Patch", "starts_at": "2030-01-01T00:00:00Z", "ends_at": "2030-01-01T01:00:00Z"}

    assert client.get(F, headers=su).json() == OFF
    assert client.get(F, headers=contrib).status_code == 403
    assert client.post("/api/maintenance", json={**window, "monitor_ids": [own["id"]]}, headers=contrib).status_code == 403

    rules = {**OFF, "maintenance": {"roles": ["contributor", "admin"], "users": []},
             "status_pages": {"roles": [], "users": [rid, 999]}}
    saved = client.put(F, json=rules, headers=su)
    assert saved.status_code == 422  # only reader and contributor can be picked
    rules["maintenance"]["roles"] = ["contributor"]
    saved = client.put(F, json=rules, headers=su).json()
    assert saved["status_pages"]["users"] == [rid]
    try:
        assert client.get("/api/auth/me", headers=contrib).json()["features"] == ["maintenance"]
        assert client.get("/api/auth/me", headers=reader).json()["features"] == ["status_pages"]

        r = client.post("/api/maintenance", json={**window, "monitor_ids": [own["id"]]}, headers=contrib)
        assert r.status_code == 201, r.text
        for ids in ([], [other["id"]], [own["id"], other["id"]]):
            bad = client.post("/api/maintenance", json={**window, "monitor_ids": ids}, headers=contrib)
            assert bad.status_code == 403
        hidden = client.post("/api/maintenance", json={**window, "monitor_ids": [other["id"]]}, headers=su).json()
        seen = [w["id"] for w in client.get("/api/maintenance", headers=contrib).json()]
        assert r.json()["id"] in seen and hidden["id"] not in seen
        assert client.delete(f"/api/maintenance/{hidden['id']}", headers=contrib).status_code == 403
        assert client.delete(f"/api/maintenance/{r.json()['id']}", headers=contrib).status_code == 204
        client.delete(f"/api/maintenance/{hidden['id']}", headers=su)

        # reader with the feature sees pages of their services but cannot change them
        page = client.post("/api/status-pages", json={"slug": "feat-page", "title": "F", "monitor_ids": [own["id"]]},
                           headers=su).json()
        assert [p["id"] for p in client.get("/api/status-pages", headers=reader).json()] == [page["id"]]
        r = client.post("/api/status-pages", json={"slug": "feat-r", "title": "R", "monitor_ids": [own["id"]]},
                        headers=reader)
        assert r.status_code == 403
        assert client.post("/api/status-pages", json={"slug": "feat-c", "title": "C", "monitor_ids": [own["id"]]},
                           headers=contrib).status_code == 403  # status pages are not shared with contributors
        client.delete(f"/api/status-pages/{page['id']}", headers=su)
    finally:
        client.put(F, json=OFF, headers=su)


def _wait(client, headers, job_id, run_id):
    for _ in range(100):
        if client.get(f"{J}/{job_id}/runs/{run_id}", headers=headers).json()["status"] != "running" \
                and job_id not in vms._running:
            return
        time.sleep(0.1)


def test_automation_shared_by_project(client, su, monkeypatch):
    monkeypatch.setattr(vms, "alert", lambda *a: None)
    rid, reader = user(client, su, "a-reader")
    cid, contrib = user(client, su, "a-contrib", role="contributor")
    p1 = project(client, su, "Auto P1", [rid, cid])
    p2 = project(client, su, "Auto P2", [cid])
    server = {"host": "10.0.0.1", "username": "u", "password": "S3cret-pass"}
    shared = client.post(M, json={**server, "name": "a-shared", "project_ids": [p1]}, headers=su).json()
    private = client.post(M, json={**server, "name": "a-private"}, headers=su).json()
    assert shared["project_ids"] == [p1]
    job = {"name": "a-job", "project_id": p1, "machine_ids": [shared["id"]], "steps": ["echo hi"]}

    assert client.get(J, headers=contrib).status_code == 403
    client.put(F, json={**OFF, "automation": {"roles": ["contributor"], "users": [rid]}}, headers=su)
    try:
        assert "automation" in client.get("/api/auth/me", headers=contrib).json()["features"]
        servers = client.get(f"{J}/servers", headers=contrib).json()
        assert [s["name"] for s in servers] == ["a-shared"] and "host" not in servers[0]
        assert client.get(M, headers=contrib).status_code == 403

        for bad in ({"machine_ids": [private["id"]]}, {"project_id": p2}, {"project_id": None},
                    {"kind": "backup", "source": "app", "dest_id": shared["id"]}):
            assert client.post(J, json={**job, **bad}, headers=contrib).status_code == 403
        made = client.post(J, json=job, headers=contrib)
        assert made.status_code == 201, made.text
        jid = made.json()["id"]
        hidden = client.post(J, json={**job, "name": "a-hidden", "project_id": None, "machine_ids": [private["id"]]},
                             headers=su).json()

        assert [j["id"] for j in client.get(J, headers=reader).json()] == [jid]
        assert client.post(f"{J}/{jid}/run", headers=reader).status_code == 403
        assert client.put(f"{J}/{jid}", json=job, headers=reader).status_code == 403
        assert client.get(f"{J}/{hidden['id']}/runs", headers=reader).status_code == 404
        run = client.post(f"{J}/{jid}/run", headers=contrib)
        assert run.status_code == 200, run.text
        _wait(client, contrib, jid, run.json()["id"])
        assert len(client.get(f"{J}/{jid}/runs", headers=reader).json()) == 1
        assert client.put(f"{J}/{jid}", json={**job, "steps": ["echo two"]}, headers=contrib).status_code == 200
        assert client.delete(f"{J}/{jid}", headers=contrib).status_code == 403
    finally:
        client.put(F, json=OFF, headers=su)
        for j in client.get(J, headers=su).json():
            client.delete(f"{J}/{j['id']}", headers=su)
        for m in (shared, private):
            client.delete(f"{M}/{m['id']}", headers=su)
    assert client.get(J, headers=reader).status_code == 403
