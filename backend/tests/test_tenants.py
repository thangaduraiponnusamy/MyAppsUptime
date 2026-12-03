import pytest
from conftest import MAIN, auth, new_tenant

from app import notifier, tenancy
from app.config import put_setting


def test_tenant_lifecycle(client, su, root, data_dir):
    body = {"slug": "acme", "name": "Acme", "admin_password": "Acme12345"}
    assert client.post("/api/tenants", json=body, headers=su).status_code == 403  # tenant admins cannot
    assert client.post("/api/tenants", json=body, headers=root).status_code == 201
    assert (data_dir / "tenants" / "acme.db").exists()
    assert client.post("/api/tenants", json=body, headers=root).status_code == 409

    token = client.post("/api/auth/login", json={"username": "acme", "password": "Acme12345"}).json()["token"]
    client.post("/api/auth/password", json={"current": "Acme12345", "new": "Acme123456"}, headers=auth(token))
    r = client.post("/api/monitors", json={"name": "acme", "type": "http", "target": "http://203.0.113.9:9"},
                    headers=auth(token))
    assert r.status_code == 201
    assert len(client.get("/api/monitors", headers=auth(token)).json()) == 1
    assert len(client.get("/api/monitors", headers={**auth(token), "X-Tenant": MAIN}).json()) == 1  # ignored
    assert client.get("/api/tenants", headers=auth(token)).status_code == 403

    assert client.delete("/api/tenants/acme", headers=root).status_code == 204
    assert not (data_dir / "tenants" / "acme.db").exists()
    assert client.get("/api/monitors", headers=auth(token)).status_code == 401


def test_super_admin_on_master(client, root):
    # Tenant data needs an opened tenant
    for path in ("/api/monitors", "/api/users", "/api/projects", "/api/settings/database", "/api/settings/features",
                 "/api/export", "/api/maintenance", "/api/status-pages"):
        assert client.get(path, headers=root).status_code == 403, path
    # Platform pages work on master
    for path in ("/api/tenants", "/api/platform/notices", "/api/settings/general", "/api/settings/smtp",
                 "/api/settings/server", "/api/notifications", "/api/audit", "/api/logins",
                 "/api/security/failed-logins", "/api/vm-jobs", "/api/machines"):
        assert client.get(path, headers=root).status_code == 200, path
    me = client.get("/api/auth/me", headers=root).json()
    assert me["role"] == "superadmin" and me["tenant"] == "master" and me["username"] == "admin2"
    assert me["features"] == ["automation"]


def test_super_admin_sets_own_email(client, su, root):
    assert client.put("/api/auth/email", json={"email": "root@example.com"}, headers=su).status_code == 403
    assert client.put("/api/auth/email", json={"email": "bad"}, headers=root).status_code == 422
    r = client.put("/api/auth/email", json={"email": "root@example.com"}, headers=root)
    assert r.status_code == 200 and r.json()["email"] == "root@example.com"
    client.put("/api/auth/email", json={"email": ""}, headers=root)


def test_super_admin_verifies_email_with_code(client, su, root, monkeypatch):
    sent = []

    async def fake_send(smtp, to, subject, body):
        sent.append(subject.rsplit(" ", 1)[-1])
    monkeypatch.setattr(notifier, "send_text", fake_send)
    monkeypatch.setattr(notifier, "smtp_ready", lambda smtp: True)
    me = client.put("/api/auth/email", json={"email": "root@example.com"}, headers=root).json()
    assert me["email_verified"] is False
    assert client.post("/api/auth/email/code", headers=su).status_code == 403
    r = client.post("/api/auth/email/code", headers=root)
    assert r.status_code == 200 and r.json()["minutes"] == 5
    wrong = "000000" if sent[-1] != "000000" else "111111"
    assert client.post("/api/auth/email/verify", json={"code": wrong}, headers=root).status_code == 400
    r = client.post("/api/auth/email/verify", json={"code": sent[-1]}, headers=root)
    assert r.status_code == 200 and r.json()["email_verified"] is True
    # A code works once
    assert client.post("/api/auth/email/verify", json={"code": sent[-1]}, headers=root).status_code == 400
    # A new address must be verified again
    me = client.put("/api/auth/email", json={"email": "other@example.com"}, headers=root).json()
    assert me["email_verified"] is False
    client.put("/api/auth/email", json={"email": ""}, headers=root)


