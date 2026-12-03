import os
import subprocess
import sys
import tempfile
from datetime import timedelta
from pathlib import Path

from conftest import MAIN, auth, new_tenant

from app.models import utcnow

BACKEND = Path(__file__).resolve().parents[1]


def _at(minutes: int) -> str:
    return (utcnow() + timedelta(minutes=minutes)).isoformat()


def test_platform_notices(client, su, root):
    body = {"message": "Upgrade on Sunday 10:00-11:00 UTC", "severity": "warning"}
    assert client.post("/api/platform/notices", json=body, headers=su).status_code == 403
    assert client.get("/api/platform/notices", headers=su).status_code == 403
    live = client.post("/api/platform/notices", json=body, headers=root).json()
    assert live["live"] and live["created_by"] == "admin2"
    later = client.post("/api/platform/notices", json={**body, "message": "later", "starts_at": _at(60)},
                        headers=root).json()
    ended = client.post("/api/platform/notices", json={**body, "message": "ended", "starts_at": _at(-120),
                                                       "ends_at": _at(-60)}, headers=root).json()
    off = client.post("/api/platform/notices", json={**body, "message": "off", "active": False}, headers=root).json()
    bad = {**body, "starts_at": _at(60), "ends_at": _at(30)}
    assert client.post("/api/platform/notices", json=bad, headers=root).status_code == 422

    # Every tenant sees the live notice
    other = new_tenant(client, "noticeco")
    for headers in (su, other, root):
        shown = [n["message"] for n in client.get("/api/platform/notices/current", headers=headers).json()]
        assert shown == [body["message"]]
    assert client.get("/api/platform/notices/current").status_code == 401

    r = client.put(f"/api/platform/notices/{live['id']}", json={**body, "active": False}, headers=root)
    assert r.status_code == 200 and not r.json()["live"]
    assert client.get("/api/platform/notices/current", headers=su).json() == []
    for n in (live, later, ended, off):
        assert client.delete(f"/api/platform/notices/{n['id']}", headers=root).status_code == 204
    assert client.get("/api/platform/notices", headers=root).json() == []


def _login(client, username, password):
    token = client.post("/api/auth/login", json={"username": username, "password": password}).json()["token"]
    client.post("/api/auth/password", json={"current": password, "new": password + "x"}, headers=auth(token))
    return auth(token)


def test_project_admin(client, su):
    users = {}
    for name in ("padmboss", "padmmember", "padmnew"):
        r = client.post("/api/users", json={"username": name, "password": "Padm12345", "role": "reader"}, headers=su)
        users[name] = r.json()["id"]
    boss = users["padmboss"]
    mine = client.post("/api/projects", json={"name": "Padm", "description": "x", "member_ids": [boss, users["padmmember"]],
                                              "admin_ids": [boss]}, headers=su).json()
    assert mine["admin_ids"] == [boss]
    other = client.post("/api/projects", json={"name": "Padm other"}, headers=su).json()
    headers = _login(client, "padmboss", "Padm12345")

    me = client.get("/api/auth/me", headers=headers).json()
    assert me["admin_project_ids"] == [mine["id"]] and mine["id"] in me["edit_project_ids"]
    names = {u["username"] for u in client.get("/api/users/names", headers=headers).json()}
    assert {"padmnew", "main"} <= names
    assert client.get("/api/users", headers=headers).status_code == 403

    change = {**mine, "name": "Renamed", "description": "new", "member_ids": [boss, users["padmnew"]],
              "contributor_ids": [users["padmnew"]]}
    r = client.put(f"/api/projects/{mine['id']}", json=change, headers=headers)
    assert r.status_code == 200, r.text
    got = r.json()
    assert got["name"] == "Padm" and got["description"] == "new"  # name stays with the tenant admin
    assert got["member_ids"] == [boss, users["padmnew"]] and got["contributor_ids"] == [users["padmnew"]]
    r = client.put(f"/api/projects/{mine['id']}", json={**change, "admin_ids": []}, headers=headers)
    assert r.status_code == 409
    assert client.put(f"/api/projects/{other['id']}", json=other, headers=headers).status_code == 403
    assert client.post("/api/projects", json={"name": "Nope"}, headers=headers).status_code == 403

    member = _login(client, "padmnew", "Padm12345")
    assert client.get("/api/users/names", headers=member).status_code == 403


