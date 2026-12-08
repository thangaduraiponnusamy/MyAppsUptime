import asyncio
import ipaddress
import json
import threading
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

from conftest import MAIN, PASSWORD, auth, new_tenant
import pytest
from sqlalchemy import select

from app import admin_api, auth as auth_mod, checks, login_guard, tenancy
from app.checks import TargetPolicy
from app.models import User, utcnow

STRICT = TargetPolicy()


def monitor(**extra):
    base = {"type": "http", "target": "", "port": None, "method": "GET", "timeout_sec": 2, "retries": 0}
    return SimpleNamespace(**{**base, **extra})


def test_monitor_save_rejects_private_target(client, su, monkeypatch):
    body = {"name": "intranet", "type": "http", "target": "http://10.20.30.40/health"}
    r = client.post("/api/monitors", json=body, headers=su)
    assert r.status_code == 422 and "Blocked by SSRF guard" in r.json()["detail"]
    monkeypatch.setenv("ALLOW_PRIVATE_TARGETS", "true")
    r = client.post("/api/monitors", json=body, headers=su)
    assert r.status_code == 201, r.text
    client.delete(f"/api/monitors/{r.json()['id']}", headers=su)
    monkeypatch.delenv("ALLOW_PRIVATE_TARGETS")
    monkeypatch.setenv("ALLOWED_CIDRS", "10.20.0.0/16")
    assert client.post("/api/monitors", json=body, headers=su).status_code == 201
    monkeypatch.delenv("ALLOWED_CIDRS")
    assert client.post("/api/monitors", json=body, headers=su).status_code == 422

def test_metadata_always_blocked():
    for ip in ("169.254.169.254", "fd00:ec2::254", "::ffff:169.254.169.254"):
        assert "metadata" in checks.blocked_reason(ip, TargetPolicy(allow_private=True))
    allow_all = TargetPolicy(allow_cidrs=(ipaddress.ip_network("169.254.0.0/16"),))
    assert checks.blocked_reason("169.254.169.254", allow_all) is not None
    r = asyncio.run(checks.run_check(monitor(target="http://169.254.169.254/latest/meta-data/"),
                                     TargetPolicy(allow_private=True)))
    assert r.status == "down" and r.message.startswith("Blocked by SSRF guard")


def test_private_blocked_unless_allowed():
    for ip in ("127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "0.0.0.0", "224.0.0.1",
               "::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1"):
        assert checks.blocked_reason(ip, STRICT), ip
    assert checks.blocked_reason("203.0.113.5", STRICT) is None
    assert checks.blocked_reason("10.1.2.3", TargetPolicy(allow_private=True)) is None
    assert checks.blocked_reason("10.1.2.3", TargetPolicy(allow_cidrs=(ipaddress.ip_network("10.1.0.0/16"),))) is None
    assert checks.blocked_reason("10.2.0.1", TargetPolicy(allow_cidrs=(ipaddress.ip_network("10.1.0.0/16"),)))
    r = asyncio.run(checks.run_check(monitor(type="tcp", target="127.0.0.1", port=9), STRICT))
    assert r.status == "down" and "Blocked by SSRF guard" in r.message


# ---------- SSRF guard ----------

def test_probe_monitors_not_restricted(client, su):
    probe = client.post("/api/probes", json={"name": "lan-probe"}, headers=su).json()
    r = client.post("/api/monitors", json={"name": "lan-nas", "type": "tcp", "target": "192.168.5.5", "port": 445,
                                           "probe_id": probe["id"]}, headers=su)
    assert r.status_code == 201, r.text
    # A probe runs checks without a policy
    r = asyncio.run(checks.run_check(monitor(type="tcp", target="127.0.0.1", port=9, timeout_sec=1)))
    assert "SSRF" not in r.message