def test_default_tenant_is_master(client, root):
    rows = client.get("/api/tenants", headers=root).json()
    assert rows[0]["slug"] == "master" and rows[0]["name"] == "master" and rows[0]["admins"] == ["admin2"]
    r = client.put("/api/tenants/master", json={"name": "Other", "active": True}, headers=root)
    assert r.status_code == 409
    for slug in ("master", "admin", "admin2", "administrator", "with-dash", "Upper"):
        body = {"slug": slug, "name": f"X {slug}", "admin_password": "Xx1234567"}
        assert client.post("/api/tenants", json=body, headers=root).status_code == 422, slug


def test_user_name_rules(client, su, root):
    for name in ("admin", "administrator", "admin2", "Bob", "bob.smith", "bob-1", "b"):
        r = client.post("/api/users", json={"username": name, "password": "User12345"}, headers=su)
        assert r.status_code == 422, name
    r = client.post("/api/users", json={"username": "bob1", "password": "User12345", "email": "bob@example.com"},
                    headers=su)
    assert r.status_code == 201
    other = new_tenant(client, "rules")
    assert client.post("/api/users", json={"username": "bob1", "password": "User12345"},
                       headers=other).status_code == 409  # unique across tenants
    same_mail = {"username": "bob2", "password": "User12345", "email": "BOB@example.com"}
    assert client.post("/api/users", json=same_mail, headers=other).status_code == 409
    body = {"slug": "bob1", "name": "Bob tenant", "admin_password": "Xx1234567"}
    assert client.post("/api/tenants", json=body, headers=root).status_code == 409  # user name taken
    body = {"slug": "mailco", "name": "Mailco", "admin_password": "Xx1234567", "admin_email": "bob@example.com"}
    assert client.post("/api/tenants", json=body, headers=root).status_code == 409
    assert client.put("/api/auth/email", json={"email": "bob@example.com"}, headers=root).status_code == 409


def test_tenant_names_are_unique(client, root):
    new_tenant(client, "uniqa")
    body = {"slug": "uniqb", "name": "UNIQA", "admin_password": "Xx1234567"}
    assert client.post("/api/tenants", json=body, headers=root).status_code == 409
    body = {"slug": "uniqb", "name": "Master", "admin_password": "Xx1234567"}
    assert client.post("/api/tenants", json=body, headers=root).status_code == 409
    new_tenant(client, "uniqb")
    r = client.put("/api/tenants/uniqb", json={"name": "uniqa", "active": True}, headers=root)
    assert r.status_code == 409


def test_builtin_tenant_user(client, root):
    admin = new_tenant(client, "builtin")
    users = client.get("/api/users", headers=admin).json()
    me = next(u for u in users if u["username"] == "builtin")
    assert me["role"] == "admin" and me["builtin"] is True
    second = client.post("/api/users", json={"username": "builtin2", "role": "admin", "password": "Multi12345"},
                         headers=admin).json()
    login = client.post("/api/auth/login", json={"username": "builtin2", "password": "Multi12345"}).json()
    client.post("/api/auth/password", json={"current": "Multi12345", "new": "Multi123456"},
                headers=auth(login["token"]))
    other_admin = auth(login["token"])
    assert client.delete(f"/api/users/{me['id']}", headers=other_admin).status_code == 409
    demote = {"username": "builtin", "role": "reader"}
    assert client.put(f"/api/users/{me['id']}", json=demote, headers=other_admin).status_code == 409
    rename = {"username": "builtin", "name": "New name", "role": "admin"}
    assert client.put(f"/api/users/{me['id']}", json=rename, headers=other_admin).status_code == 200
    assert client.delete(f"/api/users/{second['id']}", headers=admin).status_code == 204
    listed = {t["slug"]: t for t in client.get("/api/tenants", headers=root).json()}
    assert listed["builtin"]["login"] == "builtin"