def test_automation_is_a_tenant_feature(client, su):
    assert client.get("/api/vm-jobs", headers=su).status_code == 200
    assert client.get("/api/machines", headers=su).status_code == 200
    r = client.post("/api/users", json={"username": "autoreader", "password": "Auto12345", "role": "reader"}, headers=su)
    reader = _login(client, "autoreader", "Auto12345")
    assert client.get("/api/vm-jobs", headers=reader).status_code == 403
    features = client.get("/api/settings/features", headers=su).json()
    features["automation"] = {"roles": [], "users": [r.json()["id"]]}
    assert client.put("/api/settings/features", json=features, headers=su).status_code == 200
    assert client.get("/api/vm-jobs", headers=reader).status_code == 200
    assert client.get("/api/machines", headers=reader).status_code == 403  # servers stay with admins
    features["automation"] = {"roles": [], "users": []}
    client.put("/api/settings/features", json=features, headers=su)


def test_super_admin_automation_on_master_and_in_tenant(client, su, root):
    server = {"name": "rootbox", "host": "203.0.113.5", "username": "ops", "auth": "password", "password": "x"}
    assert client.post("/api/machines", json=server, headers=root).status_code == 201
    assert [m["name"] for m in client.get("/api/machines", headers=root).json()] == ["rootbox"]
    assert "rootbox" not in [m["name"] for m in client.get("/api/machines", headers=su).json()]
    # In an opened tenant he sees the tenant's servers, not the master ones
    visiting = {**root, "X-Tenant": MAIN}
    assert "rootbox" not in [m["name"] for m in client.get("/api/machines", headers=visiting).json()]
    mid = client.get("/api/machines", headers=root).json()[0]["id"]
    assert client.delete(f"/api/machines/{mid}", headers=root).status_code == 204


SPLIT = """
from app import master, tenancy
from app.auth import hash_password
from app.database import upgrade_schema
from app.models import AppSetting, Project, Tenant, User
from sqlalchemy import select

upgrade_schema()
with tenancy.session_for("master") as db:  # an old install: data next to the super admin
    db.add(Tenant(slug="admin", name="admin2"))
    db.add(User(username="admin", name="Super Admin", role="superadmin", password_hash=hash_password("Old12345")))
    db.add(User(username="bob", role="reader", password_hash=hash_password("Bob123456")))
    db.add(Project(name="General", member_ids=[2]))
    db.commit()
tenancy.load()
master.split_master()
master.split_master()  # runs once

assert tenancy.slugs() == ["master", "default"], tenancy.slugs()
assert tenancy.canonical("admin") == "default" and tenancy.name("master") == "master"
with tenancy.session_for("master") as db:
    assert [(u.username, u.role) for u in db.scalars(select(User))] == [("admin2", "superadmin")]
    assert db.scalar(select(Project.id)) is None
    assert db.get(AppSetting, "master_split").value == {"slug": "default"}
with tenancy.session_for("admin") as db:  # old links still work
    assert sorted((u.username, u.role, u.name) for u in db.scalars(select(User))) == [
        ("admin", "admin", "Admin"), ("bob", "reader", "")]
    assert db.scalar(select(Project.name)) == "General" and db.scalar(select(Tenant.id)) is None
assert (tenancy.DATA_DIR.parent / "main.db.before-master.bak").exists()
print("SPLIT-OK")
"""


def test_old_install_moves_to_default_tenant():
    data = Path(tempfile.mkdtemp(prefix="mau-split-"))
    env = {**os.environ, "DATABASE_URL": f"sqlite:///{(data / 'main.db').as_posix()}", "BACKUP_DIR": str(data / "b")}
    out = subprocess.run([sys.executable, "-c", SPLIT], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=120)
    assert "SPLIT-OK" in out.stdout, out.stderr[-3000:]