def test_every_redirect_hop_is_checked():
    class Redirect(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Redirect)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        policy = TargetPolicy(allow_cidrs=(ipaddress.ip_network("127.0.0.0/8"),))
        r = asyncio.run(checks.run_check(monitor(target=f"http://127.0.0.1:{server.server_port}/"), policy))
        assert r.status == "down" and "metadata" in r.message
    finally:
        server.shutdown()


def test_dns_rebinding_is_blocked(monkeypatch):
    """First answer is public (passes the guard), the next is local: the connection must still be blocked."""
    answers = iter(["203.0.113.5", "127.0.0.1", "127.0.0.1", "127.0.0.1"])
    real = checks.socket.getaddrinfo

    def rebinding(host, port, *args, **kwargs):
        if host != "rebind.test":
            return real(host, port, *args, **kwargs)
        return [(2, 1, 6, "", (next(answers), port or 0))]

    monkeypatch.setattr(checks.socket, "getaddrinfo", rebinding)
    r = asyncio.run(checks.run_check(monitor(target="http://rebind.test:9/"), STRICT))
    assert r.status == "down" and "Blocked by SSRF guard" in r.message


def test_tcp_connects_to_checked_address(monkeypatch):
    used = []

    async def fake_tcp(m, address=None):
        used.append(address)
        return checks.CheckResult("up", 1, "ok")

    monkeypatch.setitem(checks.CHECKS, "tcp", fake_tcp)
    monkeypatch.setattr(checks.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("203.0.113.7", 443))])
    asyncio.run(checks.run_check(monitor(type="tcp", target="example.test", port=443, latency_threshold_ms=None), STRICT))
    assert used == ["203.0.113.7"]


# ---------- login protection and sessions ----------