def test_super_admin_resets_tenant_password_and_opens_tenant(client, root):
    new_tenant(client, "visit")
    r = client.put("/api/tenants/visit/password", json={"password": "Visit12345", "must_change": False},
                   headers=root)
    assert r.status_code == 200 and r.json()["login"] == "visit"
    login = client.post("/api/auth/login", json={"username": "visit", "password": "Visit12345"}).json()
    assert login["must_change_password"] is False
    assert client.put("/api/tenants/master/password", json={"password": "Visit12345"}, headers=root).status_code == 404

    inside = {**root, "X-Tenant": "visit"}
    assert client.get("/api/monitors", headers=inside).status_code == 200
    me = client.get("/api/auth/me", headers=inside).json()
    assert me["active_tenant"] == "visit" and me["tenant"] == "master" and me["open_tenants"] is True
    assert client.put("/api/tenants/settings", json={"open_tenants": False}, headers=root).status_code == 200
    try:
        assert client.get("/api/monitors", headers=inside).status_code == 403
        assert client.get("/api/auth/me", headers=root).json()["open_tenants"] is False
    finally:
        client.put("/api/tenants/settings", json={"open_tenants": True}, headers=root)


def test_old_tenants_get_builtin_user(client, root):
    from sqlalchemy import select

    from app.models import User
    from app.tenants_api import ensure_tenant_logins
    new_tenant(client, "oldco")
    with tenancy.session_for("oldco") as db:
        db.delete(db.scalar(select(User).where(User.username == "oldco")))
        db.commit()
    ensure_tenant_logins()
    with tenancy.session_for("oldco") as db:
        user = db.scalar(select(User).where(User.username == "oldco"))
        assert user.role == "admin" and user.must_change_password


def test_tenant_admin_cannot_make_super_admins(client, su):
    body = {"username": "wantsuper", "password": "Super12345", "role": "superadmin"}
    assert client.post("/api/users", json=body, headers=su).status_code == 422


def test_tenant_allows_multiple_admins(client, root):
    as_admin = new_tenant(client, "multi")
    second = {"username": "multiadmin2", "role": "admin", "password": "Multi12345"}
    r = client.post("/api/users", json=second, headers=as_admin)
    assert r.status_code == 201
    member = client.post("/api/users", json={"username": "multimember", "password": "Multi12345"}, headers=as_admin)
    assert client.put(f"/api/users/{member.json()['id']}", json={"username": "multimember", "role": "admin"},
                      headers=as_admin).status_code == 200
    listed = {t["slug"]: t for t in client.get("/api/tenants", headers=root).json()}
    assert listed["multi"]["admins"] == ["multi", "multiadmin2", "multimember"]


def test_tenant_admin_resets_password(client):
    admin = new_tenant(client, "rst")
    user = client.post("/api/users", json={"username": "rstuser", "password": "User12345"}, headers=admin)
    uid = user.json()["id"]
    r = client.put(f"/api/users/{uid}", json={"username": "rstuser", "password": "NewPass123"}, headers=admin)
    assert r.status_code == 200
    assert client.post("/api/auth/login", json={"username": "rstuser", "password": "User12345"}).status_code == 401
    login = client.post("/api/auth/login", json={"username": "rstuser", "password": "NewPass123"})
    assert login.status_code == 200 and login.json()["must_change_password"] is True