def test_lockout_after_failed_logins(client, su):
    body = {"username": "lockuser", "password": "Lock12345", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    wrong = {"username": "lockuser", "password": "nope-nope"}
    for _ in range(3):
        r = client.post("/api/auth/login", json=wrong)
        assert r.status_code == 401
    # Right password, but locked: same generic answer
    r = client.post("/api/auth/login", json={"username": "lockuser", "password": "Lock12345"})
    assert r.status_code == 401 and r.json()["detail"] == "Wrong user name or password"
    rows = client.get("/api/audit", params={"username": "lockuser"}, headers=su).json()
    assert [e["action"] for e in rows][:2] == ["sign-in failed", "locked out"]
    with tenancy.session_for(MAIN) as db:
        user = db.scalar(select(User).where(User.username == "lockuser"))
        user.locked_until = utcnow() - timedelta(seconds=1)
        db.commit()
    assert client.post("/api/auth/login", json={"username": "lockuser", "password": "Lock12345"}).status_code == 200


@pytest.fixture
def mails(monkeypatch):
    """Security emails as (recipients, subject, body), with a mail server and app address set up."""
    sent = []
    monkeypatch.setattr(login_guard, "_mail_config", lambda slug: ({"host": "smtp.test", "from_addr": "up@test"},
                                                                   {"app_url": "https://up.example.com"}))
    monkeypatch.setattr(login_guard, "deliver", lambda smtp, to, subject, body: sent.append((to, subject, body)))
    login_guard._sent.clear()
    with tenancy.session_for(MAIN) as db:
        db.scalar(select(User).where(User.username == "main")).email = "boss@example.com"
        db.commit()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        root_user = db.scalar(select(User).where(User.username == "admin2"))
        root_user.email, root_user.email_verified = "root@example.com", True
        db.commit()
    yield sent
    with tenancy.session_for(MAIN) as db:
        db.scalar(select(User).where(User.username == "main")).email = None
        db.commit()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        root_user = db.scalar(select(User).where(User.username == "admin2"))
        root_user.email, root_user.email_verified = None, False
        db.commit()


def test_super_admin_is_never_locked(client):
    for _ in range(4):
        assert client.post("/api/auth/login", json={"username": "admin2", "password": "wrong-one"}).status_code == 401
    assert client.post("/api/auth/login", json={"username": "admin2", "password": PASSWORD}).status_code == 200


def test_failed_logins_page_alerts_and_unlock(client, su, mails):
    body = {"username": "guarduser", "password": "Guard12345", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    for _ in range(5):
        client.post("/api/auth/login", json={"username": "guarduser", "password": "bad-bad-bad"})
    mine = [s for to, s, _ in mails if "guarduser" in s]
    # Lock email at the 3rd, the 5-in-an-hour email is held back (one per hour per account)
    assert mine == ["MyAppsUptime security: account guarduser locked"] and mails[0][0] == ["root@example.com"]
    assert not [m for m in mails if "boss@example.com" in m[0]]  # super admins only, not the tenant admin
    assert "bad-bad-bad" not in str(mails)

    data = client.get("/api/security/failed-logins", headers=su).json()
    rows = [e for e in data["events"] if e["username"] == "guarduser"]
    assert [e["reason"] for e in rows] == ["locked", "locked", "wrong password", "wrong password", "wrong password"]
    assert rows[0]["tenant"] == MAIN and rows[0]["tenant_name"]
    assert any(a["username"] == "guarduser" and not a["reported"] for a in data["locked"])
    assert not any(a["username"] == "main" for a in data["locked"])
    other = new_tenant(client, "guardco")
    assert not [e for e in client.get("/api/security/failed-logins", headers=other).json()["events"]
                if e["username"] == "guarduser"]  # other tenants do not see it
    assert client.post("/api/security/accounts/unlock", json={"tenant": MAIN, "username": "guarduser"},
                       headers=other).status_code == 404

    client.post("/api/auth/login", json={"username": "no-such-person", "password": "x"})
    events = client.get("/api/security/failed-logins", headers=su).json()["events"]
    assert not any(e["username"] == "no-such-person" for e in events)  # unknown users belong to no tenant
    assert not [s for _, s, _ in mails if "no-such-person" in s]  # first try: no email yet
    for _ in range(2):
        client.post("/api/auth/login", json={"username": "no-such-person", "password": "x"})
    assert [to for to, s, _ in mails if "no-such-person" in s] == [["root@example.com"]]

    plain = {"username": "guardmember", "password": "Member1234", "role": "member"}
    assert client.post("/api/users", json=plain, headers=su).status_code == 201
    member = client.post("/api/auth/login", json={"username": "guardmember", "password": "Member1234"}).json()["token"]
    assert client.get("/api/security/failed-logins", headers=auth(member)).status_code == 403
    unlock = {"tenant": MAIN, "username": "guarduser"}
    assert client.post("/api/security/accounts/unlock", json=unlock, headers=auth(member)).status_code == 403
    assert client.post("/api/security/accounts/unlock", json=unlock, headers=su).status_code == 200
    assert client.post("/api/auth/login", json={"username": "guarduser", "password": "Guard12345"}).status_code == 200
    rows = client.get("/api/audit", params={"q": "guarduser", "kind": "security"}, headers=su).json()
    assert rows[0]["action"] == "unlocked"


def test_super_admin_sees_failed_sign_ins_of_all_tenants(client, su, root):
    body = {"username": "rootseen", "password": "Root12345", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    for _ in range(3):
        client.post("/api/auth/login", json={"username": "rootseen", "password": "bad-bad-bad"})
    client.post("/api/auth/login", json={"username": "nobody-root", "password": "x"})
    data = client.get("/api/security/failed-logins", headers=root).json()
    names = {e["username"]: e["tenant"] for e in data["events"]}
    assert names["rootseen"] == MAIN and names["nobody-root"] == ""
    assert any(a["username"] == "rootseen" and a["tenant"] == MAIN for a in data["locked"])
    assert client.post("/api/security/accounts/unlock", json={"tenant": "nope", "username": "rootseen"},
                       headers=root).status_code == 404
    assert client.post("/api/security/accounts/unlock", json={"tenant": MAIN, "username": "rootseen"},
                       headers=root).status_code == 200
    assert client.post("/api/auth/login", json={"username": "rootseen", "password": "Root12345"}).status_code == 200


def test_new_device_email_and_not_me_link(client, su, mails):
    body = {"username": "traveluser", "password": "Travel1234", "role": "member", "email": "t@example.com"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    login = {"username": "traveluser", "password": "Travel1234"}
    assert client.post("/api/auth/login", json=login).status_code == 200
    assert client.post("/api/auth/login", json=login).status_code == 200
    assert not [m for m in mails if m[0] == ["t@example.com"]]  # first sign-in and same place: no email
    token = client.post("/api/auth/login", json=login,
                        headers={"User-Agent": "Mozilla/5.0 (Windows) Firefox/130"}).json()["token"]
    to, subject, text = next(m for m in mails if m[0] == ["t@example.com"])
    assert "Firefox on Windows" in text and "Travel1234" not in text
    link = next(line for line in text.splitlines() if "/api/account/not-me/" in line)
    path = link.removeprefix("https://up.example.com")

    assert client.get(path + "x").status_code == 400
    page = client.get(path)
    assert page.status_code == 200 and "Secure my account" in page.text
    assert client.post(path).status_code == 200
    assert client.get("/api/auth/me", headers=auth(token)).status_code == 401
    assert client.post("/api/auth/login", json=login).status_code == 401
    assert [to for to, s, _ in mails if "account was secured" in s] == [["t@example.com"]]  # owner only
    locked = client.get("/api/security/failed-logins", headers=su).json()["locked"]
    assert any(a["username"] == "traveluser" and a["reported"] for a in locked)
    client.post("/api/security/accounts/unlock", json={"tenant": MAIN, "username": "traveluser"}, headers=su)
    assert client.post("/api/auth/login", json=login).status_code == 200


def test_trusted_networks(client, su, root, mails):
    bad = client.put("/api/security/trusted", json={"networks": [{"network": "maa2.sme.zscaler.net"}]}, headers=su)
    assert bad.status_code == 422 and "not an IP address" in bad.text
    nets = [{"network": "165.225.122.12", "note": "Zscaler"}, {"network": "2400:7aa0:1700::/40"}]
    saved = client.put("/api/security/trusted", json={"networks": nets}, headers=su).json()["networks"]
    assert [n["network"] for n in saved] == ["165.225.122.12/32", "2400:7aa0:1700::/40"]
    assert login_guard.trusted(MAIN, "2400:7aa0:1710::3c") and not login_guard.trusted("guardco", "165.225.122.12")
    client.put("/api/security/trusted", json={"networks": [{"network": "136.226.252.0/23"}]}, headers=root)
    assert login_guard.trusted("guardco", "136.226.253.9")  # master list applies to all teams

    with tenancy.session_for(MAIN) as db:
        boss = db.scalar(select(User).where(User.username == "main"))
        login_guard.new_place_email(MAIN, boss, "165.225.122.12", "Firefox on Windows")
        assert not mails  # trusted: no email
        login_guard.new_place_email(MAIN, boss, "198.51.100.7", "Firefox on Windows")
    link = next(line for line in mails[0][2].splitlines() if "/api/account/trust/" in line)
    path = link.removeprefix("https://up.example.com")
    assert client.get(path + "x").status_code == 400
    assert "Add to trusted networks" in client.get(path).text
    assert client.post(path).status_code == 200
    assert login_guard.trusted(MAIN, "198.51.100.7")
    client.put("/api/security/trusted", json={"networks": []}, headers=su)
    client.put("/api/security/trusted", json={"networks": []}, headers=root)

    body = {"username": "trustmember", "password": "Trust12345", "role": "member", "email": "m@example.com"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    with tenancy.session_for(MAIN) as db:
        member = db.scalar(select(User).where(User.username == "trustmember"))
        login_guard.new_place_email(MAIN, member, "198.51.100.8", "Edge on Windows")
    assert "/api/account/trust/" not in mails[-1][2] and "Your admin can add" in mails[-1][2]


def test_ip_block(client, su, mails, monkeypatch):
    monkeypatch.setattr(login_guard, "BLOCK_FAILS", 3)
    body = {"username": "blockmember", "password": "Block12345", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    other = new_tenant(client, "blockco")
    try:
        for _ in range(3):
            client.post("/api/auth/login", json={"username": "blockmember", "password": "x"})
        data = client.get("/api/security/failed-logins", headers=su).json()
        assert [b["ip"] for b in data["blocked"]] == ["testclient"]
        assert any("testclient blocked" in s for _, s, _ in mails)
        # Blocked: same answer for everyone, even with the right password
        for login in ({"username": "blockmember", "password": "Block12345"}, {"username": "nobody-y", "password": "x"},
                      {"username": "main", "password": "wrong-one"}):
            r = client.post("/api/auth/login", json=login)
            assert r.status_code == 429 and "network" in r.json()["detail"]
        # Super admin with the right password still gets in
        assert client.post("/api/auth/login", json={"username": "admin2", "password": PASSWORD}).status_code == 200
        reasons = [e["reason"] for e in client.get("/api/security/failed-logins", headers=su).json()["events"][:3]]
        assert reasons == ["blocked IP", "blocked IP", "blocked IP"]

        # Another tenant neither sees nor unblocks the address
        assert client.get("/api/security/failed-logins", headers=other).json()["blocked"] == []
        assert client.post("/api/security/ips/unblock", json={"ip": "testclient"}, headers=other).status_code == 404
        assert client.post("/api/security/ips/unblock", json={"ip": "testclient"}, headers=su).status_code == 200
        assert client.get("/api/security/failed-logins", headers=su).json()["blocked"] == []
        token = client.post("/api/auth/login", json={"username": "blockmember", "password": "Block12345"}).json()["token"]
        assert client.post("/api/security/ips/unblock", json={"ip": "1.2.3.4"}, headers=auth(token)).status_code == 403
        assert client.post("/api/security/ips/block", json={"ip": "1.2.3.4"}, headers=su).status_code in (404, 405)
    finally:
        client.post("/api/security/ips/unblock", json={"ip": "testclient"}, headers=su)


def test_login_rate_limit(client, monkeypatch):
    monkeypatch.setattr(admin_api, "LOGIN_USER_PER_MIN", 3)
    codes = [client.post("/api/auth/login", json={"username": "rate-x", "password": "x"}).status_code
             for _ in range(4)]
    assert codes == [401, 401, 401, 429]
    auth_mod._hits.clear()


def test_sessions_list_and_revoke(client, su):
    body = {"username": "sessuser", "password": "Sess12345", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    login = {"username": "sessuser", "password": "Sess12345"}
    t1 = client.post("/api/auth/login", json=login, headers={"User-Agent": "Mozilla/5.0 (Windows) Firefox/130"}).json()["token"]
    t2 = client.post("/api/auth/login", json=login).json()["token"]
    t3 = client.post("/api/auth/login", json=login).json()["token"]
    sessions = client.get("/api/auth/sessions", headers=auth(t1)).json()
    assert len(sessions) == 3 and sessions[0]["current"] and sessions[0]["device"] == "Firefox on Windows"
    other = next(s for s in sessions if not s["current"])
    assert client.delete(f"/api/auth/sessions/{other['id']}", headers=auth(t1)).status_code == 204
    assert len(client.get("/api/auth/sessions", headers=auth(t1)).json()) == 2
    # Someone else's session id is not found
    assert client.delete(f"/api/auth/sessions/{other['id']}", headers=su).status_code == 404
    assert client.post("/api/auth/sessions/others", headers=auth(t1)).json() == {"revoked": 1}
    assert client.get("/api/auth/me", headers=auth(t1)).status_code == 200
    assert client.get("/api/auth/me", headers=auth(t2)).status_code == 401
    assert client.get("/api/auth/me", headers=auth(t3)).status_code == 401
    actions = [e["action"] for e in client.get("/api/audit", params={"username": "sessuser"}, headers=su).json()]
    assert "session revoked" in actions and "sessions revoked" in actions


# ---------- audit log ----------

def test_audit_records_changes_and_masks_secrets(client, su):
    r = client.post("/api/notifications", json={"name": "audit-hook", "type": "webhook",
                                                 "url": "https://hooks.example.com/abc?key=s3cret"}, headers=su)
    assert r.status_code == 201, r.text
    channel = r.json()
    r = client.put(f"/api/notifications/{channel['id']}", json={"name": "audit-hook-2", "type": "webhook",
                                                               "url": "https://hooks.example.com/new?key=other"},
                   headers=su)
    assert r.status_code == 200, r.text
    rows = client.get("/api/audit", params={"kind": "channel", "q": "audit-hook"}, headers=su).json()
    updated, created = rows[0], rows[1]
    assert (updated["action"], created["action"]) == ("updated", "created")
    assert updated["object_id"] == str(channel["id"]) and created["object_id"] == str(channel["id"])
    changes = json.loads(updated["changes"])
    assert changes["name"] == ["audit-hook", "audit-hook-2"] and changes["url"] == "changed"
    assert "s3cret" not in json.dumps(rows) and "other" not in updated["changes"]
    assert updated["tenant"] == MAIN and updated["user_agent"]

    r = client.post("/api/monitors", json={"name": "audit-url", "type": "http",
                                           "target": "https://bob:pw@site.example.com/x?token=abc"}, headers=su)
    assert r.status_code == 201, r.text
    row = client.get("/api/audit", params={"q": "audit-url"}, headers=su).json()[0]
    assert json.loads(row["changes"])["target"] == "https://site.example.com/x?***"

    client.put("/api/settings/smtp", json={"host": "smtp.example.com", "port": 587, "security": "starttls",
                                          "username": "mailer", "password": "Sm7pSecret", "from_addr": ""}, headers=su)
    row = client.get("/api/audit", params={"kind": "settings"}, headers=su).json()[0]
    assert row["target"] == "smtp" and "Sm7pSecret" not in row["changes"]

    csv = client.get("/api/audit/export", params={"q": "audit-hook"}, headers=su)
    assert csv.status_code == 200 and csv.text.startswith("created_at,tenant,username")
    assert "s3cret" not in csv.text


def test_audit_log_is_append_only(client, su):
    for method in ("put", "delete", "patch"):
        assert getattr(client, method)("/api/audit/1", headers=su).status_code in (404, 405)


def test_password_change_audit_has_no_passwords(client, su):
    body = {"username": "pwaudit", "password": "OldPass123", "role": "member"}
    assert client.post("/api/users", json=body, headers=su).status_code == 201
    token = client.post("/api/auth/login", json={"username": "pwaudit", "password": "OldPass123"}).json()["token"]
    r = client.post("/api/auth/password", json={"current": "OldPass123", "new": "NewPass456"}, headers=auth(token))
    assert r.status_code < 300, r.text
    rows = client.get("/api/audit", params={"username": "pwaudit", "action": "changed password"}, headers=su).json()
    assert rows and "OldPass123" not in json.dumps(rows) and "NewPass456" not in json.dumps(rows)


def test_login_events_are_audited(client, su):
    from app.models import AuditEvent
    client.post("/api/auth/login", json={"username": "nobody-here", "password": "x"})
    with tenancy.session_for(tenancy.DEFAULT) as db:  # unknown users belong to no tenant: kept in master
        row = db.scalars(select(AuditEvent).where(AuditEvent.username == "nobody-here")).first()
        assert (row.action, row.detail) == ("sign-in failed", "unknown user")
    assert not client.get("/api/audit", params={"username": "nobody-here"}, headers=su).json()
    rows = client.get("/api/audit", params={"action": "signed in"}, headers=su).json()
    assert rows and all(r["action"] == "signed in" for r in rows)