def test_deleted_user_is_gone_and_name_can_be_reused(client, su):
    team = client.post("/api/projects", json={"name": "Delteam"}, headers=su).json()
    body = {"username": "deluser", "password": "Del123456", "email": "del@example.com", "role": "admin"}
    old = client.post("/api/users", json=body, headers=su).json()
    client.put(f"/api/projects/{team['id']}", json={**team, "member_ids": [old["id"]], "admin_ids": [old["id"]]},
               headers=su)
    token = client.post("/api/auth/login", json={"username": "deluser", "password": "Del123456"}).json()["token"]
    assert client.delete(f"/api/users/{old['id']}", headers=su).status_code == 204
    assert client.get("/api/auth/me", headers=auth(token)).status_code == 401
    assert client.post("/api/auth/login", json={"username": "deluser", "password": "Del123456"}).status_code == 401
    project = next(p for p in client.get("/api/projects", headers=su).json() if p["id"] == team["id"])
    assert old["id"] not in project["member_ids"] and old["id"] not in project["admin_ids"]
    logins = client.get("/api/logins", params={"limit": 500}, headers=su).json()
    assert "deluser (deleted)" in {e["username"] for e in logins} and "deluser" not in {e["username"] for e in logins}

    other = new_tenant(client, "reuse")  # same name and email again, in another tenant: a new user
    new = client.post("/api/users", json={**body, "role": "reader"}, headers=other).json()
    assert new["uid"] and new["uid"] != old["uid"] and new["project_ids"] == []
    fresh = client.post("/api/auth/login", json={"username": "deluser", "password": "Del123456"}).json()
    assert fresh["must_change_password"] is True
    me = client.get("/api/auth/me", headers=auth(fresh["token"])).json()
    assert me["tenant"] == "reuse" and me["role"] == "reader"
    client.post("/api/auth/password", json={"current": "Del123456", "new": "Del1234567"}, headers=auth(fresh["token"]))
    history = client.get("/api/logins", headers=auth(fresh["token"])).json()
    assert [e["username"] for e in history] == ["deluser"]  # no old history


def test_deleted_tenant_is_not_recreated():
    with pytest.raises(LookupError):
        tenancy.session_for("ghost")
    with pytest.raises(LookupError):
        tenancy.session_for("../evil", create=True)
    assert not tenancy.db_path("ghost").exists()


def test_tenant_alerts_fall_back_to_master_settings(client, su):
    from app.scheduler import tenant_config
    from app.config import get_setting
    with tenancy.session_for(tenancy.DEFAULT) as db:
        put_setting(db, "general", {**get_setting(db, "general"), "app_url": "https://up.example.com",
                                    "timezone": "Europe/Berlin"})
    beta = new_tenant(client, "beta")
    with tenancy.session_for("beta") as db:
        general, _ = tenant_config(db, "beta")
    assert general["app_url"] == "https://up.example.com" and general["timezone"] == "Europe/Berlin"
    defaults = client.get("/api/settings/defaults", headers=beta).json()
    assert defaults["app_url"] == "https://up.example.com" and defaults["timezone"] == "Europe/Berlin"


def test_missing_tenant_file_is_skipped(client, root, data_dir):
    gone = new_tenant(client, "gone")
    tenancy.archive("gone")  # file removed by hand, row still there
    tenancy.load()
    assert "gone" not in tenancy.slugs(active_only=False)
    listed = {t["slug"]: t for t in client.get("/api/tenants", headers=root).json()}
    assert listed["gone"]["db_file"] == "missing"
    assert client.get("/api/monitors", headers=gone).status_code in (401, 404)
    assert client.delete("/api/tenants/gone", headers=root).status_code == 204


def test_disabled_tenant_sign_in_message(client, root):
    body = {"slug": "paused", "name": "Paused", "admin_password": "Paused123"}
    assert client.post("/api/tenants", json=body, headers=root).status_code == 201
    client.put("/api/tenants/paused", json={"name": "Paused", "active": False}, headers=root)
    ok = client.post("/api/auth/login", json={"username": "paused", "password": "Paused123"})
    assert ok.status_code == 403 and "disabled" in ok.json()["detail"]
    bad = client.post("/api/auth/login", json={"username": "paused", "password": "wrong-pass"})
    assert bad.status_code == 401
